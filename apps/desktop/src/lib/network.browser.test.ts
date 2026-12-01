import { beforeAll, expect, it, vi } from "vitest";

import { networkOffline, offlineFailure, subscribeNetwork } from "@/lib/network";

// A plain browser on a `wain-serve`: the server refuses the app's commands.
vi.mock("@/lib/transport", async (actual) => ({
  ...(await actual<typeof import("@/lib/transport")>()),
  invoke: vi.fn(() => Promise.reject("unknown command")),
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

beforeAll(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
  subscribeNetwork(() => {});
});

it("takes the webview's word both ways when no app answers the hint", async () => {
  window.dispatchEvent(new Event("offline"));
  expect(networkOffline()).toBe(true);
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(networkOffline()).toBe(false));
  expect(offlineFailure("lost the connection to vps")).toBe(false);
});
