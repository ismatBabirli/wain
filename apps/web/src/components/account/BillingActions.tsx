"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";

/// The Billing page's buttons (#255): what each buys, posted to the site's
/// checkout route, which answers where to go next: Dodo's checkout, or back
/// to this page where the change needed no payment.

export type Purchase = { plan: "free" | "plus" | "pro" } | { credit: number } | { trial: true };

export type BuyContext = {
  orgId: string;
  slug: string;
  /// The Cloud terms' version, sent with every purchase.
  terms: string;
  /// Whether the reader has accepted that version for this org already.
  accepted: boolean;
  /// Whether the org has a subscription, so a plan change needs no checkout.
  subscribed: boolean;
};

/// The query the terms step reads its purchase from.
export const purchaseQuery = (p: Purchase) =>
  "plan" in p ? `plan=${p.plan}` : "credit" in p ? `credit=${p.credit}` : "trial=1";

/// Posts a purchase and goes where the site says; on this site, refreshes
/// it in place. Answers the line to show on a refusal, or null.
export async function postPurchase(orgId: string, purchase: Purchase, terms: string, router: ReturnType<typeof useRouter>): Promise<string | null> {
  const res = await fetch(`/api/cloud/billing/orgs/${encodeURIComponent(orgId)}/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...purchase, terms }),
  }).catch(() => null);
  const body = await res?.json().catch(() => null);
  if (!res?.ok || typeof body?.url !== "string") return body?.message ?? "That didn't go through. Try again in a minute.";
  const url = new URL(body.url, location.href);
  if (url.origin !== location.origin) {
    location.href = url.toString();
    return null;
  }
  router.push(url.pathname + url.search);
  router.refresh();
  return null;
}

function useBuy(ctx: BuyContext, purchase: Purchase) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const go = async (ask?: string) => {
    if (busy || (ask && !confirm(ask))) return;
    // A first checkout asks for the terms first; a change to a plan already
    // paid for, or a cancel, opens no checkout.
    const checkout = !("plan" in purchase) || !ctx.subscribed;
    if (checkout && !ctx.accepted) return router.push(`/app/${ctx.slug}/billing/checkout?${purchaseQuery(purchase)}`);
    setBusy(true);
    setProblem(null);
    const line = await postPurchase(ctx.orgId, purchase, ctx.terms, router);
    setProblem(line);
    // Leaving for Dodo keeps the button busy until the page goes.
    if (line || !checkout) setBusy(false);
  };
  return { busy, problem, go };
}

/// A whole card that buys: a plan, a credit pack or the trial.
export function BuyCard({ ctx, purchase, ask, className, children }: { ctx: BuyContext; purchase: Purchase; ask?: string; className: string; children: ReactNode }) {
  const { busy, problem, go } = useBuy(ctx, purchase);
  return (
    <button type="button" onClick={() => go(ask)} aria-busy={busy || undefined} className={`${className} ${busy ? "cursor-progress opacity-70" : ""}`}>
      {children}
      {problem && (
        <span role="alert" className="text-[13px] leading-[18px] text-[#FF6467] light:text-[#E5484D]">
          {problem}
        </span>
      )}
    </button>
  );
}

const LINK = "cursor-pointer text-left underline decoration-1 underline-offset-[3px] disabled:cursor-progress disabled:opacity-60";

/// Cancel plan, or Keep for a plan that ends, as an underlined line.
export function PlanLink({ ctx, purchase, ask, className, children }: { ctx: BuyContext; purchase: Purchase; ask?: string; className: string; children: ReactNode }) {
  const { busy, problem, go } = useBuy(ctx, purchase);
  return (
    <>
      <button type="button" onClick={() => go(ask)} disabled={busy} className={`${LINK} ${className}`}>
        {children}
      </button>
      {problem && (
        <span role="alert" className="text-[13px] leading-[18px] text-[#FF6467] light:text-[#E5484D]">
          {problem}
        </span>
      )}
    </>
  );
}

/// Manage payment method: Dodo's customer portal.
export function PortalLink({ orgId, className }: { orgId: string; className: string }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const open = async () => {
    setBusy(true);
    setProblem(null);
    const res = await fetch(`/api/cloud/billing/orgs/${encodeURIComponent(orgId)}/portal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).catch(() => null);
    const body = await res?.json().catch(() => null);
    if (res?.ok && typeof body?.url === "string") return void (location.href = body.url);
    setProblem(body?.message ?? "That didn't go through. Try again in a minute.");
    setBusy(false);
  };
  return (
    <>
      <button type="button" onClick={open} disabled={busy} className={`${LINK} ${className}`}>
        Manage payment method
      </button>
      {problem && (
        <span role="alert" className="text-[13px] leading-[18px] text-[#FF6467] light:text-[#E5484D]">
          {problem}
        </span>
      )}
    </>
  );
}
