import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";

function slotAt(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-bot-name]") : null;
}

/// Keeps the name in its own band so it can be read and hovered without covering a button.
export function CollapsedBotStrip({ strip, children }: { strip: Ref<HTMLDivElement>; children: ReactNode }) {
  const band = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HTMLElement | null>(null);
  const [focus, setFocus] = useState<HTMLElement | null>(null);
  const target = focus?.isConnected ? focus : hover;
  const name = target?.isConnected ? target.dataset.botName : undefined;

  useLayoutEffect(() => {
    const area = band.current;
    const nameBox = label.current;
    if (!area || !nameBox || !target) return;
    const position = () => {
      const box = target.getBoundingClientRect();
      const bounds = area.getBoundingClientRect();
      const centered = box.left + (box.width - nameBox.offsetWidth) / 2 - bounds.left;
      nameBox.style.left = `${Math.max(0, Math.min(centered, bounds.width - nameBox.offsetWidth))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(area);
    observer.observe(nameBox);
    return () => observer.disconnect();
  });

  useEffect(() => {
    if (!name) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setFocus(null);
      setHover(null);
    };
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [name]);

  return (
    <div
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
      <div ref={band} className="relative h-[58px]">
        {name && (
          <div
            key={name}
            ref={label}
            aria-hidden
            data-bot-preview-name
            className="absolute bottom-0 z-10 max-h-full w-max max-w-[min(240px,100%)] overflow-y-auto rounded-md border border-border bg-popover px-2 py-1.5 text-ui leading-4 font-medium break-words text-popover-foreground shadow-xs [overflow-wrap:anywhere]"
          >
            {name}
          </div>
        )}
      </div>
      <div ref={strip} data-bot-preview className="flex min-w-0 gap-[4px]">
        {children}
      </div>
    </div>
  );
}

/// Animates a visual copy of the outgoing rows while the real rows commit their final layout.
export function fadeBotRoster(current: HTMLElement, overlay: HTMLElement, duration: number) {
  const copy = current.cloneNode(true) as HTMLElement;
  for (const element of copy.querySelectorAll("[id], [data-bot-slot]")) {
    element.removeAttribute("id");
    element.removeAttribute("data-bot-slot");
  }
  copy.querySelector("[data-bot-preview-name]")?.remove();
  overlay.inert = true;
  overlay.replaceChildren(copy);
  const leaving = copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration, fill: "forwards" });
  leaving.addEventListener("finish", () => copy.remove(), { once: true });
  for (const animation of current.getAnimations()) animation.cancel();
  current.animate([{ opacity: 0 }, { opacity: 1 }], { duration });
}

/// A quiet outline keeps work visible around the bot's own face and badge.
export function BotWorkingRing() {
  return <span aria-hidden className="bot-strip-working pointer-events-none absolute inset-0.5 rounded-md border border-dashed border-sidebar-foreground/65" />;
}
