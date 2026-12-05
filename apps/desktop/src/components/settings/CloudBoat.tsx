import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { CardRow, IconTile, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { BoatIcon } from "@/components/WainIcons";
import { loadBoat, setBoat, taskState, useBoat, type BoatAccount, type BoatState } from "@/lib/cloudBoat";
import { invoke, LOCAL } from "@/lib/transport";
import { cn } from "@/lib/utils";

/// Where Boat's own docs send a reader to make a key.
const KEYS_URL = "https://boat.dev/dashboard?tab=api-keys";

const DIALOG = "max-w-[440px] grid-cols-[minmax(0,1fr)] gap-[18px] p-6";
const DIALOG_TITLE = "text-lg leading-6 font-semibold";

const open = (url: string) => void openUrl(url).catch(console.error);

/// Settings → Cloud → Your accounts (#260): the reader's own Boat, which
/// runs their tasks' machines and bills them, the same whichever org's page
/// is open. Drawn to the "Cloud 7 · Your own Boat" boards in Paper ("Wain —
/// Design System" › Desktop). Draws nothing until the site answers, and
/// nothing where it won't (Cloud not open to the account).
export function BoatSection({ orgName }: { orgName: string }) {
  const state = useBoat();
  const [dialog, setDialog] = useState<"key" | "remove" | null>(null);
  const [busy, setBusy] = useState<"test" | "remove" | "connect" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Sign in with Boat ends in the browser; coming back is when it may have.
  useEffect(() => {
    const back = () => void loadBoat(true);
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, []);

  if (!state) return null;
  const account = state.boat;

  const act = (what: "test" | "remove" | "connect", work: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    work()
      .catch((e) => setError(String(e)))
      .finally(() => setBusy(null));
  };
  const signIn = () =>
    act("connect", async () => {
      const { url } = await invoke<{ url: string }>("cloud_boat_connect", {}, LOCAL);
      await openUrl(url);
    });
  const test = () => act("test", async () => setBoat(await invoke<BoatState>("cloud_boat_test", {}, LOCAL)));
  const remove = () => {
    if (account?.tasks.length) return setDialog("remove");
    // A task started since the last read makes the site refuse; read again
    // and ask what to do with its machine rather than repeat the refusal.
    act("remove", () =>
      removeBoat(state, null).catch(async (e) => {
        if (!(await loadBoat(true))?.boat?.tasks.length) throw e;
        setDialog("remove");
      }),
    );
  };
  const again = () => (account?.way === "sign_in" ? signIn() : setDialog("key"));

  return (
    <SettingsSection
      title="Your accounts"
      action={<span className="text-xs text-muted-foreground">These are yours, not {orgName}'s.</span>}
    >
      <SettingsCard>
        <CardRow
          icon={
            <IconTile>
              <BoatIcon />
            </IconTile>
          }
          title="Boat"
          detail={detailOf(account)}
          below={error && <p className="text-ui text-destructive">{error}</p>}
        >
          <span className="flex items-center gap-3">
          {!account ? (
            <>
              <Button variant="outline" size="sm" onClick={() => setDialog("key")}>
                Use an API key
              </Button>
              {state.signIn && (
                <Button variant="outline" size="sm" onClick={signIn} disabled={busy === "connect"}>
                  Sign in with Boat
                </Button>
              )}
            </>
          ) : account.broken ? (
            <>
              <Button variant="outline" size="sm" onClick={remove} disabled={!!busy}>
                Remove
              </Button>
              <Button size="sm" onClick={again} disabled={!!busy}>
                Connect again
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={test} disabled={!!busy}>
                {busy === "test" ? "Testing…" : "Test"}
              </Button>
              <Button variant="outline" size="sm" onClick={remove} disabled={!!busy}>
                Remove
              </Button>
            </>
          )}
          </span>
        </CardRow>
      </SettingsCard>
      {dialog === "key" && <KeyDialog onClose={() => setDialog(null)} />}
      {dialog === "remove" && account && (
        <RemoveDialog state={state} account={account} onClose={() => setDialog(null)} />
      )}
    </SettingsSection>
  );
}

/// The row's line: who it is connected as and whether Boat answered, why it
/// is broken, or what connecting means.
function detailOf(account: BoatAccount | null) {
  if (!account) return "Not connected · Tasks there go on your Boat bill";
  if (account.broken) return <span className="text-destructive">{account.broken.message}</span>;
  const who = `Connected as ${account.account.name}`;
  return account.unreachable ? `${who} · Couldn't reach Boat` : who;
}

/// Removes the Boat, `machines` saying what happens to tasks' machines on it.
async function removeBoat(state: BoatState, machines: "delete" | "keep" | null) {
  await invoke("cloud_boat_remove", { machines }, LOCAL);
  setBoat({ ...state, boat: null });
}

/// Add a Boat API key. A key Boat refuses is never saved, and the field
/// says so; nothing here keeps the key past the call.
function KeyDialog({ onClose }: { onClose: () => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    if (!key.trim() || busy) return;
    setBusy(true);
    setError(null);
    invoke<BoatState>("cloud_boat_key", { key }, LOCAL)
      .then((next) => {
        setBoat(next);
        onClose();
      })
      .catch((e) => {
        setError(String(e));
        setBusy(false);
      });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className={DIALOG} dismissible={!busy}>
        <DialogHeader className="gap-1.5">
          <DialogTitle className={DIALOG_TITLE}>Add a Boat API key</DialogTitle>
          <DialogDescription className="leading-[18px]">
            It's kept in your Vault. Tasks you run on your Boat use it, and Boat bills you for them.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <label htmlFor="boat-key" className="text-ui font-medium text-foreground">
            API key
          </label>
          <Input
            id="boat-key"
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={key}
            aria-invalid={!!error}
            onChange={(e) => {
              setKey(e.target.value);
              setError(null);
            }}
          />
          {error && (
            <p className="flex items-center gap-1.5 text-ui text-destructive">
              <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-hidden>
                <path
                  fillRule="evenodd"
                  d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 5h2v6.2h-2Zm0 8h2v2h-2Z"
                  fill="currentColor"
                />
              </svg>
              {error}
            </p>
          )}
        </form>
        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => open(KEYS_URL)}
            className="flex cursor-pointer items-center gap-1 text-ui text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            Get a key from Boat
            <ArrowUpRight className="size-3" strokeWidth={2.2} />
          </button>
          <Button variant="outline" size="sm" className="ml-auto" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={save} disabled={busy || !key.trim()}>
            Save
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/// Remove your Boat while tasks have machines on it: keep those machines on
/// Boat, where the tasks pick them up once connected again, or delete them.
function RemoveDialog({ state, account, onClose }: { state: BoatState; account: BoatAccount; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const n = account.tasks.length;
  const go = (machines: "delete" | "keep") => {
    setBusy(true);
    setError(null);
    removeBoat(state, machines)
      .then(onClose)
      .catch((e) => {
        setError(String(e));
        setBusy(false);
      });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent
        className={cn(DIALOG, "max-w-[500px]")}
        dismissible={!busy}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader className="gap-1.5">
          <DialogTitle className={DIALOG_TITLE}>Remove your Boat?</DialogTitle>
          <DialogDescription className="leading-[18px]">
            {n === 1 ? "1 task has its machine on your Boat." : `${n} tasks have machines on your Boat.`}
          </DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col overflow-hidden rounded-lg bg-muted/60 [&>li+li]:border-t [&>li+li]:border-hairline">
          {account.tasks.map((task) => (
            <li key={task.id} className="flex items-center gap-2 px-2.5 py-2 text-ui">
              <BoatIcon className="size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-foreground">{task.title || task.repo}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{taskState(task.state)}</span>
            </li>
          ))}
        </ul>
        <p className="text-ui leading-[18px] text-muted-foreground">
          Remove only keeps those machines on Boat, and the tasks can't reach them until you connect again.
        </p>
        {error && <p className="text-ui text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button ref={cancel} variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="outline" size="sm" onClick={() => go("keep")} disabled={busy}>
            Remove only
          </Button>
          <Button
            size="sm"
            onClick={() => go("delete")}
            disabled={busy}
            className="bg-destructive text-white hover:bg-destructive/90"
          >
            Delete their machines and remove
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
