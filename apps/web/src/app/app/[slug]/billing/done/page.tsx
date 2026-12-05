import type { Metadata } from "next";

import { Refresh } from "@/components/account/Refresh";
import { BlueCard, Card, Cards, Heading, Label } from "@/components/account/SignInParts";
import { SignInShell } from "@/components/account/SignInShell";
import { bought } from "@/lib/cloud/billing-page";
import { billingPath } from "@/lib/cloud/checkout";
import { loadOrg } from "@/lib/session";

export const metadata: Metadata = { title: "Billing - Wain" };
export const dynamic = "force-dynamic";

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);

/// "Wain — Design System" › Desktop › "Website return": where Dodo's checkout
/// sends the buyer back. It names what was bought once Dodo's webhook has
/// landed, and waits for it until then.
export default async function DonePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const { session, org } = await loadOrg(slug);
  const q = await searchParams;
  const b = await bought(session.user.id, org.id, { payment_id: one(q.payment_id), subscription_id: one(q.subscription_id), status: one(q.status) });
  const billing = billingPath(org.slug);
  const initial = (
    <span className="flex size-7 items-center justify-center bg-white/10 text-[13px] leading-4 font-semibold text-white/80 light:bg-black/[0.06] light:text-black/80">
      {org.name.slice(0, 1).toUpperCase()}
    </span>
  );

  if (b.kind === "failed")
    return (
      <SignInShell>
        <Label danger>Billing · {org.name}</Label>
        <Heading>The payment didn&apos;t go through.</Heading>
        <Cards>
          <Card icon={initial} label={org.name} detail="Nothing was charged." />
          <BlueCard label="Back to Billing" href={billing} />
        </Cards>
      </SignInShell>
    );

  if (b.kind === "pending")
    return (
      <SignInShell>
        <Label>Billing · {org.name}</Label>
        <Heading>Finishing your payment.</Heading>
        <Cards>
          <Card icon={initial} label={org.name} detail={<Refresh />} />
          <BlueCard label="Back to Billing" href={billing} />
        </Cards>
      </SignInShell>
    );

  return (
    <SignInShell>
      <Label>Billing · {org.name}</Label>
      <Heading>{b.heading}</Heading>
      <Cards>
        <Card icon={initial} label={org.name} detail={b.detail} href={billing} />
        {/* Opens the desktop app, which claims wain:// and focuses itself. */}
        <BlueCard label="Back to Wain" href="wain://" />
      </Cards>
    </SignInShell>
  );
}
