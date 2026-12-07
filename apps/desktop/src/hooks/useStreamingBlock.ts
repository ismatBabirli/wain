import { createContext, useCallback, useContext, useSyncExternalStore } from "react";

import { hasText } from "@/lib/botTranscript";

export type StreamingBlock = {
  index: number;
  type: "text" | "thinking" | "tool_use" | null;
  /// Prose or the raw prefix of the tool's JSON arguments.
  text: string;
  /// The tool name opens its preview. The call id matches the committed event.
  name: string | null;
  callId: string | null;
};

type Kind = "text" | "thinking" | "tool" | null;
type Entry = {
  type: StreamingBlock["type"];
  text: string;
  kind: Kind;
  shown: StreamingBlock;
  shownKind: Kind;
};
type Listener = () => void;
type Listeners = Record<"block" | "kind", Set<Listener>>;

// Hidden transcripts keep their rows and scroll state but stop following live deltas.
export const StreamingVisibilityContext = createContext(true);

const live = new Map<string, Entry>();
const observers = new Map<string, Listeners>();
const pending = new Set<string>();
let frame: number | null = null;

function currentBlock(entry: Entry): StreamingBlock {
  const { type, text, shown } = entry;
  return text === shown.text && type === shown.type ? shown : { ...shown, type, text };
}

function needsFrame(sessionId: string): boolean {
  const entry = live.get(sessionId);
  const listeners = observers.get(sessionId);
  return !!entry && !!listeners && (
    listeners.block.size > 0 || (listeners.kind.size > 0 && entry.kind !== entry.shownKind)
  );
}

function forgetFrame(sessionId: string) {
  pending.delete(sessionId);
  if (!pending.size && frame !== null) {
    cancelAnimationFrame(frame);
    frame = null;
  }
}

function publish(sessionId: string, blockChanged = false) {
  const entry = live.get(sessionId);
  const listeners = observers.get(sessionId);
  if (!listeners) return;

  const kindChanged = blockChanged || entry?.kind !== entry?.shownKind;
  if (entry) {
    entry.shownKind = entry.kind;
    if (listeners.block.size) entry.shown = currentBlock(entry);
  }
  if (kindChanged) for (const listener of listeners.kind) listener();
  for (const listener of listeners.block) listener();
}

function paint() {
  frame = null;
  for (const id of pending) {
    pending.delete(id);
    publish(id);
  }
}

function subscribe(sessionId: string | null, key: keyof Listeners, listener: Listener) {
  if (!sessionId) return () => {};
  let listeners = observers.get(sessionId);
  if (!listeners) observers.set(sessionId, listeners = { block: new Set(), kind: new Set() });
  const set = listeners[key];
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!listeners.block.size && !listeners.kind.size) observers.delete(sessionId);
    if (!needsFrame(sessionId)) forgetFrame(sessionId);
  };
}

/// A block opened or replaced. Opening a named tool can show its preview immediately.
export function startStreamingBlock(sessionId: string, block: StreamingBlock) {
  const kind = block.type === "tool_use"
    ? (block.name ? "tool" : null)
    : hasText(block.text) ? (block.type === "thinking" ? "thinking" : "text") : null;
  live.set(sessionId, { type: block.type, text: block.text, kind, shown: block, shownKind: null });
  forgetFrame(sessionId);
  publish(sessionId, true);
}

/// Accumulates deltas without copying the session map or publishing unobserved growth.
export function appendStreamingText(sessionId: string, index: number, text: string) {
  const entry = live.get(sessionId);
  if (!entry || entry.shown.index !== index || (!text && entry.type !== null)) return;
  entry.text += text;
  entry.type ??= "text";
  // Testing the assembled string on every delta forces JSC to flatten it.
  if (!entry.kind && entry.type !== "tool_use" && hasText(text))
    entry.kind = entry.type === "thinking" ? "thinking" : "text";
  if (pending.has(sessionId) || !needsFrame(sessionId)) return;
  pending.add(sessionId);
  frame ??= requestAnimationFrame(paint);
}

/// The latest block, including any deltas waiting for the next frame.
export function peekStreamingBlock(sessionId: string): StreamingBlock | null {
  const entry = live.get(sessionId);
  return entry ? currentBlock(entry) : null;
}

/// Retires the preview synchronously so its replacement can commit in the same render.
export function retireStreamingBlock(sessionId: string) {
  if (!live.delete(sessionId)) return;
  forgetFrame(sessionId);
  publish(sessionId, true);
}

/// The preview reads at most one new snapshot per frame while it grows.
export function useStreamingBlock(sessionId: string): StreamingBlock | null {
  const visible = useContext(StreamingVisibilityContext);
  const listen = useCallback(
    (listener: Listener) => subscribe(visible ? sessionId : null, "block", listener),
    [sessionId, visible],
  );
  return useSyncExternalStore(listen, () => {
    const entry = live.get(sessionId);
    if (!entry) return null;
    // A view opening after unobserved growth needs the latest text immediately.
    if (visible && !pending.has(sessionId)) entry.shown = currentBlock(entry);
    return entry.shown;
  });
}

/// Kind readers only wake when a preview appears, changes type or retires.
export function useStreamingKind(sessionId: string | null): Kind {
  const visible = useContext(StreamingVisibilityContext);
  const listen = useCallback(
    (listener: Listener) => subscribe(visible ? sessionId : null, "kind", listener),
    [sessionId, visible],
  );
  return useSyncExternalStore(listen, () => {
    const entry = sessionId ? live.get(sessionId) : undefined;
    if (!entry) return null;
    if (visible && sessionId && !pending.has(sessionId)) entry.shownKind = entry.kind;
    return entry.shownKind;
  });
}
