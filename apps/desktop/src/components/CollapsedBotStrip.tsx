import { onUnhandledEscape } from "@/lib/escape";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";

function slotAt(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-bot-name]") : null;
}

/// Floats the name above its trigger so all avatars stay visible and reachable.
export function CollapsedBotStrip({ strip, disclosure, children }: {
  strip: Ref<HTMLDivElement>;
  disclosure: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HTMLElement | null>(null);
  const [focus, setFocus] = useState<HTMLElement | null>(null);
  const target = focus?.isConnected ? focus : hover;
  const name = target?.isConnected ? target.dataset.botName : undefined;

  useLayoutEffect(() => {
    const area = row.current;
    const nameBox = label.current;
    if (!area || !nameBox || !target) return;
    const scroll = area.closest("[data-bot-scroll]");
    const position = () => {
      const box = target.getBoundingClientRect();
      const bounds = area.getBoundingClientRect();
      const viewport = scroll?.getBoundingClientRect();
      // A name must clear the scroll container's clip without following a hidden avatar.
      nameBox.style.visibility = viewport && (box.top < viewport.top || box.top >= viewport.bottom) ? "hidden" : "";
      nameBox.style.maxWidth = `${Math.min(240, bounds.width)}px`;
      nameBox.style.bottom = `${window.innerHeight - bounds.top}px`;
      const centered = box.left + (box.width - nameBox.offsetWidth) / 2;
      nameBox.style.left = `${Math.max(bounds.left, Math.min(centered, bounds.right - nameBox.offsetWidth))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(area);
    observer.observe(nameBox);
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [target, name, children]);

  useEffect(() => {
    if (!name) return;
    return onUnhandledEscape(() => {
      setFocus(null);
      setHover(null);
      return true;
    }, "transient");
  }, [name]);

  return (
    <div
      ref={row}
      onPointerOver={(e) => {
        if (e.pointerType === "touch") return;
        const slot = slotAt(e.target);
        if (slot && slot !== slotAt(e.relatedTarget)) setHover(slot);
      }}
      onPointerOut={(e) => {
        const next = e.relatedTarget;
        if (next instanceof Node && label.current?.contains(next)) return;
        if (slotAt(e.target) !== slotAt(next) || (e.target instanceof Node && label.current?.contains(e.target))) {
          setHover(null);
        }
      }}
      onFocus={(e) => {
        if (e.target.matches(":focus-visible")) setFocus(slotAt(e.target));
      }}
      onBlur={() => setFocus(null)}
    >
      {name && createPortal(
        <div
          key={name}
          ref={label}
          aria-hidden
          data-bot-preview-name
          onClick={(e) => {
            // The label stays hoverable above the strip, including where it overlaps the disclosure.
            const button = disclosure.current;
            if (button && document.elementsFromPoint(e.clientX, e.clientY).includes(button)) button.click();
          }}
          className="fixed z-10 max-h-[58px] w-max overflow-y-auto rounded-md border border-border bg-popover px-2 py-1.5 text-ui leading-4 font-medium break-words text-popover-foreground shadow-xs [overflow-wrap:anywhere]"
        >
          {name}
        </div>,
        document.body,
      )}
      <div ref={strip} data-bot-preview className="flex min-w-0 gap-[4px]">
        {children}
      </div>
    </div>
  );
}

/// Animates a visual copy of the outgoing rows while the real rows commit their final layout.
export function fadeBotRoster(current: HTMLElement, overlay: HTMLElement, duration: number) {
  const copy = current.cloneNode(true) as HTMLElement;
  for (const marker of copy.querySelectorAll(".bot-strip-working")) marker.remove();
  for (const element of copy.querySelectorAll("[id], [data-bot-slot]")) {
    element.removeAttribute("id");
    element.removeAttribute("data-bot-slot");
  }
  overlay.inert = true;
  overlay.replaceChildren(copy);
  const leaving = copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration, fill: "forwards" });
  leaving.addEventListener("finish", () => copy.remove(), { once: true });
  for (const animation of current.getAnimations()) animation.cancel();
  current.animate([{ opacity: 0 }, { opacity: 1 }], { duration });
}

/// Only the marker rotates so the face and its badge stay easy to recognize.
export function BotWorkingBar({ working }: { working: boolean }) {
  const bar = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const element = bar.current!;
    return () => {
      for (const animation of element.getAnimations()) animation.cancel();
    };
  }, []);
  useLayoutEffect(() => {
    const element = bar.current!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      const style = getComputedStyle(element);
      const opacity = Number(style.opacity);
      const matrix = opacity !== 0 && style.transform !== "none" ? new DOMMatrixReadOnly(style.transform) : null;
      const angle = matrix ? Math.atan2(matrix.b, matrix.a) * 180 / Math.PI : 0;
      for (const animation of element.getAnimations()) animation.cancel();
      element.style.transform = reduced.matches ? "" : `rotate(${angle}deg)`;
      element.style.opacity = reduced.matches && working ? "1" : "0";
      if (reduced.matches || (!working && opacity === 0)) return;

      element.animate([{ opacity }, { opacity: working ? 0.78 : 0 }], {
        duration: 120,
        easing: working ? "ease-out" : "ease-in",
        fill: working ? "forwards" : "none",
      });
      if (working) element.animate(
        [{ transform: `rotate(${angle}deg)` }, { transform: `rotate(${angle + 360}deg)` }],
        { delay: 120, duration: 4000, iterations: Infinity },
      );
    };

    update();
    reduced.addEventListener("change", update);
    return () => reduced.removeEventListener("change", update);
  }, [working]);

  return <span ref={bar} aria-hidden className="bot-strip-working pointer-events-none absolute" />;
}
