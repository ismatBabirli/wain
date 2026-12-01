import { beforeEach, describe, expect, it, vi } from "vitest";

// A stand-in mermaid whose config is global, like the real one: `render` reads
// whatever theme the last `initialize` set, after a pause in which another
// caller could change it.
const fake = vi.hoisted(() => ({
  imported: 0,
  theme: "",
  renders: [] as string[],
}));

vi.mock("mermaid", () => {
  fake.imported++;
  return {
    default: {
      initialize: (config: { theme: string; securityLevel: string }) => {
        expect(config.securityLevel).toBe("strict");
        fake.theme = config.theme;
      },
      render: async (_id: string, source: string) => {
        fake.renders.push(source);
        await new Promise((r) => setTimeout(r, 5));
        if (source.startsWith("broken")) throw new Error("Parse error on line 1");
        return { svg: `<svg data-theme="${fake.theme}">${source}</svg>` };
      },
    },
  };
});

let mermaid: typeof import("./mermaid");

beforeEach(async () => {
  vi.resetModules();
  fake.imported = 0;
  fake.renders = [];
  mermaid = await import("./mermaid");
});

describe("drawDiagram", () => {
  it("loads mermaid on the first diagram drawn, not before", async () => {
    expect(fake.imported).toBe(0);
    await mermaid.drawDiagram("graph TD; A-->B", "light");
    await mermaid.drawDiagram("graph TD; B-->C", "light");
    expect(fake.imported).toBe(1);
  });

  it("draws each diagram in its own mode when a light and a dark one overlap", async () => {
    const [light, dark] = await Promise.all([
      mermaid.drawDiagram("graph TD; A-->B", "light"),
      mermaid.drawDiagram("graph TD; A-->B", "dark"),
    ]);
    expect(light).toContain('data-theme="default"');
    expect(dark).toContain('data-theme="dark"');
  });

  it("rejects a diagram that does not parse, and still draws the next one", async () => {
    const broken = mermaid.drawDiagram("broken -->", "light");
    const fine = mermaid.drawDiagram("graph TD; A-->B", "light");
    await expect(broken).rejects.toThrow("Parse error");
    await expect(fine).resolves.toContain("A-->B");
    expect(mermaid.drawnDiagram("broken -->", "light")).toBeUndefined();
  });

  it("answers a diagram already drawn without drawing it again", async () => {
    const source = "sequenceDiagram\n  A->>B: hi";
    const [first, again] = await Promise.all([
      mermaid.drawDiagram(source, "dark"),
      mermaid.drawDiagram(source, "dark"),
    ]);
    expect(again).toBe(first);
    expect(mermaid.drawnDiagram(source, "dark")).toBe(first);
    expect(mermaid.drawnDiagram(source, "light")).toBeUndefined();
    await mermaid.drawDiagram(source, "dark");
    expect(fake.renders).toEqual([source]);
  });
});
