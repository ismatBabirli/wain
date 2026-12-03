// The Mac app's own browser, for the servers demo: CEF's tabs per session as
// `cef.rs` keeps them, answering the pane's `browser_*` calls and, through the
// host link, the local server's `wain browser` steps — one store for both, as
// the real app has one Chromium for both. No page is drawn: the pane's stage
// stays empty where the native view would sit.

import { emit } from "@tauri-apps/api/event";

import type { BrowserTab } from "@/lib/browser";

const tabs = new Map<string, BrowserTab[]>();
/// The agent's own tab per session, `DRIVEN` in automation.rs.
const driven = new Map<string, number>();
let next = 1;

const of = (sessionId: string) => tabs.get(sessionId) ?? [];

function put(sessionId: string, list: BrowserTab[]) {
  tabs.set(sessionId, list);
  void emit("browser_tabs", { sessionId, tabs: list });
}

function make(url: string): BrowserTab {
  const title = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  return { id: next++, url, title, favicon: "", loading: false, active: true, canGoBack: false, canGoForward: false, error: null };
}

function open(sessionId: string, url: string, newTab: boolean, at?: number): number {
  const list = of(sessionId);
  const target = at ?? list.find((t) => t.active)?.id;
  if (!newTab && target !== undefined) {
    put(sessionId, list.map((t) => (t.id === target ? { ...t, url, title: make(url).title } : t)));
    return target;
  }
  const tab = make(url);
  put(sessionId, [...list.map((t) => ({ ...t, active: false })), tab]);
  return tab.id;
}

/// The pane's calls, as the app answers them itself.
export function answerPane(cmd: string, a: Record<string, unknown>): { answered: boolean; value?: unknown } {
  const sessionId = String(a.sessionId ?? "");
  switch (cmd) {
    case "chromium_status":
      return { answered: true, value: { state: "ready", version: "demo", sizeBytes: 0 } };
    case "browser_tabs":
      return { answered: true, value: of(sessionId) };
    case "browser_open":
      open(sessionId, String(a.url), !!a.newTab, a.tab as number | undefined);
      return { answered: true, value: null };
    case "browser_activate":
      put(sessionId, of(sessionId).map((t) => ({ ...t, active: t.id === a.id })));
      return { answered: true, value: null };
    case "browser_close": {
      const left = of(sessionId).filter((t) => t.id !== a.id);
      if (left.length && !left.some((t) => t.active)) left[left.length - 1] = { ...left[left.length - 1], active: true };
      put(sessionId, left);
      return { answered: true, value: null };
    }
    case "browser_move":
      return { answered: true, value: of(sessionId) };
    case "browser_history":
      return { answered: true, value: [] };
    case "browser_snapshot":
      return { answered: true, value: "" };
    case "browser_nav":
    case "browser_layout":
    case "browser_pins":
    case "browser_shutter_ready":
    case "browser_devtools":
    case "browser_pick":
      return { answered: true, value: null };
    default:
      return { answered: false };
  }
}

type Step = { sessionId: string; action: { action: string; url?: string; id?: number } };

/// One `wain browser` step the local server hands its app (`ask_app`), the
/// verbs the demo needs: tab, open, tab new/switch/close, get url.
export function answerStep(step: Step): unknown {
  const { sessionId, action } = step;
  const list = of(sessionId);
  const mine = driven.get(sessionId) ?? list.find((t) => t.active)?.id;
  const ok = (output: string, data: unknown = null) => ({ status: "browser", output, data });
  switch (action.action) {
    case "tabs":
      return ok(
        list.length ? list.map((t) => `${t.id} ${t.id === mine ? "* " : "  "}${t.title} — ${t.url}`).join("\n") : "no tabs",
        list.map((t) => ({ id: t.id, active: t.id === mine, url: t.url, title: t.title, discarded: false })),
      );
    case "open": {
      const id = open(sessionId, action.url!, mine === undefined, mine);
      driven.set(sessionId, id);
      return ok(`opened ${action.url}`);
    }
    case "tab_new": {
      const id = open(sessionId, action.url ?? "about:blank", true);
      driven.set(sessionId, id);
      return ok(`tab ${id}`);
    }
    case "tab_switch":
      driven.set(sessionId, action.id!);
      return ok(`tab ${action.id}`);
    case "tab_close":
      answerPane("browser_close", { sessionId, id: action.id ?? mine });
      return ok("closed");
    default:
      return { status: "error", message: `the demo's browser has no ${action.action}` };
  }
}
