import { Download, HardDrive, LockKeyhole, RotateCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import ServerPicker from "@/components/settings/ServerPicker";
import SettingsHeaderAction from "@/components/settings/headerAction";
import SettingRow from "@/components/settings/SettingRow";
import { CardRow, IconTile, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { serverName, useServers } from "@/lib/servers";
import { invoke, LOCAL, type ServerId } from "@/lib/transport";
import type { CleanupItem, CleanupPreview, CleanupReport, CleanupScanStatus, CleanupSettings } from "@/types/events";

const filters = ["All", "Worktrees", "Build caches"] as const;
type Filter = typeof filters[number];
type Review = { machine: string; filter: Filter; items: CleanupItem[]; rows: CleanupItem[]; generation: string; bytes: number };

/// Storage follows the chosen host even when that host temporarily disconnects.
export default function StorageSettings() {
  const remotes = useServers().filter((s) => !s.cloud);
  const machines = [LOCAL, ...remotes.map((s) => s.id)];
  const [picked, setPicked] = useState<ServerId>(LOCAL);
  const cache = useRef(new Map<ServerId, CleanupScanStatus>());
  const server = machines.includes(picked) ? picked : LOCAL;
  const connected = server === LOCAL || remotes.some((s) => s.id === server && s.status === "connected");
  return <Machine key={server} {...{ server, machines, connected }} cache={cache.current} onPick={setPicked} />;
}

function Machine({ server, machines, connected, cache, onPick }: {
  server: ServerId; machines: ServerId[]; connected: boolean;
  cache: Map<ServerId, CleanupScanStatus>; onPick: (s: ServerId) => void;
}) {
  const [status, setStatus] = useState(() => cache.get(server));
  const statusRef = useRef(status);
  const [policy, setPolicy] = useState<CleanupSettings | null>(() => status?.settings ?? null);
  const [days, setDays] = useState(() => String(status?.settings.retentionDays ?? 30));
  const [filter, setFilter] = useState<Filter>("All");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [report, setReport] = useState<CleanupReport | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [working, setWorking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectionNotice, setSelectionNotice] = useState("");
  const refreshRequested = useRef(false);
  const [request, setRequest] = useState(0);
  const legacy = useRef(false);
  const daysId = useId();
  const reviewTitle = useRef<HTMLHeadingElement>(null);

  const refresh = (startScan: boolean) => {
    refreshRequested.current = startScan;
    setRequest((n) => n + 1);
  };

  useEffect(() => {
    if (!connected) {
      legacy.current = false;
      setReview(null);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const apply = (next: CleanupScanStatus) => {
      if (controller.signal.aborted) return;
      const previous = statusRef.current;
      const entries = new Map(next.preview?.items.map((item) => [item.id, item]));
      if (next.preview !== null && next.preview?.scannedAt !== previous?.preview?.scannedAt) {
        const previousItems = new Map(previous?.preview?.items.map((item) => [item.id, item]));
        setPicked((ids) => new Set([...ids].filter((id) => {
          const item = entries.get(id);
          return item && selectable(item) && previousItems.get(id)?.identityToken === item.identityToken;
        })));
      }
      if (next.preview?.generation !== previous?.preview?.generation) setReview(null);
      if (next.settings.retentionDays !== previous?.settings.retentionDays) {
        setDays(String(next.settings.retentionDays));
      }
      setPolicy(next.settings);
      statusRef.current = next;
      cache.set(server, next);
      setStatus(next);
    };
    const read = async (start: boolean) => {
      try {
        if (!legacy.current) {
          try {
            const next = await invoke<CleanupScanStatus>("cleanup_scan_status", { refresh: start }, server,
              AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
            apply(next);
            if (!controller.signal.aborted) timer = setTimeout(() => void read(false), next.scanning ? 1500 : 8000);
            return;
          } catch (e) {
            if (!String(e).includes("unknown command cleanup_scan_status")) throw e;
            legacy.current = true;
          }
        }
        const previous = statusRef.current;
        const settings = await invoke<CleanupSettings>("cleanup_settings", {}, server, controller.signal)
          .catch(() => previous?.settings ?? { auto: false, retentionDays: 30 });
        apply({ settings, preview: previous?.preview ?? null, scanning: true, reviewAvailable: false, error: null });
        const preview = await invoke<CleanupPreview>("scan_cleanup", {}, server,
          AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]));
        apply({ settings: preview.settings, preview: preview.note ? previous?.preview ?? null : preview,
          scanning: false, reviewAvailable: false, error: preview.note ?? null });
      } catch (e) {
        if (controller.signal.aborted) return;
        const current = statusRef.current;
        if (current) apply({ ...current, scanning: false, reviewAvailable: false, error: String(e) });
        else setStatus({ settings: { auto: false, retentionDays: 30 }, preview: null, scanning: false, reviewAvailable: false, error: String(e) });
        if (!legacy.current) timer = setTimeout(() => void read(false), 8000);
      }
    };
    const start = refreshRequested.current;
    refreshRequested.current = false;
    if (start) legacy.current = false;
    void read(start);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [cache, connected, request, server]);

  const preview = status?.preview;
  const visible = preview?.items.filter((item) => matches(filter, item)) ?? [];
  const selected = preview?.items.filter((item) => selectable(item) && picked.has(item.id)) ?? [];
  const hidden = selected.filter((item) => !matches(filter, item)).length;
  const selectedBytes = estimate(selected, preview?.items ?? []);
  const visibleEligible = visible.filter(selectable);
  const allVisibleSelected = visibleEligible.length > 0 && visibleEligible.every((item) => picked.has(item.id));
  const machine = serverName(server);
  const canReview = connected && !working && status?.reviewAvailable === true && !!preview?.generation && !!selected.length;
  const previousCount = useRef(selected.length);

  useEffect(() => {
    if (picked.size > selected.length) {
      setPicked(new Set(selected.map((item) => item.id)));
    }
    if (previousCount.current > selected.length && status?.preview) {
      setSelectionNotice(`${selected.length} selected`);
    }
    previousCount.current = selected.length;
  }, [picked, selected, status?.preview]);

  const save = async (next: CleanupSettings) => {
    setWorking(true);
    setActionError(null);
    try {
      const saved = await invoke<CleanupSettings>("set_cleanup_settings", {
        auto: next.auto, retentionDays: next.retentionDays,
      }, server);
      setPolicy(saved);
      setDays(String(saved.retentionDays));
      refresh(false);
    } catch (e) {
      setActionError(String(e));
    } finally {
      setWorking(false);
    }
  };

  const commitDays = () => {
    if (!policy || !connected || working) return;
    const value = Number(days);
    if (!/^[1-9][0-9]*$/.test(days.trim()) || value > 0xffffffff) {
      setDays(String(policy.retentionDays));
    } else if (value !== policy.retentionDays) {
      void save({ ...policy, retentionDays: value });
    }
  };

  const clean = async (confirmation: Review) => {
    if (!canReview) return;
    setReview(null);
    setWorking(true);
    setActionError(null);
    try {
      const result = await invoke<CleanupReport>("confirm_cleanup", {
        ids: confirmation.items.map((i) => i.id), generation: confirmation.generation,
      }, server);
      setReport(result);
      setPicked(new Set());
      refresh(false);
    } catch (e) {
      setActionError(String(e));
      refresh(false);
    } finally {
      setWorking(false);
    }
  };

  const failed = !!status?.error;
  const scanning = connected && !failed && (status?.scanning ?? true);
  const scanLabel = preview
    ? `Last scan · ${scanTime(preview.scannedAt)}`
    : failed ? "Couldn’t scan this machine" : connected ? "First scan in progress" : "Disconnected";
  const scanDetail = !connected
    ? (preview ? "Disconnected. Showing the last completed results." : null)
    : failed && preview ? "Couldn’t refresh. Showing the last completed results."
    : scanning ? (preview ? "Refreshing… Showing the last completed results." : "Results will appear here when the scan finishes.")
    : preview ? `About ${formatBytes(preview.reclaimableBytes)} reclaimable` : null;

  return (
    <>
      <SettingsHeaderAction>
        <ServerPicker value={server} options={machines} onPick={onPick} label="Storage on" />
      </SettingsHeaderAction>

      <div className={`flex items-center gap-3 rounded-lg border border-hairline px-3 py-2 ${failed ? "bg-destructive/10" : "bg-card"}`}>
        <RotateCw aria-hidden className={`size-4 shrink-0 text-muted-foreground ${scanning ? "motion-safe:animate-spin" : ""}`} />
        <div role="status" className="min-w-0 flex-1">
          <p className="text-ui font-semibold">{scanLabel}</p>
          {scanDetail && <p className={`text-xs ${failed ? "text-destructive" : "text-muted-foreground"}`}>{scanDetail}</p>}
          {failed && !preview && connected && <p className="text-xs text-destructive">{status.error}</p>}
        </div>
        {connected && !scanning && <Button variant="ghost" size="sm" onClick={() => refresh(true)}>{failed ? "Retry" : "Refresh"}</Button>}
      </div>
      {actionError && <p role="status" className="text-ui text-destructive">{actionError}</p>}

      <SettingsSection title="Cleanup policy" detail={`Applies to ${machine}`}>
        <SettingsCard>
          <SettingRow id="cleanup-auto" icon={<RotateCw />} label="Automatic cleanup" description="Removes eligible unused Wain worktrees.">
            <Switch id="cleanup-auto" disabled={!connected || !policy || working}
              checked={policy?.auto ?? false}
              onCheckedChange={(auto) => policy && void save({ ...policy, auto })} />
          </SettingRow>
          <SettingRow id={daysId} icon={<Download />} label="Keep for" description="Days since last use">
            <div className="flex items-center gap-2">
              <Input id={daysId} type="number" min={1} step={1} inputMode="numeric"
                className="w-20 ps-1 text-right [&::-webkit-inner-spin-button]:ms-2"
                value={days} disabled={!connected || !policy || working}
                onChange={(e) => setDays(e.target.value)} onBlur={commitDays}
                onKeyDown={(e) => e.key === "Enter" && commitDays()} />
              <span className="text-ui text-muted-foreground">days</span>
            </div>
          </SettingRow>
        </SettingsCard>
      </SettingsSection>

      {preview ? (
        <SettingsSection title="Cleanup preview">
          <div role="group" aria-label="Filter cleanup preview" className="flex w-fit flex-wrap gap-0.5 rounded-lg bg-(--surface-well) p-1">
            {filters.map((option) => (
              <button key={option} type="button" aria-pressed={option === filter}
                className={`rounded-md px-3 py-1.5 text-xs focus-visible:outline focus-visible:outline-ring ${option === filter ? "bg-(--surface-thumb) font-medium" : "text-muted-foreground"}`}
                onClick={() => setFilter(option)}>{option}</button>
            ))}
          </div>
          {filter === "Build caches" && <p className="text-ui text-muted-foreground">Build caches are files that tools recreate. Removing them can slow the next build.</p>}
          <SettingsCard>
            {!visible.length && (
              <div className="grid justify-items-center gap-2 px-3 py-6 text-center text-ui">
                <HardDrive aria-hidden className="size-4 text-muted-foreground" />
                <p>{filter === "All" ? "Nothing to clean up" : filter === "Worktrees" ? "No worktrees found" : "No build caches found"}</p>
                {filter !== "All" && <>
                  <p className="text-xs text-muted-foreground">Other items may appear under All.</p>
                  <Button variant="ghost" size="sm" onClick={() => setFilter("All")}>Show all</Button>
                </>}
              </div>
            )}
            {visible.map((item) => (
              <label key={item.id} className="flex items-start gap-3 border-t border-hairline px-3.5 py-2.5 first:border-t-0">
                {selectable(item) ? <input type="checkbox" className="mt-1 size-4 shrink-0 accent-(--button-primary)"
                  checked={picked.has(item.id)} disabled={!connected || working}
                  onChange={({ target }) => setPicked((ids) => {
                    const next = new Set(ids);
                    if (target.checked) next.add(item.id);
                    else next.delete(item.id);
                    return next;
                  })} /> : <LockKeyhole aria-hidden className="mt-1 size-4 shrink-0 text-accent-command" />}
                <ItemDetail item={item} items={preview.items} subtitle={item.reason} />
              </label>
            ))}
          </SettingsCard>

          <div className="sticky bottom-0 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-card px-3 py-2 backdrop-blur-xl">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-semibold">{selected.length} selected{hidden > 0 && ` · ${hidden} hidden`}</div>
              <div className="text-xs text-muted-foreground">{machine}{selected.length > 0 && ` · About ${formatBytes(selectedBytes)}`}</div>
              {legacy.current && <p className="text-xs text-muted-foreground">Update Wain on this machine to review cleanup.</p>}
            </div>
            <Button variant="secondary" size="sm" disabled={!connected || working || !visibleEligible.length}
              onClick={() => setPicked((ids) => {
                const next = new Set(ids);
                for (const item of visibleEligible) {
                  if (allVisibleSelected) next.delete(item.id);
                  else next.add(item.id);
                }
                return next;
              })}>{allVisibleSelected ? "Clear visible" : "Select visible"}</Button>
            <Button size="sm" disabled={!canReview}
              onClick={() => setReview({ machine, filter, items: selected, rows: preview.items, generation: preview.generation, bytes: selectedBytes })}>
              Review cleanup
            </Button>
          </div>
        </SettingsSection>
      ) : (
        <SettingsCard><CardRow icon={<IconTile><HardDrive /></IconTile>} title="No scan results yet"
          detail={scanning ? `Wain is reading storage on ${machine}.` : undefined} /></SettingsCard>
      )}
      <p className="text-xs text-muted-foreground">Cleanup runs on the machine that owns the files.</p>
      <span role="status" className="sr-only">{selectionNotice}</span>
      {report && <ReportCard report={report} />}

      <Dialog open={!!review} onOpenChange={(open) => { if (!open) setReview(null); }}>
        {review && <DialogContent showClose={false} className="max-w-[min(568px,calc(100vw-32px))]"
          onOpenAutoFocus={(event) => { event.preventDefault(); reviewTitle.current?.focus(); }}>
          <DialogHeader>
            <DialogTitle tabIndex={-1} ref={reviewTitle}>Remove {itemCount(review.items.length)}?</DialogTitle>
            <DialogDescription>{review.machine} · About {formatBytes(review.bytes)}</DialogDescription>
          </DialogHeader>
          <div className="max-h-[min(18rem,40vh)] overflow-y-auto rounded-lg border border-hairline">
            {review.items.filter((item) => !covered(item, review.items)).map((item) => (
              <div key={item.id} className="border-t border-hairline px-3 py-2 first:border-t-0">
                <ItemDetail item={item} items={review.rows} subtitle={visibility(item, review.filter)} exact />
                {review.items.filter((cache) => item.kind === "worktree" && cache.kind === "buildCache" && parent(cache.path) === item.path).map((cache) => (
                  <div key={cache.id} className="mt-2 ps-4">
                    <ItemDetail item={cache} items={review.rows} subtitle={`Included with worktree · ${visibility(cache, review.filter)}`} exact />
                  </div>
                ))}
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">This can’t be undone. Items that fail a final safety check are kept.</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={() => setReview(null)}>Cancel</Button>
            <Button variant="destructive" size="sm" disabled={!canReview} onClick={() => void clean(review)}>Remove {itemCount(review.items.length)}</Button>
          </div>
        </DialogContent>}
      </Dialog>
    </>
  );
}

function ItemDetail({ item, items, subtitle, exact }: { item: CleanupItem; items: CleanupItem[]; subtitle: string; exact?: boolean }) {
  const worktree = item.kind === "worktree";
  const details = itemDetails(item);
  const ambiguous = exact && items.some((other) => other.id !== item.id && other.name === item.name && itemDetails(other) === details);
  return (
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap justify-between gap-x-2">
        <span className="break-all text-ui font-medium">{item.name}{worktree ? "" : "/"}</span>
        <span className="text-xs text-muted-foreground">{item.sizeUnavailable ? "Size unavailable" : `Est. ${formatBytes(estimate([item], items))}`}</span>
      </div>
      <p className="break-words text-xs text-muted-foreground">{details}</p>
      <p className={`text-xs ${exact ? "text-muted-foreground" : selectable(item) ? "text-accent-add" : "text-accent-command"}`}>{subtitle}</p>
      {ambiguous && <p className="break-all text-xs text-muted-foreground">{item.path}</p>}
    </div>
  );
}

function itemDetails(item: CleanupItem) {
  const project = basename(item.project);
  return (item.kind === "worktree" ? ["Worktree", project] : [item.tool, project, basename(parent(item.path))])
    .filter(Boolean).join(" · ");
}

function selectable(item: CleanupItem) {
  return item.kind === "worktree" ? item.expired : item.kind === "buildCache" && item.removable;
}

function matches(filter: Filter, item: CleanupItem) {
  return filter === "All" || item.kind === (filter === "Worktrees" ? "worktree" : "buildCache");
}

function visibility(item: CleanupItem, filter: Filter) {
  return `${matches(filter, item) ? "Shown in" : "Hidden by"} ${filter}`;
}

function parent(path: string) {
  return path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
}

function basename(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function covered(item: CleanupItem, picked: CleanupItem[]) {
  return item.kind === "buildCache" && picked.some((tree) => tree.kind === "worktree" && tree.path === parent(item.path));
}

function estimate(picked: CleanupItem[], items: CleanupItem[]) {
  return picked.reduce((sum, item) => {
    if (covered(item, picked)) return sum;
    if (item.inclusiveSizeBytes !== undefined) return sum + item.inclusiveSizeBytes;
    const nestedBytes = item.kind === "worktree"
      ? items.reduce((total, cache) => total + (cache.kind === "buildCache" && parent(cache.path) === item.path ? cache.sizeBytes : 0), 0)
      : 0;
    return sum + item.sizeBytes + nestedBytes;
  }, 0);
}

function scanTime(timestamp: string) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "Time unavailable";
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(undefined, { timeStyle: "short", ...(!today && { dateStyle: "medium" }) }).format(date);
}

function itemCount(count: number) {
  return `${count} ${count === 1 ? "item" : "items"}`;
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
