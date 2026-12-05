import { useCallback, useEffect, useState } from "react";

import type { CloudOrgs } from "@/lib/cloudGithub";
import { invoke, listen, LOCAL } from "@/lib/transport";

/// GitHub and the site send nothing when an org or a connection changes, so
/// this is read again this often, and whenever the window comes back.
const RECHECK_MS = 60_000;

/// Settings → Cloud's `cloud_orgs` (#254), which also decides whether the tab
/// is listed at all. Read while `enabled`: at once, once a minute, on window
/// focus (a connect or a new org lands after a trip to the browser), on a
/// sign-in or sign-out, and on `refresh`. `null` until the first answer, and
/// for a server too old to know the command. A failed reread keeps the last
/// answer, so a blip never takes the tab away, and the answer outlives a
/// close, so reopening Settings doesn't drop the row until the site answers.
export function useCloudOrgs(enabled: boolean) {
  const [orgs, setOrgs] = useState<CloudOrgs | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    void listen("account_changed", ({ server }) => {
      if (server === LOCAL) refresh();
    }).then((off) => (live ? (unlisten = off) : off()));
    const timer = setInterval(refresh, RECHECK_MS);
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      unlisten?.();
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    invoke<CloudOrgs>("cloud_orgs", {}, LOCAL)
      .then((now) => live && setOrgs(now))
      .catch(console.error);
    return () => {
      live = false;
    };
  }, [enabled, tick]);

  return { orgs, refresh };
}
