import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/// Node environment like every other test here, so the store is stood up by
/// hand — the same shim `useShortcuts.test.ts` uses.
const held = new Map<string, string>();

beforeEach(() => {
  held.clear();
  vi.resetModules();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => held.get(k) ?? null,
      setItem: (k: string, v: string) => held.set(k, v),
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
});

// Fresh modules each time, since the store caches its read for the session.
const load = async () => ({
  ...(await import("@/hooks/useShortcuts")),
  ...(await import("@/components/ui/kbd")),
});

describe("the shortcut hints switch", () => {
  it("is on until the reader turns it off", async () => {
    const { shortcutHintsShown } = await load();
    expect(shortcutHintsShown()).toBe(true);
  });

  it("stays off across a reload", async () => {
    (await load()).setShortcutHints(false);
    expect((await load()).shortcutHintsShown()).toBe(false);
  });

  it("reads anything but a stored false as on", async () => {
    held.set("wain.shortcutHints", "not json");
    expect((await load()).shortcutHintsShown()).toBe(true);
  });
});

describe("HintSurface", () => {
  it("hides keycaps inside it once hints are off, and only those", async () => {
    const { HintSurface, Kbd, KbdGroup, setShortcutHints } = await load();
    const surface = () =>
      renderToStaticMarkup(
        <HintSurface>
          Close
          <KbdGroup>
            <Kbd>⌘</Kbd>
          </KbdGroup>
        </HintSurface>,
      );

    expect(surface()).toContain("<kbd");
    setShortcutHints(false);
    expect(surface()).toBe("Close");
    // The Shortcuts list, the composer and dialogs draw theirs outside one.
    expect(renderToStaticMarkup(<Kbd>Esc</Kbd>)).toContain("Esc");
  });
});

describe("HintBlock", () => {
  it("drops the whole block, words included, for its fallback", async () => {
    const { HintBlock, setShortcutHints } = await load();
    const block = () =>
      renderToStaticMarkup(<HintBlock fallback="trigger">or swipe the sidebar</HintBlock>);

    expect(block()).toBe("or swipe the sidebar");
    setShortcutHints(false);
    expect(block()).toBe("trigger");
  });
});

// A tooltip is a hint surface, so one holding nothing but keys opens as an
// empty box with hints off unless a `HintBlock` takes it away whole.
describe("a tooltip of keys alone", () => {
  it("sits inside a HintBlock", () => {
    const src = join(__dirname, "../..");
    const bare: string[] = [];
    for (const file of readdirSync(src, { recursive: true }) as string[]) {
      if (!file.endsWith(".tsx") || file.startsWith("demo/")) continue;
      const code = readFileSync(join(src, file), "utf8");
      for (const m of code.matchAll(/<TooltipContent\b[^>]*>([\s\S]*?)<\/TooltipContent>/g)) {
        const words = m[1]
          .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
          .replace(/<(ShortcutKeys|DigitKeys|Kbd|KbdGroup)\b[\s\S]*?(\/>|<\/\1>)/g, "")
          .replace(/<\/?(Kbd|KbdGroup)>/g, "")
          .replace(/[\s{}()]/g, "");
        if (words) continue;
        const before = code.slice(0, m.index);
        if (before.lastIndexOf("<HintBlock") <= before.lastIndexOf("</HintBlock>")) {
          bare.push(`${file}:${before.split("\n").length}`);
        }
      }
    }
    expect(bare).toEqual([]);
  });
});
