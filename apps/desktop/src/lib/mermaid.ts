import type { MermaidConfig } from "mermaid";

import type { ResolvedMode } from "@/lib/theme";

type Mermaid = (typeof import("mermaid"))["default"];

/// Mermaid's settings for one mode, light or dark, as GitHub pairs them.
///
/// `strict` because a diagram is as often someone else's text as the agent's — a
/// PR body, a review comment: it escapes HTML in labels and drops click handlers.
export function diagramConfig(mode: ResolvedMode): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    // A diagram that fails to parse is drawn as its code instead, so mermaid's
    // own error picture is never wanted.
    suppressErrorRendering: true,
    theme: mode === "dark" ? "dark" : "default",
    fontFamily: "var(--font-sans)",
    // Without it a long note keeps its text on one line and runs out of its box.
    sequence: { wrap: true },
  };
}

/// How many drawn diagrams are kept, so one scrolled back into view or opened
/// again draws at once instead of flashing its code first.
const MAX_DRAWN = 64;

/// A drawn SVG and the id mermaid wrote all through it.
type Drawing = { id: string; svg: string };

const drawn = new Map<string, Drawing>();
const drawing = new Map<string, Promise<Drawing>>();
let loading: Promise<Mermaid> | null = null;
let queue: Promise<unknown> = Promise.resolve();
let nextRender = 0;
let nextCopy = 0;

const keyOf = (source: string, mode: ResolvedMode) => `${mode}\n${source}`;

// Mermaid is megabytes, so it is fetched on the first diagram drawn and never
// at startup. A failed fetch is forgotten, so the next diagram tries again.
function load(): Promise<Mermaid> {
  loading ??= import("mermaid").then(
    (m) => m.default,
    (err) => {
      loading = null;
      throw err;
    },
  );
  return loading;
}

/// A fresh id for one diagram on screen, to draw it under.
export function diagramId(): string {
  return `wain-diagram-${nextCopy++}`;
}

// One drawing can be on screen in several places, and mermaid writes its id
// into the SVG's root, its scoped styles and every arrowhead's `url(#…)`. A
// reference resolves to the first element in the document with that id, which
// can sit in a hidden pane, where a marker draws nothing — so every copy is
// given an id of its own.
const copyOf = ({ id, svg }: Drawing, copy: string) =>
  svg.replace(new RegExp(`${id}(?!\\d)`, "g"), copy);

/// The SVG for a diagram already drawn in this mode, under `id`, if there is one.
export function drawnDiagram(source: string, mode: ResolvedMode, id: string): string | undefined {
  const done = drawn.get(keyOf(source, mode));
  return done && copyOf(done, id);
}

/// Draws a mermaid diagram to SVG under `id`, loading mermaid on the first
/// call. Rejects when the source does not parse.
export async function drawDiagram(source: string, mode: ResolvedMode, id: string): Promise<string> {
  return copyOf(await draw(source, mode), id);
}

function draw(source: string, mode: ResolvedMode): Promise<Drawing> {
  const key = keyOf(source, mode);
  const done = drawn.get(key);
  if (done) return Promise.resolve(done);
  const pending = drawing.get(key);
  if (pending) return pending;

  // Mermaid's config is global and `initialize` is not queued with `render`, so
  // each pair runs alone: a light and a dark diagram drawn at once would
  // otherwise come out in one another's colours.
  const next = queue.then(async () => {
    const mermaid = await load();
    mermaid.initialize(diagramConfig(mode));
    const id = `wain-mermaid-${nextRender++}`;
    const { svg } = await mermaid.render(id, source);
    return { id, svg };
  });
  queue = next.catch(() => {});
  drawing.set(key, next);
  next.then(
    (result) => {
      drawing.delete(key);
      drawn.set(key, result);
      if (drawn.size > MAX_DRAWN) drawn.delete(drawn.keys().next().value!);
    },
    () => drawing.delete(key),
  );
  return next;
}
