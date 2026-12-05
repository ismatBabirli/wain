import type { Metadata } from "next";
import type { ReactNode } from "react";

import { BuyCard, type BuyContext, PlanLink, PortalLink } from "@/components/account/BillingActions";
import { SignInShell } from "@/components/account/SignInShell";
import { billingPage } from "@/lib/cloud/billing-page";
import { day, hoursLine, money, price } from "@/lib/cloud/spend";
import { SUPPORT_EMAIL } from "@/lib/links";
import { CREDIT_PACKS, machineById, PLANS, type PlanId, TRIAL_AWAKE, TRIAL_CENTS, TRIAL_CHECK_CENTS } from "@/lib/plans";
import { loadOrg } from "@/lib/session";

export const metadata: Metadata = { title: "Billing - Wain" };
export const dynamic = "force-dynamic";

// "Wain — Design System" › Desktop › "Website Billing": the sign-in gate's
// gray and blue cards, a card per thing, 2px apart, full width on a phone.
const CARD = "flex min-w-0 flex-col bg-[#1C1C1C] p-5 sm:p-6 light:bg-[#F4F4F5]";
const HOVER = "cursor-pointer text-left outline-none transition-colors hover:bg-[#242424] focus-visible:bg-[#242424] light:hover:bg-[#EBEBED] light:focus-visible:bg-[#EBEBED]";
const BLUE_CARD = "flex min-w-0 flex-col bg-[#1612F8] p-5 text-left text-white sm:p-6";
const BLUE = `${BLUE_CARD} outline-none transition-opacity hover:opacity-90 focus-visible:ring-1 focus-visible:ring-white/60 focus-visible:ring-inset`;
const ROWS = "-mx-5 flex flex-col gap-[2px] sm:mx-0 sm:flex-row";
const LABEL = "font-mono text-[11px] leading-[14px] tracking-[0.06em] text-white/50 uppercase light:text-black/50";
const TITLE = "text-[17px] leading-6 tracking-[-0.01em] text-white/80 light:text-black/80";
const MUTED = "text-[13px] leading-[18px] text-white/40 light:text-black/45";
const BODY = "text-[13px] leading-[18px] text-white/80 light:text-black/80";
const BIG = "font-inter text-[28px] leading-8 font-light tracking-[-0.02em] text-white tabular-nums light:text-[#0A0A0A]";
const RULE = "border-b border-white/[0.08] light:border-black/[0.08]";
const UNDERLINE = "underline decoration-1 underline-offset-[3px]";

const DEFAULT_VCPU = machineById("4cpu-8gb")!.vcpu;

/// The org's Cloud billing on wainhq.com (#255): its plan and month, the
/// plans, credit packs, the trial, receipts and payment method. Any member
/// sees the plan; only those who manage the org buy.
export default async function BillingPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { session, org } = await loadOrg(slug);
  const data = await billingPage(session.user.id, org.id);
  const s = data.summary;
  const current = s.plan.id as PlanId;
  const ctx: BuyContext = { orgId: org.id, slug: org.slug, terms: data.terms, accepted: data.termsAccepted, subscribed: !!(s.renewsAt || s.endsAt) };
  const buys = s.manage && data.payments;
  const trial = buys && s.trial.open;
  // One blue card on the page: the trial while it's open, else the plan a step up.
  const up = trial ? null : current === "free" ? "plus" : current === "plus" ? "pro" : null;
  const showMonth = current !== "free" || s.creditCents > 0 || data.month.spent || !trial;

  return (
    <SignInShell top>
      <div className="flex flex-col gap-10 sm:gap-14">
        <div className="flex flex-col gap-3 sm:gap-3.5 lg:pl-[102px]">
          <p className={LABEL}>Billing · {org.name}</p>
          <h1 className="font-inter text-[28px] leading-8 font-light tracking-[-0.03em] text-balance sm:text-[36px] sm:leading-10">
            {org.name} is on {s.plan.name}.
          </h1>
          {!s.manage && <p className={`${MUTED} mt-1`}>Ask an admin of {org.name} to change the plan.</p>}
        </div>

        {(showMonth || trial) && (
          <div className="flex flex-col gap-[2px]">
            {showMonth && (
              <div className={ROWS}>
                <PlanCard s={s} />
                <MonthCard month={data.month} />
              </div>
            )}
            {trial && (
              <div className={ROWS}>
                <div className={`${CARD} gap-7 sm:h-[220px] sm:flex-1 sm:basis-0 sm:justify-between`}>
                  <span className="flex flex-col gap-0.5">
                    <span className={TITLE}>Try Cloud: {price(TRIAL_CENTS)} free</span>
                    <span className={MUTED}>Once per organization and per person</span>
                  </span>
                  <span className="flex flex-col gap-1.5">
                    <span className={BODY}>
                      {price(TRIAL_CENTS)} of machine time, {hoursLine(TRIAL_CENTS)}
                    </span>
                    <span className={BODY}>{TRIAL_AWAKE} machines awake at once</span>
                    <span className={MUTED}>A {price(TRIAL_CHECK_CENTS)} card check, refunded at once.</span>
                  </span>
                </div>
                <BuyCard ctx={ctx} purchase={{ trial: true }} className={`${BLUE} h-[140px] justify-between sm:h-[220px] sm:flex-1 sm:basis-0`}>
                  <Arrow />
                  <span className="text-[17px] leading-6 font-medium tracking-[-0.01em]">Start trial</span>
                </BuyCard>
              </div>
            )}
          </div>
        )}

        <section className="flex flex-col gap-3.5 sm:gap-4">
          <h2 className={`${LABEL} sm:pl-6`}>Plans</h2>
          <div className={ROWS}>
            {(Object.keys(PLANS) as PlanId[]).map((id) => (
              <PlanOption key={id} id={id} current={current} blue={id === up} ctx={buys ? ctx : null} org={org.name} renewsAt={s.renewsAt} endsAt={s.endsAt} nextPlan={s.nextPlan} />
            ))}
          </div>
          <p className={`flex flex-wrap gap-x-1.5 sm:pl-6 ${MUTED}`}>
            Need more than {PLANS.pro.awake} awake at once?{" "}
            <a href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Wain Cloud above Pro")}`} className={`text-white/80 light:text-black/80 ${UNDERLINE}`}>
              Contact us
            </a>
          </p>
        </section>

        {buys && (
          <section className="flex flex-col gap-3.5 sm:gap-4">
            <div className="flex flex-col gap-1.5 sm:pl-6">
              <h2 className={LABEL}>Add credit</h2>
              <p className={MUTED}>Credit never expires. Cloud spends it once the plan&apos;s machine time is used up.</p>
            </div>
            <div className="-mx-5 grid grid-cols-2 gap-[2px] sm:mx-0 sm:flex">
              {CREDIT_PACKS.map((cents) => (
                <BuyCard key={cents} ctx={ctx} purchase={{ credit: cents }} className={`${CARD} ${HOVER} gap-6 sm:flex-1 sm:basis-0 sm:gap-10`}>
                  <Plus />
                  <span className="flex flex-col gap-0.5">
                    <span className="font-inter text-[24px] leading-7 font-light tracking-[-0.02em] text-white tabular-nums sm:text-[28px] sm:leading-8 light:text-[#0A0A0A]">
                      {price(cents)}
                      <span className="text-[12px] font-normal tracking-normal text-white/40 sm:text-[13px] light:text-black/45"> plus tax</span>
                    </span>
                    <span className="text-[12px] leading-4 text-white/40 sm:text-[13px] sm:leading-[18px] light:text-black/45">{hoursLine(cents)}</span>
                  </span>
                </BuyCard>
              ))}
            </div>
          </section>
        )}

        {s.manage && (data.receipts.length > 0 || data.card || ctx.subscribed) && (
          <div className={ROWS}>
            <div className={`${CARD} gap-2 sm:flex-[2] sm:basis-0 sm:gap-3`}>
              <h2 className={LABEL}>Receipts</h2>
              {data.receipts.length === 0 ? (
                <p className={`${MUTED} py-2.5`}>No receipts yet.</p>
              ) : (
                <ul className="flex flex-col">
                  {data.receipts.map((r, i) => (
                    <li key={r.id} className={`flex items-center gap-3 py-2.5 tabular-nums sm:gap-4 ${i < data.receipts.length - 1 ? RULE : ""}`}>
                      <span className={`${MUTED} hidden w-24 shrink-0 sm:block`}>{r.date}</span>
                      <span className="flex min-w-0 grow flex-col">
                        <span className={BODY}>{r.label}</span>
                        <span className={`${MUTED} sm:hidden`}>{r.date}</span>
                      </span>
                      <span className={`${BODY} shrink-0 text-right sm:w-16`}>{r.amount}</span>
                      <a
                        href={`/api/cloud/billing/orgs/${encodeURIComponent(org.id)}/receipts/${encodeURIComponent(r.id)}`}
                        target="_blank"
                        rel="noopener"
                        aria-label={`Receipt for ${r.label}, ${r.date}, as a PDF`}
                        className={`shrink-0 text-right text-[13px] leading-[18px] text-white/50 sm:w-10 light:text-black/50 ${UNDERLINE}`}
                      >
                        PDF
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className={`${CARD} justify-between gap-4 sm:flex-1 sm:basis-0 sm:gap-3`}>
              <div className="flex flex-col gap-3">
                <h2 className={LABEL}>Payment</h2>
                {data.card && (
                  <p className="flex flex-col gap-0.5 sm:pt-2.5">
                    <span className={BODY}>{data.card.label}</span>
                    {data.card.expires && <span className={MUTED}>Expires {data.card.expires}</span>}
                  </p>
                )}
              </div>
              {data.payments && (
                <div className="flex flex-col items-start gap-2.5">
                  <PortalLink orgId={org.id} className={BODY} />
                  {s.renewsAt && (
                    <PlanLink
                      ctx={ctx}
                      purchase={{ plan: "free" }}
                      ask={`Cancel ${s.plan.name}? It ends ${day(s.renewsAt)}, and ${org.name} moves to Free and keeps its credit.`}
                      className="text-[13px] leading-[18px] text-white/50 light:text-black/50"
                    >
                      Cancel plan
                    </PlanLink>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        <nav aria-label="Cloud policies" className="flex flex-col gap-3 sm:flex-row sm:gap-6 sm:pl-6">
          <a href="/docs/reference/cloud-terms" className={`${LABEL} transition-colors hover:text-white light:hover:text-black`}>
            Cloud terms
          </a>
          <a href="/docs/reference/refund-policy" className={`${LABEL} transition-colors hover:text-white light:hover:text-black`}>
            Refund policy
          </a>
          <a href="/docs/reference/privacy#services-we-use" className={`${LABEL} transition-colors hover:text-white light:hover:text-black`}>
            Data processors
          </a>
        </nav>
      </div>
    </SignInShell>
  );
}

type Summary = Awaited<ReturnType<typeof billingPage>>["summary"];

/// The plan, its month, what's left in dollars and hours, the included time's bar and the credit.
function PlanCard({ s }: { s: Summary }) {
  const plan = PLANS[s.plan.id as PlanId];
  const when = s.endsAt
    ? `${plan.name} ends ${day(s.endsAt)}. ${s.organization.name} moves to Free and keeps its credit.`
    : s.nextPlan && s.renewsAt
      ? `Moves to ${PLANS[s.nextPlan as PlanId].name} on ${day(s.renewsAt)}`
      : s.renewsAt
        ? `Renews ${day(s.renewsAt)}`
        : plan.id === "free"
          ? "Pay with credit as you go"
          : null;
  const used = s.includedCents > 0 ? Math.min(100, Math.round((s.includedUsedCents / s.includedCents) * 100)) : 0;
  const [left, hours] = s.left.split(" · ");
  return (
    <div className={`${CARD} gap-6 sm:flex-1 sm:basis-0 sm:gap-7`}>
      <span className="flex flex-col gap-0.5">
        <span className={TITLE}>{planName(plan.id)}</span>
        {when && <span className={MUTED}>{when}</span>}
      </span>
      <div className="flex flex-col gap-3">
        <p className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <span className={BIG}>{left}</span>
          <span className={MUTED}>{hours}</span>
        </p>
        {s.includedCents > 0 && (
          <div
            role="meter"
            aria-valuemin={0}
            aria-valuemax={s.includedCents}
            aria-valuenow={s.includedUsedCents}
            aria-valuetext={`${money(s.includedUsedCents)} of ${money(s.includedCents)} used`}
            className="h-1 bg-white/10 light:bg-black/10"
          >
            <div className="h-1 bg-white light:bg-[#0A0A0A]" style={{ width: `${used}%` }} />
          </div>
        )}
        <p className={`flex justify-between gap-4 tabular-nums ${MUTED}`}>
          <span>{s.includedCents > 0 ? `${money(s.includedUsedCents)} of ${money(s.includedCents)} used` : ""}</span>
          <span>{money(s.creditCents)} credit</span>
        </p>
      </div>
    </div>
  );
}

/// This month's spend and hours by size.
function MonthCard({ month }: { month: Awaited<ReturnType<typeof billingPage>>["month"] }) {
  return (
    <div className={`${CARD} gap-4 sm:flex-1 sm:basis-0 sm:gap-7`}>
      <span className="flex flex-col gap-0.5">
        <span className={`${TITLE} tabular-nums`}>{month.title}</span>
        <span className={MUTED}>Billed only while awake</span>
      </span>
      {month.sizes.length > 0 && (
        <ul className="flex flex-col tabular-nums">
          {month.sizes.map((m, i) => (
            <li key={m.name} className={`flex gap-3 py-[9px] sm:gap-4 ${i < month.sizes.length - 1 ? RULE : ""}`}>
              <span className={`${BODY} grow`}>{m.name}</span>
              <span className={`${MUTED} w-11 shrink-0 text-right sm:w-[60px]`}>{m.hours}</span>
              <span className={`${BODY} w-[52px] shrink-0 text-right sm:w-[60px]`}>{m.cost}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const planName = (id: PlanId) => (id === "free" ? "Free" : `${PLANS[id].name} · ${price(PLANS[id].priceCents)} a month, plus tax`);

/// One plan side by side with the others: what it includes, and the move to it.
function PlanOption({
  id,
  current,
  blue,
  ctx,
  org,
  renewsAt,
  endsAt,
  nextPlan,
}: {
  id: PlanId;
  current: PlanId;
  blue: boolean;
  ctx: BuyContext | null;
  org: string;
  renewsAt: Date | null;
  endsAt: Date | null;
  nextPlan: string | null;
}) {
  const plan = PLANS[id];
  const largest = machineById(plan.largest)!;
  const here = id === current;
  // Free is reached by cancelling; the plan that ends is kept from its own card.
  const action = !ctx ? null : here ? (endsAt || nextPlan ? `Keep ${plan.name}` : null) : id === "free" ? null : `Move to ${plan.name}`;
  const text = blue ? "text-white" : "text-white/80 light:text-black/80";
  const muted = blue ? "text-white/70" : "text-white/40 light:text-black/45";
  const body: ReactNode = (
    <>
      <span className="flex flex-col gap-0.5">
        <span className="flex items-center justify-between gap-3">
          <span className={`text-[17px] leading-6 tracking-[-0.01em] ${blue ? "font-medium" : ""} ${text}`}>{planName(id)}</span>
          {here && <span className="font-mono text-[10px] leading-[14px] tracking-[0.06em] text-white/50 uppercase light:text-black/50">Current</span>}
        </span>
        <span className={`text-[13px] leading-[18px] ${muted}`}>
          {id === "free" ? "Pay with credit as you go" : `Includes ${price(plan.includedCents)} of machine time`}
        </span>
      </span>
      <span className="flex flex-col gap-1.5">
        <span className={`text-[13px] leading-[18px] ${blue ? "text-white" : "text-white/80 light:text-black/80"}`}>Largest machine: {largest.name}</span>
        <span className={`text-[13px] leading-[18px] ${blue ? "text-white" : "text-white/80 light:text-black/80"}`}>
          {plan.awake} awake at once{id === "free" ? ", with credit" : ""}
        </span>
      </span>
      {action ? (
        <span className="flex items-center justify-between">
          <span className={`text-[17px] leading-6 tracking-[-0.01em] ${blue ? "font-medium" : ""} ${text}`}>{action}</span>
          <Arrow className={blue ? "stroke-white" : "stroke-white/80 light:stroke-black/80"} />
        </span>
      ) : (
        <span aria-hidden className="hidden h-6 sm:block" />
      )}
    </>
  );
  const shape = `gap-5 sm:h-[280px] sm:flex-1 sm:basis-0 sm:justify-between sm:gap-8`;
  const ring = here ? "shadow-[inset_0_0_0_1px_#FFFFFF59] light:shadow-[inset_0_0_0_1px_#00000040]" : "";
  // A move on a plan already paid for charges or schedules at once, with no
  // checkout page between, so it asks first.
  // A cancelled plan has no renewal but still charges: the move undoes the cancel.
  const from = PLANS[current];
  const until = renewsAt ?? endsAt;
  const ask =
    !ctx?.subscribed || here || !until
      ? undefined
      : plan.priceCents > from.priceCents
        ? `Move ${org} to ${plan.name} now? It's charged at once, less what's left of ${from.name}, and ${plan.name}'s ${price(plan.includedCents)} of machine time is there straight away.`
        : `Move ${org} to ${plan.name} on ${day(until)}? ${from.name} stays until then.`;
  if (action && ctx) {
    return (
      <BuyCard ctx={ctx} purchase={{ plan: id }} ask={ask} className={`${blue ? BLUE : `${CARD} ${HOVER}`} ${ring} ${shape}`}>
        {body}
      </BuyCard>
    );
  }
  return <div className={`${blue ? BLUE_CARD : CARD} ${ring} ${shape}`}>{body}</div>;
}

function Arrow({ className = "stroke-white" }: { className?: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden className={`shrink-0 ${className}`}>
      <path d="M4 12h14M12 5l7 7-7 7" fill="none" strokeWidth="2" strokeLinecap="square" />
    </svg>
  );
}

function Plus() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden className="size-[18px] shrink-0 stroke-white/80 sm:size-5 light:stroke-black/80">
      <path d="M12 5v14M5 12h14" fill="none" strokeWidth="2" strokeLinecap="square" />
    </svg>
  );
}
