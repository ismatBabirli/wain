import { useEffect, useSyncExternalStore } from "react";

import { channel } from "@/lib/channel";
import { useCloud, type CloudOrgState, type CloudState } from "@/lib/cloud";
import { invoke, LOCAL } from "@/lib/transport";

/// The reader's own Boat account (#260): connected in Settings → Cloud →
/// Your accounts, picked as Your Boat in the machine picker, and billed by
/// Boat. The server asks the site (`cloud_boat*`); this holds its answer.

export type BoatTask = { id: string; repo: string; title: string | null; state: string };
export type BoatAccount = {
  way: "key" | "sign_in";
  account: { id: string; name: string };
  /// Boat refused the key, or the sign-in ended: only connecting again helps.
  broken: { reason: "key_refused" | "sign_in_ended"; message: string } | null;
  /// Boat didn't answer just now, which changes nothing on the connection.
  unreachable: boolean;
  checkedAt: string | null;
  connectedAt: string;
  /// Cloud's sizes Boat offers this account, or null where it didn't say.
  sizes: string[] | null;
  tasks: BoatTask[];
};
/// The Wain Cloud terms in force, whether the reader accepted them, the
/// published page and what this version changed. Absent from a site before
/// the terms; `url` and `changes` from one before their links.
export type BoatTerms = { version: string; accepted: boolean; url?: string; changes?: string };
/// `cloud_boat`'s answer: whether Sign in with Boat and tasks on a Boat are
/// set up on the site, the Cloud terms, and the connection, null until one
/// is made.
export type BoatState = { signIn: boolean; available: boolean; terms?: BoatTerms; boat: BoatAccount | null };

/// The Cloud terms step a connect goes through first (#260): none where the
/// reader accepted the version in force, `changed` for a reader connected on
/// an earlier one, whose Boat keeps running their tasks until they accept.
export function termsStep(state: BoatState): "accept" | "changed" | null {
  if (!state.terms || state.terms.accepted) return null;
  return state.boat ? "changed" : "accept";
}

/// Read again after this long, since a revoked key moves nothing here.
const STALE_MS = 30_000;
let state: BoatState | null = null;
let at = 0;
let loading: Promise<BoatState | null> | null = null;
const changed = channel<void>();

/// Asks the server for the Boat connection, at most once per `STALE_MS`
/// unless `fresh`. A refusal (signed out, Cloud not open to the account, an
/// older server) reads as no Boat at all, so nothing Boat is drawn.
export function loadBoat(fresh = false): Promise<BoatState | null> {
  if (loading) return loading;
  if (!fresh && at && Date.now() - at < STALE_MS) return Promise.resolve(state);
  loading = invoke<BoatState>("cloud_boat", {}, LOCAL)
    .catch(() => null)
    .then((next) => {
      setBoat(next);
      return next;
    })
    .finally(() => (loading = null));
  return loading;
}

/// Takes an answer the server gave elsewhere (a save, a test, a remove).
export function setBoat(next: BoatState | null) {
  state = next;
  at = Date.now();
  changed.emit();
}

/// The Boat connection, loaded on first use while Cloud is on.
export function useBoat(): BoatState | null {
  const on = useCloud().on;
  useEffect(() => {
    if (on) void loadBoat();
  }, [on]);
  return useSyncExternalStore(changed.subscribe, () => (on ? state : null));
}

/// The picker's Your Boat row for a repo: not drawn, picked from with the
/// org whose GitHub access clones it, or greyed with why (Fix opens Settings
/// where only connecting again helps).
export type BoatRow =
  | { kind: "hidden" }
  | { kind: "ready"; org: CloudOrgState; sizes: string[] }
  | { kind: "greyed"; reason: string; fix: boolean };

/// Reads the Boat connection and the repo's Cloud state into the row. A
/// Boat clones through an org's GitHub access like Cloud does, but bills
/// nothing to it, so an org's plan or credit never greys it.
export function boatRow(boat: BoatState | null, cloud: CloudState | null): BoatRow {
  const account = boat?.boat;
  if (!account || !boat.available || !cloud?.signedIn || !cloud.repo || cloud.repo.refused) return { kind: "hidden" };
  const { repo } = cloud;
  const holders = cloud.orgs.filter((o) => repo.orgIds.includes(o.id));
  if (!holders.length) return { kind: "hidden" };
  if (account.broken) return { kind: "greyed", reason: account.broken.message, fix: true };
  if (account.unreachable || !account.sizes) return { kind: "greyed", reason: "Couldn't reach Boat", fix: false };
  if (!account.sizes.length) return { kind: "greyed", reason: "Boat offers none of Cloud's sizes", fix: false };
  const org = holders.find((o) => o.id === repo.payer) ?? holders[0];
  return { kind: "ready", org, sizes: account.sizes };
}

/// The size a Boat pick starts on: the last one picked on the Boat, where
/// Boat still offers it, else Cloud's default where offered, else the first.
export function boatStartingSize(cloud: CloudState, sizes: string[]): string {
  const want = [cloud.lastBoatSize, cloud.defaultSize].find((s) => s && sizes.includes(s));
  return want ?? sizes[0];
}

/// "Awake", "Paused" or "Saved": a Boat task's machine in the Remove dialog.
export const taskState = (state: string): string => state.charAt(0).toUpperCase() + state.slice(1);

/// Settings → Cloud asked for from elsewhere (the picker's Fix, a task's
/// Connect again), which `App` opens.
const settingsAsked = channel<void>();
export const askCloudSettings = () => settingsAsked.emit();
export const onCloudSettingsAsked = settingsAsked.subscribe;
