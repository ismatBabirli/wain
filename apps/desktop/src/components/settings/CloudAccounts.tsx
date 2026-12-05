import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowUpRight, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { CancelOrConfirm } from "@/components/settings/InRowConfirm";
import { CardRow, SegmentedRadio, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import Spinner from "@/components/ui/spinner";
import { AgentsIcon } from "@/components/WainIcons";
import {
  KEY_PAGE,
  loadCloudAccounts,
  removeCloudKey,
  saveCloudKey,
  setCloudWay,
  useCloudAccounts,
  type CloudAccount,
} from "@/lib/cloudAccounts";

const WAYS = [
  { id: "key", label: "API key" },
  { id: "machine", label: "Sign in on each machine" },
] as const;

/// Settings → Cloud → Your accounts (#257): how the agents on the reader's
/// Cloud machines sign in, per provider: an API key sealed in Wain's Vault,
/// or the agent's own sign-in on each machine, which Wain never sees. The
/// reader's own, the same in every org. Drawn to "Cloud 4 · Agent sign-in" in
/// Paper ("Wain — Design System" › Desktop).
export function AccountsSection({ orgName }: { orgName: string }) {
  const accounts = useCloudAccounts();
  const [adding, setAdding] = useState<CloudAccount | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    loadCloudAccounts().catch((e) => setError(String(e)));
  }, []);

  return (
    <SettingsSection
      title="Your accounts"
      action={<span className="text-xs leading-[15px] text-muted-foreground">These are yours, not {orgName}'s.</span>}
    >
      <SettingsCard>
        {accounts ? (
          accounts.map((a) => <AccountRow key={a.provider} account={a} onAdd={() => setAdding(a)} onError={setError} />)
        ) : (
          <div className="flex justify-center py-6">{!error && <Spinner />}</div>
        )}
      </SettingsCard>
      {error && <p className="px-0.5 text-ui text-destructive">{error}</p>}
      <p className="px-0.5 text-xs leading-4 text-muted-foreground">
        API keys let your bots' Cloud tasks run without you. Anthropic and OpenAI bill you for them.
      </p>
      {adding && <ApiKeyDialog account={adding} onClose={() => setAdding(null)} />}
    </SettingsSection>
  );
}

function AccountRow({ account, onAdd, onError }: { account: CloudAccount; onAdd: () => void; onError: (e: string | null) => void }) {
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const label = useId();
  const act = (run: () => Promise<void>) => {
    setBusy(true);
    onError(null);
    run()
      .catch((e) => onError(String(e)))
      .finally(() => setBusy(false));
  };
  const key = account.key;
  return (
    <CardRow
      icon={
        <span className="flex size-7 shrink-0 items-center justify-center self-start rounded-md bg-card ring-1 ring-hairline dark:bg-veil-strong [&>svg]:size-4">
          <AgentsIcon />
        </span>
      }
      // Wraps rather than truncating, so the largest text still names the account.
      title={<span className="min-w-0">{`${account.agentName} (${account.name})`}</span>}
      detail={key ? `API key ····${key.last4} · in your Vault` : "Signs in on each machine"}
      below={
        key && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1.5 text-ui leading-4 text-foreground">
            <span id={label} className="flex-1 whitespace-nowrap">
              Cloud tasks use
            </span>
            <SegmentedRadio
              options={WAYS}
              value={account.way}
              labelledBy={label}
              onPick={(way) => way !== account.way && act(() => setCloudWay(account.provider, way))}
            />
          </div>
        )
      }
    >
      {!key ? (
        <Button variant="outline" size="sm" onClick={onAdd}>
          Add API key
        </Button>
      ) : removing ? (
        <CancelOrConfirm
          verb="Remove"
          autoFocus
          busy={busy}
          onCancel={() => setRemoving(false)}
          onConfirm={() => act(() => removeCloudKey(account.provider).then(() => setRemoving(false)))}
        />
      ) : (
        <>
          <Button variant="outline" size="sm" onClick={onAdd}>
            Replace
          </Button>
          <Button variant="outline" size="sm" onClick={() => setRemoving(true)}>
            Remove
          </Button>
        </>
      )}
    </CardRow>
  );
}

/// Add an Anthropic (or OpenAI) API key: pasted, sent to the site sealed
/// through This Mac's server, and never kept here. `onSaved` hears the
/// account once the site took it.
export function ApiKeyDialog({
  account,
  onClose,
  onSaved,
}: {
  account: CloudAccount;
  onClose: () => void;
  onSaved?: (account: CloudAccount) => void;
}) {
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const agent = account.agent === "codex" ? "Codex" : "Claude Code";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const key = input.current?.value.trim() ?? "";
    if (!key || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveCloudKey(account.provider, key);
      if (input.current) input.current.value = "";
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-w-[440px] grid-cols-[minmax(0,1fr)] gap-[18px] p-6" showClose={false} dismissible={!busy}>
        <DialogHeader className="gap-1.5">
          <div className="flex items-center">
            <DialogTitle className="flex-1 text-lg leading-6 font-semibold">
              Add an {account.name} API key
            </DialogTitle>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label="Close"
              className="cursor-pointer rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <DialogDescription className="leading-[18px]">
            It's kept in your Vault. Your Cloud tasks use it for {agent}, and your bots' tasks run without you.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void submit(e)} autoComplete="off" className="flex flex-col gap-[18px]">
          <label className="flex flex-col gap-1.5">
            <span className="text-ui leading-4 font-medium">API key</span>
            <Input
              ref={input}
              autoFocus
              // Masked text rather than a password field, so no password
              // manager offers to save it or fill it in.
              type="text"
              name={`wain-cloud-key-${account.provider}`}
              placeholder="Paste your key"
              className="h-9 [-webkit-text-security:disc]"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              data-form-type="other"
              disabled={busy}
              aria-invalid={error ? true : undefined}
              onChange={(e) => setFilled(e.currentTarget.value.trim() !== "")}
            />
            {error && <span className="text-ui text-destructive">{error}</span>}
          </label>
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => void openUrl(KEY_PAGE[account.provider])}
              className="mr-auto flex cursor-pointer items-center gap-1 rounded-sm text-ui leading-4 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              Get a key from {account.name}
              <ArrowUpRight className="size-3" />
            </button>
            <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!filled || busy}>
              Save
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
