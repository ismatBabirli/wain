import type { Metadata } from "next";
import { headers } from "next/headers";

import { BlueCard, Card, Cards, Heading, Label } from "@/components/account/SignInParts";
import { SignInShell } from "@/components/account/SignInShell";
import { auth } from "@/lib/auth";
import { boatAccountName } from "@/lib/cloud/boat-account";

export const metadata: Metadata = { title: "Boat - Wain" };

/// Opens the desktop app, which reads the Boat row again on coming back.
const BACK = "wain://";

/// Why a Sign in with Boat didn't connect, by the callback's code.
const FAILED: Record<string, string> = {
  expired: "That sign-in ran out. Start it again from Wain.",
  wrong_account: "This browser is signed in to Wain as someone else. Sign in as yourself and start again from Wain.",
  signed_out: "Sign in to Wain in this browser, then start again from Wain.",
  missing_scope: "Wain needs everything it asked Boat for. Start again from Wain and leave every box ticked.",
  boat_refused: "Boat didn't finish the sign-in. Start it again from Wain.",
  org_required: "Boat can't tell which of your organizations to use. Allow one place only.",
  account_unusable: "Boat says your account can't be used right now.",
  boat_unreachable: "Couldn't reach Boat. Try again from Wain in a minute.",
  sign_in_unavailable: "Sign in with Boat isn't set up yet. Use an API key in Wain.",
  terms_not_accepted: "Accept the Wain Cloud terms in Wain, then connect again.",
};

/// Where the browser lands after Boat's sign-in (#260): connected, with the
/// Boat account's name read from this browser's own session, or why not, and
/// Back to Wain. Only codes ride the URL, so a crafted link shows only our words.
export default async function BoatReturnPage({
  searchParams,
}: {
  searchParams: Promise<{ boat?: string | string[]; reason?: string | string[] }>;
}) {
  const { boat, reason } = await searchParams;
  const back = <BlueCard label="Back to Wain" href={BACK} />;

  if (boat === "connected") {
    const session = await auth.api.getSession({ headers: await headers() });
    const name = session ? await boatAccountName(session.user.id) : null;
    return (
      <SignInShell>
        <Label>Boat connected</Label>
        <Heading>Your tasks can now run on your Boat account.</Heading>
        <Cards>
          {name && <Card icon={<BoatTile />} label={name} detail="Boat account · Billed by Boat" />}
          {back}
        </Cards>
      </SignInShell>
    );
  }
  if (boat === "cancelled") {
    return (
      <SignInShell>
        <Label>Boat not connected</Label>
        <Heading>You stopped on Boat, so nothing changed. Connect it from Wain whenever you like.</Heading>
        <Cards>{back}</Cards>
      </SignInShell>
    );
  }
  return (
    <SignInShell>
      <Label danger>Couldn't connect Boat</Label>
      <Heading>{(typeof reason === "string" && FAILED[reason]) || "Start the connect again from Wain."}</Heading>
      <Cards>{back}</Cards>
    </SignInShell>
  );
}

function BoatTile() {
  return (
    <span className="flex size-7 items-center justify-center bg-white/10 light:bg-black/[0.06]">
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden className="fill-white/80 light:fill-black/80">
        <path d="M11.2 2.8v12H4.6Z M12.8 5.6v9.2h5.6Z M2.6 16.6h18.8l-2.3 3.6a1.6 1.6 0 0 1-1.35.75H6.25a1.6 1.6 0 0 1-1.35-.75Z" />
      </svg>
    </span>
  );
}
