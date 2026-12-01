import { beforeEach, describe, expect, it, vi } from "vitest";

// A stand-in mermaid whose config is global, like the real one: `render` reads
// whatever theme the last `initialize` set, after a pause in which another
// caller could change it. It writes its id through the SVG as mermaid does.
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
      render: async (id: string, source: string) => {
        fake.renders.push(source);
        await new Promise((r) => setTimeout(r, 5));
        if (source.startsWith("broken")) throw new Error("Parse error on line 1");
        return {
          svg:
            `<svg id="${id}" data-theme="${fake.theme}"><style>#${id} .edge{}</style>` +
            `<marker id="${id}_pointEnd"/><path marker-end="url(#${id}_pointEnd)"/>${source}</svg>`,
        };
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
    mermaid.diagramId();
    expect(fake.imported).toBe(0);
    await mermaid.drawDiagram("graph TD; A-->B", "light", "a");
    await mermaid.drawDiagram("graph TD; B-->C", "light", "b");
    expect(fake.imported).toBe(1);
  });

  it("draws each diagram in its own mode when a light and a dark one overlap", async () => {
    const [light, dark] = await Promise.all([
      mermaid.drawDiagram("graph TD; A-->B", "light", "a"),
      mermaid.drawDiagram("graph TD; A-->B", "dark", "b"),
    ]);
    expect(light).toContain('data-theme="default"');
    expect(dark).toContain('data-theme="dark"');
  });

  it("rejects a diagram that does not parse, and still draws the next one", async () => {
    const broken = mermaid.drawDiagram("broken -->", "light", "a");
    const fine = mermaid.drawDiagram("graph TD; A-->B", "light", "b");
    await expect(broken).rejects.toThrow("Parse error");
    await expect(fine).resolves.toContain("A-->B");
    expect(mermaid.drawnDiagram("broken -->", "light", "c")).toBeUndefined();
  });

  it("answers a diagram already drawn without drawing it again", async () => {
    const source = "sequenceDiagram\n  A->>B: hi";
    const [first, again] = await Promise.all([
      mermaid.drawDiagram(source, "dark", "a"),
      mermaid.drawDiagram(source, "dark", "a"),
    ]);
    expect(again).toBe(first);
    expect(mermaid.drawnDiagram(source, "dark", "a")).toBe(first);
    expect(mermaid.drawnDiagram(source, "light", "a")).toBeUndefined();
    await mermaid.drawDiagram(source, "dark", "a");
    expect(fake.renders).toEqual([source]);
  });

  it("gives every copy of one diagram ids of its own", async () => {
    const source = "graph TD; A-->B";
    const one = mermaid.diagramId();
    const two = mermaid.diagramId();
    expect(one).not.toBe(two);

    const first = await mermaid.drawDiagram(source, "light", one);
    const second = mermaid.drawnDiagram(source, "light", two)!;
    expect(first).toContain(`<svg id="${one}"`);
    expect(first).toContain(`url(#${one}_pointEnd)`);
    expect(second).toContain(`<svg id="${two}"`);
    expect(second).toContain(`#${two} .edge`);
    expect(second).toContain(`url(#${two}_pointEnd)`);
    expect(first + second).not.toContain("wain-mermaid-");
  });
});
