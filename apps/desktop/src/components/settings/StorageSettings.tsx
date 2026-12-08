import { Download, HardDrive, RotateCw } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";

import ServerPicker from "@/components/settings/ServerPicker";
import SettingsHeaderAction from "@/components/settings/headerAction";
import SettingRow from "@/components/settings/SettingRow";
import { CardRow, IconTile, Note, Notes, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { serverName, useServers } from "@/lib/servers";
import { invoke, listen, LOCAL, type ServerId } from "@/lib/transport";
import type { CleanupItem, CleanupPreview, CleanupReport, CleanupSettings } from "@/types/events";

/// Settings → Storage (#374). The policy and the files both live on the machine
/// picked at the top, so every call names it; a phone draws the same commands.
export default function StorageSettings() {
  const remotes = useServers().filter((s) => !s.cloud && s.status === "connected");
  const machines: ServerId[] = [LOCAL, ...remotes.map((s) => s.id)];
  const [picked, setPicked] = useState<ServerId>(LOCAL);
  // A machine that went away takes the pick back to this one.
  const server = machines.includes(picked) ? picked : LOCAL;
  return <Machine key={server} server={server} machines={machines} onPick={setPicked} />;
}

function Machine({ server, machines, onPick }: { server: ServerId; machines: ServerId[]; onPick: (s: ServerId) => void }) {
  const [policy, setPolicy] = useState<CleanupSettings | null>(null);
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [report, setReport] = useState<CleanupReport | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState("30");
  const daysId = useId();

  const read = useCallback(() => {
    invoke<CleanupSettings>("cleanup_settings", {}, server)
      .then((p) => {
        setPolicy(p);
        setDays(String(p.retentionDays));
      })
      .catch((e) => setError(String(e)));
  }, [server]);

  const scan = useCallback(() => {
    setBusy(true);
    invoke<CleanupPreview>("scan_cleanup", {}, server)
      .then((p) => {
        setPreview(p);
        // The policy rides the scan, so one call keeps the two in step.
        setPolicy(p.settings);
        setDays(String(p.settings.retentionDays));
        setPicked(new Set());
        setError(null);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setBusy(false));
  }, [server]);

  useEffect(() => {
    read();
    scan();
  }, [read, scan]);

  // The server's automatic pass announces itself, so an open page updates
  // instead of showing a preview from before it ran.
  useEffect(() => {
    let live = true;
    let off: (() => void) | undefined;
    void listen("cleanup_ran", ({ server: from }) => {
      if (from === server) scan();
    }).then((unlisten) => {
      if (!live) return unlisten();
      off = unlisten;
    });
    return () => {
      live = false;
      off?.();
    };
  }, [server, scan]);

  const save = (next: CleanupSettings) => {
    setPolicy(next);
    invoke<CleanupSettings>("set_cleanup_settings", { auto: next.auto, retentionDays: next.retentionDays }, server)
      .then((saved) => {
        setPolicy(saved);
        setError(null);
      })
      .catch((e) => {
        setError(String(e));
        read();
      });
  };

  const commitDays = () => {
    if (!policy) return;
    // Whole days, one or more. 29 is as valid as 30; anything else is refused
    // rather than rounded into something the reader did not type.
    if (!/^[1-9][0-9]*$/.test(days.trim())) {
      setDays(String(policy.retentionDays));
      return;
    }
    const n = Number(days);
    if (n !== policy.retentionDays) save({ ...policy, retentionDays: n });
  };

  // A worktree is picked only when it is past retention as well as safe; a
  // cache is on demand. The server checks both again, this is what the reader sees.
  const selectable = (i: CleanupItem) => (i.kind === "buildCache" ? i.removable : i.expired);
  const removable = preview?.items.filter(selectable) ?? [];
  const selected = removable.filter((i) => picked.has(i.id));
  const selectedBytes = selected.reduce((n, i) => n + i.sizeBytes, 0);
  const toggle = (item: CleanupItem) => {
    setPicked((held) => {
      const next = new Set(held);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
  };
  const clean = () => {
    setAsking(false);
    invoke<CleanupReport>("clean_cleanup", { ids: selected.map((i) => i.id) }, server)
      .then((r) => {
        setReport(r);
        scan();
      })
      .catch((e) => setError(String(e)));
  };

  const machine = preview?.machine ?? serverName(server);

  return (
    <>
      <SettingsHeaderAction>
        <ServerPicker value={server} options={machines} onPick={onPick} label="Storage on" />
      </SettingsHeaderAction>

      {error && <p className="px-1 text-ui text-destructive">{error}</p>}
      {preview?.note && <p className="px-1 text-ui text-accent-command">{preview.note}</p>}

      <SettingsSection title="Cleanup policy" detail={`Applies to ${serverName(server)}`}>
        <SettingsCard>
          <SettingRow
            id="cleanup-auto"
            icon={<RotateCw />}
            label="Automatic cleanup"
            description="Removes unused Wain worktrees and rebuildable caches once they pass the retention period and every safety check."
          >
            <Switch
              id="cleanup-auto"
              disabled={!policy}
              checked={policy?.auto ?? false}
              onCheckedChange={(on) => policy && save({ ...policy, auto: on })}
            />
          </SettingRow>
          <SettingRow
            id={daysId}
            icon={<Download />}
            label="Keep for"
            description="Days since last use. Any whole number, one or more. Local changes, unpushed commits, locks and live sessions always keep a worktree."
          >
            <div className="flex items-center gap-2">
              <Input
                id={daysId}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                className="w-20 ps-1 text-right [&::-webkit-inner-spin-button]:ms-2"
                value={days}
                disabled={!policy}
                onChange={(e) => setDays(e.target.value)}
                onBlur={commitDays}
                onKeyDown={(e) => e.key === "Enter" && commitDays()}
              />
              <span className="text-ui text-muted-foreground">days</span>
            </div>
          </SettingRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Cleanup preview"
        detail={
          preview
            ? `${machine} · ${formatBytes(preview.reclaimableBytes)} reclaimable of ${formatBytes(preview.totalBytes)}`
            : "Reading this machine…"
        }
        action={
          <Button variant="ghost" size="icon-sm" aria-label="Rescan" disabled={busy} onClick={scan}>
            <RotateCw className={busy ? "animate-spin" : undefined} />
          </Button>
        }
      >
        <SettingsCard>
          {preview && preview.items.length === 0 && (
            <CardRow icon={<IconTile><HardDrive /></IconTile>} title="Nothing to clean up" detail="No leftover Wain worktrees or rebuildable caches on this machine." dim />
          )}
          {preview?.items.map((item) => (
            <PreviewRow key={item.id} item={item} selectable={selectable(item)} checked={picked.has(item.id)} onToggle={() => toggle(item)} />
          ))}
        </SettingsCard>
        <div className="flex items-center gap-2 px-1 pt-1">
          <span className="text-xs text-muted-foreground">
            {selected.length} of {removable.length} selected · {formatBytes(selectedBytes)}
          </span>
          {removable.length > 0 && (
            <button
              type="button"
              className="cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
              onClick={() => setPicked(new Set(removable.map((i) => i.id)))}
            >
              Select all
            </button>
          )}
          <div className="flex-1" />
          <Button variant="secondary" size="sm" disabled={!selected.length} onClick={() => setAsking(true)}>
            Clean up{selected.length ? ` ${selected.length}` : ""}
          </Button>
        </div>
      </SettingsSection>

      {report && <ReportCard report={report} />}

      <Notes>
        <Note>Only worktrees Wain created under attached projects are scanned, plus the caches inside them. Other repositories and caches are never touched.</Note>
        <Note>A worktree is kept whenever its safety cannot be established: an unreadable checkout, an unknown last use, a locked or active session, local changes, or commits that exist only there.</Note>
        <Note>Cleanup runs on the machine that owns the files, so a connected server is cleaned by its own Wain, not by this app.</Note>
      </Notes>

      <Dialog open={asking} onOpenChange={setAsking}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Clean up {selected.length} item{selected.length === 1 ? "" : "s"}?</DialogTitle>
            <DialogDescription>
              This removes {formatBytes(selectedBytes)} of files on {machine}: Wain worktrees and rebuildable caches. Work here that is not committed or pushed is never among them. It cannot be undone.
            </DialogDescription>
          </DialogHeader>
          {/* The exact items, not just a count: the confirm is the last place
              a wrong pick can be seen before it is gone. */}
          <div className="max-h-56 overflow-y-auto rounded-lg border border-hairline">
            {selected.map((item) => (
              <div key={item.id} className="flex items-center gap-2 border-t border-hairline px-3 py-1.5 text-ui first:border-t-0">
                <span className="truncate text-foreground">{item.kind === "worktree" ? "Worktree" : "Cache"} · {item.name}</span>
                <span className="ml-auto flex-shrink-0 text-xs text-muted-foreground">{formatBytes(item.sizeBytes)}</span>
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>Cancel</Button>
            <Button variant="destructive" size="sm" onClick={clean}>Remove</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function PreviewRow({ item, selectable, checked, onToggle }: { item: CleanupItem; selectable: boolean; checked: boolean; onToggle: () => void }) {
  // The checkbox is a button so a protected row still shows its reason on
  // hover, which a disabled input would swallow.
  return (
    <div className="flex items-start gap-3 border-t border-hairline px-3.5 py-2.5 first:border-t-0">
      <button
        type="button"
        aria-label={selectable ? `Select ${item.name}` : `${item.name} is protected`}
        aria-pressed={checked}
        disabled={!selectable}
        onClick={onToggle}
        className={`mt-0.5 flex size-4 flex-shrink-0 items-center justify-center rounded-[4px] border text-[10px] ${
          checked ? "border-primary bg-primary text-primary-foreground" : "border-input text-transparent"
        } ${selectable ? "cursor-pointer" : "cursor-default opacity-50"}`}
      >
        ✓
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span className="truncate text-ui text-foreground">{item.kind === "worktree" ? "Worktree" : "Cache"} · {item.name}</span>
          <span className="ml-auto flex-shrink-0 text-xs text-muted-foreground">{formatBytes(item.sizeBytes)}</span>
        </div>
        <div className="truncate text-xs text-muted-foreground" title={item.path}>{item.path}</div>
        <div className={`text-xs ${item.removable ? "text-(--accent-add)" : "text-(--accent-command)"}`}>{item.reason}</div>
      </div>
    </div>
  );
}

function ReportCard({ report }: { report: CleanupReport }) {
  return (
    <SettingsSection title="Last cleanup" detail={`${formatBytes(report.freedBytes)} freed`}>
      <SettingsCard>
        {report.removed.map((r) => (
          <CardRow key={r.id} icon={<IconTile><Download /></IconTile>} title={`Removed ${r.name}`} detail={formatBytes(r.sizeBytes)} />
        ))}
        {report.skipped.map((s) => (
          <CardRow key={s.id} icon={<IconTile dim><HardDrive /></IconTile>} title={`Kept ${s.name}`} detail={s.reason} dim />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

/// Bytes as a reader says them: one decimal past a gigabyte, whole below.
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
