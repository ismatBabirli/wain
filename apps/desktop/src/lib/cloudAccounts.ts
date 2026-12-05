import { useSyncExternalStore } from "react";

import { channel } from "@/lib/channel";
import { invoke, LOCAL } from "@/lib/transport";
import type { Harness } from "@/types/events";

/// One of the reader's own accounts for Cloud's agents (#257), as the site
/// shows it: a key by its last four alone, and which way Cloud tasks sign
/// its agent in.
export type CloudAccount = {
  provider: "anthropic" | "openai";
  name: string;
  agent: string;
  agentName: string;
  key: { last4: string; addedAt: string } | null;
  way: "key" | "machine";
};

/// Where each provider hands out keys, for the dialog's link.
export const KEY_PAGE: Record<CloudAccount["provider"], string> = {
  anthropic: "https://console.anthropic.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
};

/// The name a sign-in card gives an agent that signs in on a Cloud machine.
export const SIGN_IN_NAME: Partial<Record<Harness, string>> = { claude_code: "Claude", codex: "Codex" };

/// The provider whose key serves `harness`.
export const PROVIDER_OF: Partial<Record<Harness, CloudAccount["provider"]>> = { claude_code: "anthropic", codex: "openai" };

// A module store: Settings, the composer's hint and a task's card read one list.
let accounts: CloudAccount[] | null = null;
const changed = channel<void>();

/// Reads the list again through This Mac's server, which holds the sign-in.
export async function loadCloudAccounts(): Promise<CloudAccount[]> {
  const answer = await invoke<{ accounts: CloudAccount[] }>("cloud_accounts", {}, LOCAL);
  accounts = answer.accounts;
  changed.emit();
  return accounts;
}

/// Puts one account the site answered back into the list.
export function putCloudAccount(account: CloudAccount) {
  accounts = (accounts ?? [account]).map((a) => (a.provider === account.provider ? account : a));
  changed.emit();
}

export const useCloudAccounts = () => useSyncExternalStore(changed.subscribe, () => accounts);

/// The account behind `harness`, once read.
export const accountOf = (list: CloudAccount[] | null, harness: Harness): CloudAccount | null =>
  list?.find((a) => a.agent === harness) ?? null;

/// Adds or replaces a key. The site seals it and makes it the way Cloud tasks
/// sign in; this side keeps nothing of it.
export async function saveCloudKey(provider: CloudAccount["provider"], key: string): Promise<CloudAccount> {
  const { account } = await invoke<{ account: CloudAccount }>("cloud_account_save", { provider, key }, LOCAL);
  putCloudAccount(account);
  return account;
}

export async function setCloudWay(provider: CloudAccount["provider"], way: CloudAccount["way"]): Promise<void> {
  const { account } = await invoke<{ account: CloudAccount }>("cloud_account_way", { provider, way }, LOCAL);
  putCloudAccount(account);
}

export async function removeCloudKey(provider: CloudAccount["provider"]): Promise<void> {
  const { account } = await invoke<{ account: CloudAccount }>("cloud_account_remove", { provider }, LOCAL);
  putCloudAccount(account);
}
