import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendStreamingText,
  peekStreamingBlock,
  retireStreamingBlock,
  startStreamingBlock,
  useStreamingBlock,
  useStreamingKind,
} from "./useStreamingBlock";

const react = vi.hoisted(() => ({
  visible: true,
  subscribe: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useContext: () => react.visible,
  useSyncExternalStore: (subscribe: unknown, get: () => unknown) => {
    react.subscribe(subscribe);
    return get();
  },
}));

const begin = (id: string, text = "", type = "text" as "text" | "thinking" | "tool_use") =>
  startStreamingBlock(id, { index: 0, type, text, name: type === "tool_use" ? "Read" : null, callId: null });
const subscriptions: (() => void)[] = [];
function watch(read: () => unknown, listener = vi.fn()) {
  read();
  const subscribe = react.subscribe.mock.lastCall![0];
  const off = subscribe(listener) as () => void;
  subscriptions.push(off);
  return { listener, off };
}
const request = vi.fn((_callback: FrameRequestCallback) => 1);
const cancel = vi.fn();
const paint = () => request.mock.lastCall![0](0);

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  request.mockClear();
  cancel.mockClear();
  react.visible = true;
});

afterEach(() => {
  for (const off of subscriptions.splice(0)) off();
  retireStreamingBlock("a");
  retireStreamingBlock("b");
  vi.unstubAllGlobals();
});

describe("streaming publication", () => {
  it("remembers hidden and unmounted deltas without requesting frames", () => {
    begin("a", "first");
    react.visible = false;
    const { listener } = watch(() => useStreamingBlock("a"));
    const kind = watch(() => useStreamingKind("a"));
    appendStreamingText("a", 0, " second");
    begin("b");
    appendStreamingText("b", 0, "background");
    expect(request).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(kind.listener).not.toHaveBeenCalled();
    expect(useStreamingBlock("a")?.text).toBe("first");

    react.visible = true;
    expect(useStreamingBlock("a")?.text).toBe("first second");
    expect(useStreamingKind("b")).toBe("text");
    expect(peekStreamingBlock("b")?.text).toBe("background");
  });

  it("only publishes the first readable delta to a kind-only subscriber", () => {
    begin("a", "", "thinking");
    const { listener } = watch(() => useStreamingKind("a"));
    appendStreamingText("a", 0, "\n\u200b");
    expect(request).not.toHaveBeenCalled();
    appendStreamingText("a", 0, "Thought");
    appendStreamingText("a", 0, " grows");
    expect(request).toHaveBeenCalledTimes(1);
    expect(useStreamingKind("a")).toBeNull();
    paint();
    expect(useStreamingKind("a")).toBe("thinking");
    expect(listener).toHaveBeenCalledTimes(1);
    appendStreamingText("a", 0, " again");
    expect(request).toHaveBeenCalledTimes(1);

    begin("a");
    expect(listener).toHaveBeenCalledTimes(2);
    expect(useStreamingKind("a")).toBeNull();
    begin("a", "", "tool_use");
    expect(useStreamingKind("a")).toBe("tool");
  });

  it("coalesces previews across sessions and retires synchronously without flushing another session", () => {
    begin("a", "A");
    begin("b", "B");
    const a = watch(() => useStreamingBlock("a"));
    const b = watch(() => useStreamingBlock("b"));
    const old = useStreamingBlock("a");
    appendStreamingText("a", 1, " stale");
    appendStreamingText("a", 0, " one");
    appendStreamingText("a", 0, " two");
    appendStreamingText("b", 0, " three");
    expect(request).toHaveBeenCalledTimes(1);
    expect(useStreamingBlock("a")).toBe(old);
    expect(peekStreamingBlock("a")?.text).toBe("A one two");

    retireStreamingBlock("b");
    expect(useStreamingBlock("b")).toBeNull();
    expect(b.listener).toHaveBeenCalledTimes(1);
    expect(a.listener).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    paint();
    expect(a.listener).toHaveBeenCalledTimes(1);
    expect(useStreamingBlock("a")?.text).toBe("A one two");
    expect(old?.text).toBe("A");
  });

  it("cancels the last unused frame and catches up on the next subscription", () => {
    begin("a", "first");
    const { off } = watch(() => useStreamingBlock("a"));
    appendStreamingText("a", 0, " second");
    off();
    expect(cancel).toHaveBeenCalledWith(1);
    appendStreamingText("a", 0, " third");
    expect(request).toHaveBeenCalledTimes(1);
    expect(useStreamingBlock("a")?.text).toBe("first second third");
  });
});
