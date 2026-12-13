import type { Orb as ThinkingOrb } from "@yogesharc/thinking-orbs";
import { mountOrb, type OrbOptions } from "@yogesharc/thinking-orbs/vanilla";
import { type ComponentProps, useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "@/lib/utils";

/// The thinking orb, in the page's ink and on a layer of its own.
///
/// It draws in `currentColor`, and `text-foreground` is the default because most
/// sites sit it in a muted timestamp slot, where inheriting would dim the one
/// thing in the row that says work is happening.
///
/// `will-change: transform` gives the svg a compositing layer of its own. It
/// redraws every animation frame, and a small element paints into its parent's
/// layer — so each orb in a sidebar row was repainting the whole document's tile
/// set at animation rate, which on WebKit fed a leak of retired backing stores at
/// ~1GB per hour of use (DRA-159). On its own layer a frame repaints the orb and
/// nothing else.
///
/// `shrink-0` because the library sizes the svg by `width` alone, and every site
/// puts it in a flex row beside text that truncates — a long command squeezed
/// it to a sliver.
export default function Orb({
  state, variant, size = 20, speed, paused = false, label,
  shape, render, density, dotSize, tilt, direction, className,
}: ComponentProps<typeof ThinkingOrb>) {
  const ref = useRef<SVGSVGElement>(null);
  const playback = useRef<{
    orb: ReturnType<typeof mountOrb>;
    visible: boolean;
    paused: boolean;
    sync: () => void;
  } | null>(null);
  const syncPlayback = useEffectEvent(() => {
    const current = playback.current;
    if (!current) return;
    current.paused = paused;
    current.sync();
  });

  useEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    const options = { state, variant, size, speed, label, shape, render, density, dotSize, tilt, direction } as OrbOptions;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    // At zero speed the orb uses a separate clock that stays at its resting frame.
    const mount = () => mountOrb(svg, motion.matches ? { ...options, speed: 0 } : options);
    const orb = mount();
    // The renderer skips offscreen draws but keeps requesting frames.
    orb.pause();
    const current = { orb, visible: false, paused, sync: () => {} };
    playback.current = current;
    // Blink holds still between blinks, so it sleeps until the next one
    // rather than redrawing the same frame. Each burst is a few frames at
    // ~20fps; `rest()` says how long the still stretch has left.
    const isBlink = () =>
      state === "idle" && variant === "blink" && !motion.matches && (speed ?? 1) !== 0;
    let timer = 0;
    const clearTimer = () => {
      clearTimeout(timer);
      timer = 0;
    };
    const burst = () => {
      if (!current.visible || current.paused) return;
      current.orb.play();
      clearTimer();
      timer = window.setTimeout(() => {
        current.orb.pause();
        const rest = current.orb.rest();
        clearTimer();
        if (current.visible && !current.paused)
          timer = window.setTimeout(burst, rest > 0 ? rest : GAP_MS);
      }, GAP_MS);
    };
    // A sleeping orb would keep the old theme's ink until its next blink.
    const wake = () => {
      if (current.visible && !current.paused && isBlink()) burst();
    };
    sleepers.add(wake);
    watchTheme();
    current.sync = () => {
      if (!current.visible || current.paused) {
        clearTimer();
        current.orb.pause();
      } else if (isBlink()) burst();
      else current.orb.play();
    };
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (!entry || playback.current !== current) return;
      current.visible = entry.isIntersecting;
      syncPlayback();
    });
    observer.observe(svg);
    const refreshMotion = () => {
      // The renderer reads the system preference when mounted.
      clearTimer();
      current.orb.destroy();
      current.orb = mount();
      current.orb.pause();
      syncPlayback();
    };
    motion.addEventListener("change", refreshMotion);
    return () => {
      playback.current = null;
      sleepers.delete(wake);
      clearTimer();
      motion.removeEventListener("change", refreshMotion);
      observer.disconnect();
      current.orb.destroy();
    };
  }, [state, variant, size, speed, label, shape, render, density, dotSize, tilt, direction]);

  useEffect(() => {
    syncPlayback();
  }, [paused]);

  const accessibility = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  return (
    <svg
      ref={ref}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      fill="currentColor"
      className={cn("shrink-0 text-foreground will-change-transform", className)}
      {...accessibility}
    />
  );
}

/// ~20fps while a blink plays: at 14px it reads the same as 60.
const GAP_MS = 45;

const sleepers = new Set<() => void>();
let themeWatch: MutationObserver | null = null;

/// Wakes the sleeping blink orbs when the theme changes, which `applyTheme`
/// stamps on the root element. `style` alone is a tab drag writing its
/// variables every frame, not a theme.
function watchTheme(): void {
  if (!themeWatch) {
    themeWatch = new MutationObserver((records) => {
      if (records.some((r) => r.attributeName !== "style"))
        for (const wake of sleepers) wake();
    });
    themeWatch.observe(document.documentElement, { attributes: true });
  }
}

/// Keep the Working orb's renderer and clock, with only its outer dots visible.
export function BotWorkingOrb({ working }: { working: boolean }) {
  const [present, setPresent] = useState(working);
  useEffect(() => {
    if (working) {
      setPresent(true);
    } else if (present) {
      const timeout = window.setTimeout(() => setPresent(false), 120);
      return () => window.clearTimeout(timeout);
    }
  }, [working, present]);

  return (
    <span aria-hidden className="bot-working-orb" data-working={working}>
      {(working || present) && <Orb state="working" size={52} density={0.55} paused={!working} className="block" />}
    </span>
  );
}
