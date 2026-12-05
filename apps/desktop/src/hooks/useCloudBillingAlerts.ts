import { useEffect } from "react";

import { useCloudOrgs } from "@/hooks/useCloudOrgs";
import { pushNotice } from "@/hooks/useNotices";
import { billingAlert, type BillingSummary } from "@/lib/cloudBilling";
import { isWindowFocused } from "@/lib/focus";
import { notifyOS } from "@/lib/notify";
import { toggles } from "@/lib/notifySettings";
import { useServers } from "@/lib/servers";
import { playNotification } from "@/lib/sound";
import { invoke, LOCAL } from "@/lib/transport";

/// Alerts already shown, by `BillingAlert.key`, so each shows once on this Mac.
const SEEN = "wain.cloudAlerts";
/// Enough for every org's few keys a month; the oldest go first.
const KEEP = 60;
/// Each org's summary is read at most this often: it carries the month's usage.
const EVERY_MS = 5 * 60_000;

const lastRead = new Map<string, number>();

function seen(): string[] {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(SEEN) ?? "[]");
    return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

const markSeen = (keys: string[]) =>
  localStorage.setItem(SEEN, JSON.stringify([...seen().filter((k) => !keys.includes(k)), ...keys].slice(-KEEP)));

/// The prefix a billing alert's banner carries in place of a session id, so a
/// click on it opens Settings → Cloud on that org.
export const CLOUD_ALERT = "cloud:";

/// Wain Cloud's desktop alerts (#255): an org at 80%, at $0, and 7 days and
/// 1 day before its saved Cloud work is deleted, read off each org's plan
/// summary and shown once each — a card while the window has focus, a
/// banner while it doesn't, under the Messages to me switch. Raised by the
/// app, since the server's alerts each belong to a session and these don't.
/// Only orgs the reader manages or has a Cloud machine in are read.
export function useCloudBillingAlerts(enabled: boolean) {
  const { orgs } = useCloudOrgs(enabled);
  const servers = useServers();

  // Runs on every `cloud_orgs` answer, once a minute; each org's own read is
  // spaced by `EVERY_MS`.
  useEffect(() => {
    if (!enabled || !orgs?.signedIn) return;
    const machines = servers.flatMap((s) => (s.cloud && s.cloudMachine ? [s.cloudMachine] : []));
    const ids = new Set([...orgs.orgs.filter((o) => o.manage).map((o) => o.id), ...machines.map((m) => m.org.id)]);
    for (const id of ids) {
      if (Date.now() - (lastRead.get(id) ?? 0) < EVERY_MS) continue;
      lastRead.set(id, Date.now());
      void invoke<BillingSummary>("cloud_billing", { org: id }, LOCAL)
        .then((summary) => {
          const mine = machines.filter((m) => m.org.id === id);
          const alert = billingAlert(summary, {
            machine: mine.length > 0,
            paused: mine.some((m) => m.phase === "paused" && m.pausedFor === "no_credit"),
          });
          if (!alert || seen().includes(alert.key)) return;
          markSeen([alert.key, ...alert.also]);
          if (!toggles().messages) return;
          if (isWindowFocused()) {
            playNotification();
            pushNotice({ sessionId: id, kind: "cloud", label: alert.title, detail: alert.body });
            void invoke("track_alert", { kind: "cloud", surface: "card" }).catch(() => {});
          } else {
            notifyOS(`${CLOUD_ALERT}${id}`, "cloud", alert.title, alert.body);
            void invoke("track_alert", { kind: "cloud", surface: "banner" }).catch(() => {});
          }
        })
        .catch(() => lastRead.delete(id));
    }
  }, [enabled, orgs]); // eslint-disable-line react-hooks/exhaustive-deps
}
