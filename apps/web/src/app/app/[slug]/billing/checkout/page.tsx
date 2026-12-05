import type { Metadata } from "next";
import { redirect } from "next/navigation";

import type { Purchase } from "@/components/account/BillingActions";
import { TermsStep } from "@/components/account/TermsStep";
import { Heading, Label } from "@/components/account/SignInParts";
import { SignInShell } from "@/components/account/SignInShell";
import { billingPath } from "@/lib/cloud/checkout";
import { CLOUD_TERMS } from "@/lib/cloud/terms";
import { CREDIT_PACKS } from "@/lib/plans";
import { loadOrg } from "@/lib/session";

export const metadata: Metadata = { title: "Accept the Cloud terms - Wain" };

/// The purchase in the query, as the Billing page's cards send it.
function purchaseOf(q: Record<string, string | string[] | undefined>): Purchase | null {
  if (q.plan === "plus" || q.plan === "pro") return { plan: q.plan };
  if (typeof q.credit === "string" && CREDIT_PACKS.includes(Number(q.credit))) return { credit: Number(q.credit) };
  if (q.trial === "1") return { trial: true };
  return null;
}

/// "Wain — Design System" › Desktop › "Website: accept the Cloud terms before
/// first checkout": the step before a reader's first Dodo checkout for an org.
/// Accepting is recorded as the reader's own (`lib/cloud/terms.ts`), and on
/// the checkout it starts.
export default async function TermsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const { org, canManage } = await loadOrg(slug);
  const purchase = purchaseOf(await searchParams);
  if (!canManage || !purchase) redirect(billingPath(org.slug));
  return (
    <SignInShell>
      <Label>Before your first checkout</Label>
      <Heading>Accept the Cloud terms.</Heading>
      <TermsStep orgId={org.id} orgName={org.name} purchase={purchase} terms={CLOUD_TERMS} />
    </SignInShell>
  );
}
