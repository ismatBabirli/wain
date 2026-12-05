import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowUpRight, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CloudIcon, InfoIcon } from "@/components/WainIcons";
import { trackFeature } from "@/lib/analytics";
import { money, sizeLabel } from "@/lib/cloud";
import {
  billingUrl,
  headerButtons,
  hours,
  meter,
  planDetail,
  planInfo,
  planStrip,
  planTitle,
  price,
  spenderTitle,
  spendersLine,
  tryState,
  usageBars,
  usageEnds,
  usageTitle,
  type BillingSummary,
  type BillingUsage,
  type Spender,
} from "@/lib/cloudBilling";
import { cn } from "@/lib/utils";

/// Settings → Cloud's Plan and Usage sections (#255), drawn to "Cloud 2 ·
/// Plans and spend" in Paper ("Wain — Design System" › Desktop). Buying is the
/// website's: every button opens the org's Billing page there.

const ALERT = "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 5h2v6.2h-2Zm0 8h2v2h-2Z";
const PAUSED = "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19ZM8.8 8h2.4v8H8.8Zm4 0h2.4v8h-2.4Z";

/// A filled circle with its glyph cut out, in `className`'s colour.
export function Dot({ d, className }: { d: "alert" | "paused"; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("size-4 shrink-0", className)} fill="currentColor" aria-hidden>
      <path fillRule="evenodd" d={d === "alert" ? ALERT : PAUSED} />
    </svg>
  );
}

export type BillingLink = "plan" | "credit" | "trial";

const FEATURE: Record<BillingLink, string> = { plan: "cloud_plan_opened", credit: "cloud_credit_opened", trial: "cloud_trial_opened" };
const LABEL: Record<Exclude<BillingLink, "trial">, string> = { plan: "Change plan", credit: "Add credit" };

/// Opens the org's Billing page on the site, counted by which button did it.
export function openBilling(site: string, slug: string, link: BillingLink) {
  trackFeature(FEATURE[link]);
  void openUrl(billingUrl(site, slug)).catch(console.error);
}

/// Change plan or Add credit: an outlined button that leaves for the browser.
export function BillingButton({ link, onOpen, className }: { link: "plan" | "credit"; onOpen: () => void; className?: string }) {
  return (
    <Button variant="outline" size="sm" onClick={onOpen} className={className}>
      {LABEL[link]}
      <ArrowUpRight className="size-[11px] text-muted-foreground" strokeWidth={2.6} />
    </Button>
  );
}

export function PlanSection({ summary: s, site, slug }: { summary: BillingSummary; site: string; slug: string }) {
  const now = new Date();
  const go = (link: BillingLink) => openBilling(site, slug, link);
  const strip = planStrip(s, now);
  const detail = planDetail(s, now);
  const trying = tryState(s);

  return (
    <SettingsSection title="Plan">
      <SettingsCard className="overflow-clip">
        {strip && (
          <div
            role="status"
            className={cn("flex items-start gap-2.5 py-[11px] pr-3.5 pl-5", strip.tone === "out" ? "bg-destructive/12" : "bg-accent-command/16")}
          >
            <Dot
              d={strip.tone === "out" ? "paused" : "alert"}
              className={cn("mt-0.5", strip.tone === "out" ? "text-destructive" : "text-accent-command")}
            />
            <div className="flex min-w-0 flex-1 flex-col items-start gap-2.5">
              <p className="text-ui leading-5 text-foreground tabular-nums">{strip.text}</p>
              {strip.buttons && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <BillingButton link="credit" onOpen={() => go("credit")} />
                  <BillingButton link="plan" onOpen={() => go("plan")} />
                </div>
              )}
            </div>
          </div>
        )}
        <div className="flex items-center gap-3 pl-3.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-card ring-1 ring-hairline dark:bg-veil-strong [&>svg]:size-4">
            <CloudIcon />
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3 py-[13px] pr-3">
            <div className="flex min-w-0 flex-1 basis-48 flex-col gap-[3px]">
              <p className="text-ui leading-4 font-medium text-foreground">{planTitle(s)}</p>
              {detail && <p className="text-ui leading-4 text-muted-foreground">{detail}</p>}
            </div>
            {trying ? (
              <Button size="sm" onClick={() => go("trial")}>
                Try Cloud: {price(s.trial.cents)} free
                <ArrowUpRight className="size-[11px] opacity-70" strokeWidth={2.6} />
              </Button>
            ) : (
              headerButtons(s, now) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <BillingButton link="plan" onOpen={() => go("plan")} />
                  <BillingButton link="credit" onOpen={() => go("credit")} />
                </div>
              )
            )}
          </div>
        </div>
        {!trying && <Balance summary={s} now={now} />}
      </SettingsCard>
    </SettingsSection>
  );
}

const TONE = { normal: "bg-foreground", warn: "bg-accent-command", out: "bg-destructive" } as const;

function Balance({ summary: s, now }: { summary: BillingSummary; now: Date }) {
  const m = meter(s);
  const info = planInfo(s, now);
  return (
    <div className="flex pl-[54px]">
      <div className="flex min-w-0 flex-1 flex-col gap-3 border-t border-hairline pt-3.5 pr-3.5 pb-4">
        <div className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
          <span className="text-[22px] leading-7 font-semibold tracking-tight text-foreground">{m.amount}</span>
          {m.hours && <span className="text-ui leading-4 text-muted-foreground">{m.hours}</span>}
        </div>
        {m.used !== null && (
          <div
            role="meter"
            aria-label="Cloud time used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(m.used * 100)}
            className="flex h-1.5 shrink-0 overflow-clip rounded-full bg-(--fill-soft)"
          >
            <div className={cn("h-1.5 rounded-full", TONE[m.tone])} style={{ width: `${m.used * 100}%` }} />
          </div>
        )}
        <div className="flex items-center justify-between gap-3 text-ui leading-4 text-muted-foreground tabular-nums">
          <span>{m.start}</span>
          {m.end && <span>{m.end}</span>}
        </div>
        {info.map((line) => (
          <div key={line.text} className="flex items-start gap-2 pt-0.5">
            <InfoIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <p className={cn("min-w-0 flex-1 text-ui leading-5 tabular-nums", line.muted ? "text-muted-foreground" : "text-foreground")}>
              {line.text}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

/// The biggest spenders the card lists before Show all.
const SHOWN = 3;

export function UsageSection({ usage: u }: { usage: BillingUsage }) {
  const [all, setAll] = useState(false);
  const now = new Date();
  const bars = usageBars(u, now);
  const [first, last] = usageEnds(u, now);
  return (
    <SettingsSection title="Usage">
      <SettingsCard>
        <div className="flex flex-col gap-3 p-3.5">
          <p className="text-ui leading-4 font-medium text-foreground tabular-nums">{usageTitle(u)}</p>
          <div aria-hidden className="flex h-[84px] items-end gap-1">
            {bars.map((bar, i) => (
              <div
                key={i}
                className={cn(
                  "min-w-0 flex-1",
                  bar.state === "none" ? "h-[3px] bg-(--fill-soft)" : "rounded-t-[2.5px]",
                  bar.state === "spent" && "bg-foreground",
                  bar.state === "today" && "bg-foreground/38",
                )}
                style={bar.state === "none" ? undefined : { height: `max(3px, ${bar.share * 100}%)` }}
              />
            ))}
          </div>
          <div className="flex justify-between text-xs leading-[14px] text-muted-foreground">
            <span>{first}</span>
            <span>{last}</span>
          </div>
        </div>
        <div className="flex flex-col px-3.5">
          {u.sizes.map((size) => (
            <Figures key={size.size} className="border-t border-hairline py-2.5" seconds={size.seconds} cents={size.cents}>
              <span className="min-w-0 flex-1 truncate text-ui leading-4 text-foreground">{sizeLabel(size.size)}</span>
            </Figures>
          ))}
        </div>
        {u.spenders.length > 0 && (
          <div className="flex flex-col px-3.5">
            <p className="border-t border-hairline pt-3.5 pb-1 text-ui leading-4 font-medium text-foreground">Biggest spenders</p>
            {u.spenders.slice(0, SHOWN).map((s) => (
              <SpenderRow key={s.key} spender={s} className="py-2" />
            ))}
            {u.spenders.length > SHOWN ? (
              <button
                type="button"
                onClick={() => setAll(true)}
                className="-mx-3.5 cursor-pointer rounded-b-xl border-t border-hairline px-3.5 py-3 text-left text-ui leading-4 font-medium text-muted-foreground outline-none hover:bg-(--veil-raised) hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                Show all
              </button>
            ) : (
              <div className="h-1.5" />
            )}
          </div>
        )}
      </SettingsCard>
      {all && <SpendersDialog usage={u} onClose={() => setAll(false)} />}
    </SettingsSection>
  );
}

/// A row's hours and dollars, right-aligned in the card's two columns.
function Figures({
  seconds,
  cents,
  size,
  money: wide = 56,
  className,
  children,
}: {
  seconds: number;
  cents: number;
  size?: string;
  money?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex items-center gap-3", className)}>
      {children}
      <span className="w-24 shrink-0 text-right text-ui leading-4 text-muted-foreground tabular-nums">{hours(seconds, size)}</span>
      <span className="shrink-0 text-right text-ui leading-4 text-foreground tabular-nums" style={{ width: wide }}>
        {money(cents)}
      </span>
    </div>
  );
}

function SpenderRow({ spender: s, className, wide }: { spender: Spender; className?: string; wide?: number }) {
  return (
    <Figures seconds={s.seconds} cents={s.cents} size={s.size} money={wide} className={className}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui leading-4 text-foreground">{spenderTitle(s)}</span>
        {s.by && <span className="truncate text-xs leading-[15px] text-muted-foreground">{s.by}</span>}
      </div>
    </Figures>
  );
}

function SpendersDialog({ usage: u, onClose }: { usage: BillingUsage; onClose: () => void }) {
  const done = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="max-w-[520px] grid-cols-[minmax(0,1fr)] gap-[18px] p-6"
        showClose={false}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          done.current?.focus();
        }}
      >
        <DialogHeader className="gap-1.5">
          <div className="flex items-center">
            <DialogTitle className="flex-1 text-lg leading-6 font-semibold">Biggest spenders</DialogTitle>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="cursor-pointer rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <DialogDescription className="leading-[18px] tabular-nums">{spendersLine(u)}</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[438px] flex-col overflow-y-auto rounded-lg bg-background dark:bg-(--veil-card)">
          {u.spenders.map((s) => (
            <SpenderRow key={s.key} spender={s} wide={48} className="border-hairline px-3 py-2 not-first:border-t" />
          ))}
        </div>
        <div className="flex justify-end">
          <Button ref={done} size="sm" onClick={onClose}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
