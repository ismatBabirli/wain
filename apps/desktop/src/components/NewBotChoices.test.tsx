import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { Bot } from "@/types/events";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: async () => [] }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
// Radix portals a dialog into `document`, which a node test has none of.
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));
let bots: Bot[] = [];
vi.mock("@/lib/bots", async (load) => ({ ...(await load<typeof import("@/lib/bots")>()), useBots: () => bots }));

const { default: NewBotChoices, TemplateGallery } = await import("./NewBotChoices");
const { BotGroupHeader } = await import("./BotGroups");
const { TooltipProvider } = await import("./ui/tooltip");

const choices = () =>
  renderToStaticMarkup(
    <NewBotChoices open onOpenChange={() => {}} onScratch={() => {}} onAdded={() => {}} harness="claude_code" onCloudAdd={() => {}} />,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("New bot", () => {
  it("opens on its two choices, templates first", () => {
    bots = [];
    const shown = text(choices());
    expect(shown).toContain("New bot");
    expect(shown.indexOf("Browse templates")).toBeLessThan(shown.indexOf("Start from scratch"));
    expect(shown).toContain("Choose a name and face for a blank bot.");
    expect(choices()).not.toContain(` disabled=""`);
  });

  it("holds the gallery back, saying why, where the last bot's server is too old", () => {
    bots = [{ id: "b", name: "Ops", path: "wain://old/root/.wain/bots/b", created: "2026-12-01T10:00:00+00:00" } as Bot];
    const html = choices();
    expect(text(html)).toContain("Update old to start bots from templates");
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>.*?Browse templates/);
  });

  it("is the only sidebar control that makes a bot: a group's header has no plus", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <BotGroupHeader
          name="Wain"
          groups={["Wain"]}
          collapsed={false}
          rollUp={{ asking: false, unread: false, working: false }}
          onToggle={() => {}}
          onRename={() => {}}
          onUngroup={() => {}}
        />
      </TooltipProvider>,
    );
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("New bot");
  });
});

describe("the template gallery", () => {
  const gallery = (adding: string | null = null, error: string | null = null) =>
    renderToStaticMarkup(<TemplateGallery adding={adding} error={error} onAdd={() => {}} onBack={() => {}} />);

  it("shows the three cards in order, with the approved copy and an Add each", () => {
    const html = gallery();
    expect([...html.matchAll(/data-template="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "designer",
      "senior-software-engineer",
      "product-manager",
    ]);
    const shown = text(html);
    expect(shown).toContain("Designer Map flows, review designs, and refine prototypes.");
    expect(shown).toContain("Senior Software Engineer Investigate bugs, test fixes, and review code.");
    expect(shown).toContain("Product Manager Set priorities, draft specs, and synthesize feedback.");
    expect(html.match(/aria-label="Add [^"]+"/g)).toEqual([
      'aria-label="Add Designer"',
      'aria-label="Add Senior Software Engineer"',
      'aria-label="Add Product Manager"',
    ]);
  });

  it("holds every Add while one is in flight, and shows a failure in place", () => {
    const html = gallery("designer", "box is not connected");
    expect(html.match(/<button[^>]* disabled=""[^>]*aria-label="Add/g)).toHaveLength(3);
    expect(text(html)).toContain("Adding…");
    expect(text(html)).toContain("box is not connected");
  });
});
