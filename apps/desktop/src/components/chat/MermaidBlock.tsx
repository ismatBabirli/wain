import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CodeBlock,
  CodeBlockContainer,
  CodeBlockCopyButton,
  type CustomRenderer,
  type CustomRendererProps,
} from "streamdown";

import { useTheme } from "@/hooks/useTheme";
import { diagramId, drawDiagram, drawnDiagram } from "@/lib/mermaid";

const MIN_SCALE = 0.7;

/// A ```mermaid fence drawn as its diagram, the way GitHub draws one.
///
/// The fence shows as ordinary code until its diagram is drawn, and stays code
/// if mermaid cannot parse it, so a broken diagram loses nothing. Mermaid loads
/// only once a diagram comes near the screen.
///
/// Ours rather than Streamdown's own mermaid block: that one takes the mouse
/// wheel to zoom, so a transcript or PR body stops scrolling under the cursor.
function MermaidBlock({ code, language, isIncomplete }: CustomRendererProps) {
  const { resolvedMode } = useTheme();
  const box = useRef<HTMLDivElement>(null);
  const near = useNearScreen(box);
  const [id] = useState(diagramId);
  // The source each SVG was drawn from, so a theme switch keeps the old picture
  // up until the new one is ready rather than dropping back to code between.
  const [shown, setShown] = useState(() => {
    const svg = drawnDiagram(code, resolvedMode, id);
    return svg ? { code, svg } : null;
  });

  useEffect(() => {
    if (!near || isIncomplete) return;
    let live = true;
    drawDiagram(code, resolvedMode, id).then(
      (svg) => live && setShown((s) => (s?.code === code && s.svg === svg ? s : { code, svg })),
      () => live && setShown(null),
    );
    return () => {
      live = false;
    };
  }, [near, isIncomplete, code, resolvedMode, id]);

  const svg = shown?.code === code ? shown.svg : null;

  // Mermaid shrinks the whole picture to fit its box, which left a PR panel's
  // diagram with 6–7px text. Below 0.7 of its own size it scrolls sideways
  // instead, which keeps mermaid's 16px text at 11px.
  const picture = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const drawn = picture.current?.querySelector("svg");
    const width = drawn?.viewBox.baseVal?.width;
    if (drawn && width) drawn.style.minWidth = `${Math.round(width * MIN_SCALE)}px`;
  }, [svg]);

  return (
    <div ref={box}>
      {svg ? (
        <CodeBlockContainer language={language}>
          {/* Streamdown's own action bar, nested as it nests it, so the
              copy control sits where it does on every code block. */}
          <div className="pointer-events-none absolute top-2 right-2 z-10 flex items-center">
            <div className="pointer-events-auto flex" data-streamdown="code-block-actions">
              <CodeBlockCopyButton code={code} />
            </div>
          </div>
          {/* Safe centring, or a diagram wider than the box loses its left
              edge past where the scroll can reach. Thin sides, since the SVG
              carries its own margin and every pixel there can tip a diagram
              into scrolling. */}
          <div
            ref={picture}
            role="img"
            aria-label="Mermaid diagram"
            className="flex justify-center-safe overflow-x-auto px-2 py-4"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </CodeBlockContainer>
      ) : (
        <CodeBlock code={code} language={language} isIncomplete={isIncomplete} lineNumbers={false}>
          <CodeBlockCopyButton />
        </CodeBlock>
      )}
    </div>
  );
}

/// True once the element has come within a screen's margin of view, and stays
/// true: the point is only to put off the first load.
function useNearScreen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    const seen = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setNear(true);
      },
      { rootMargin: "200px" },
    );
    seen.observe(el);
    return () => seen.disconnect();
  }, [ref, near]);
  return near;
}

/// Hands ```mermaid fences to [MermaidBlock] through Streamdown's renderer slot.
export const MERMAID_RENDERER: CustomRenderer = { language: "mermaid", component: MermaidBlock };
