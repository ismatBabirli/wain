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
  };
}

/// How many drawn diagrams are kept, so one scrolled back into view or opened
/// again draws at once instead of flashing its code first.
const MAX_DRAWN = 64;

const drawn = new Map<string, string>();
const drawing = new Map<string, Promise<string>>();
let loading: Promise<Mermaid> | null = null;
let queue: Promise<unknown> = Promise.resolve();
let nextId = 0;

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

/// The SVG for a diagram already drawn in this mode, if there is one.
export function drawnDiagram(source: string, mode: ResolvedMode): string | undefined {
  return drawn.get(keyOf(source, mode));
}

/// Draws a mermaid diagram to SVG, loading mermaid on the first call.
/// Rejects when the source does not parse.
export function drawDiagram(source: string, mode: ResolvedMode): Promise<string> {
  const key = keyOf(source, mode);
  const done = drawn.get(key);
  if (done !== undefined) return Promise.resolve(done);
  const pending = drawing.get(key);
  if (pending) return pending;

  // Mermaid's config is global and `initialize` is not queued with `render`, so
  // each pair runs alone: a light and a dark diagram drawn at once would
  // otherwise come out in one another's colours.
  const next = queue.then(async () => {
    const mermaid = await load();
    mermaid.initialize(diagramConfig(mode));
    const { svg } = await mermaid.render(`wain-mermaid-${nextId++}`, source);
    return svg;
  });
  queue = next.catch(() => {});
  drawing.set(key, next);
  next.then(
    (svg) => {
      drawing.delete(key);
      drawn.set(key, svg);
      if (drawn.size > MAX_DRAWN) drawn.delete(drawn.keys().next().value!);
    },
    () => drawing.delete(key),
  );
  return next;
}
