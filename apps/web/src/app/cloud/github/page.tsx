import type { Metadata } from "next";
import { cookies } from "next/headers";

import { BlueCard, Card, Cards, Heading, Label } from "@/components/account/SignInParts";
import { SignInShell } from "@/components/account/SignInShell";
import { readOutcome, reposLine, SETUP_COOKIE, type SetupOwner } from "@/lib/cloud/github-setup";

export const metadata: Metadata = { title: "GitHub - Wain" };

/// Opens the desktop app, which reads the GitHub card again on coming back.
const BACK = "wain://";

/// Where the browser lands after GitHub's install page (#254): what was
/// connected and to which Wain org, or why not, and Back to Wain. No session
/// needed: the browser that went to GitHub needn't be signed in here. The
/// codes come from the URL; names and the refusal's sentence only from the
/// setup route's own cookie, so a crafted link shows nothing but our words.
export default async function GitHubSetupPage({
  searchParams,
}: {
  searchParams: Promise<{ github?: string | string[]; reason?: string | string[] }>;
}) {
  const { github } = await searchParams;
  const outcome = readOutcome((await cookies()).get(SETUP_COOKIE)?.value);
  const owner = outcome?.owner ?? null;
  const back = <BlueCard label="Back to Wain" href={BACK} />;

  if (github === "connected") {
    return (
      <SignInShell>
        <Label>{owner && outcome?.org ? `Connected ${owner.login} to ${outcome.org}` : "Connected GitHub"}</Label>
        <Heading>Cloud machines can now reach its repos.</Heading>
        <Cards>
          {owner && <OwnerCard owner={owner} />}
          {back}
        </Cards>
      </SignInShell>
    );
  }
  if (github === "refused") {
    return (
      <SignInShell>
        <Label danger>{owner ? `Couldn't connect ${owner.login}` : "Couldn't connect GitHub"}</Label>
        <Heading>{outcome?.message ?? "Start the connect again from Wain."}</Heading>
        <Cards>
          {owner && <OwnerCard owner={{ ...owner, repos: null }} />}
          {back}
        </Cards>
      </SignInShell>
    );
  }
  return (
    <SignInShell>
      {github === "requested" ? (
        <>
          <Label>Asked on GitHub</Label>
          <Heading>An owner of the GitHub organization has to approve the Wain GitHub App. Once they do, connect it from Wain.</Heading>
        </>
      ) : (
        <>
          <Label>Saved on GitHub</Label>
          <Heading>Wain shows the change within a minute.</Heading>
        </>
      )}
      <Cards>{back}</Cards>
    </SignInShell>
  );
}

function OwnerCard({ owner }: { owner: SetupOwner }) {
  const kind = owner.type === "Organization" ? "GitHub organization" : "GitHub account";
  return (
    <Card
      icon={
        <span className="flex size-7 items-center justify-center bg-white/10 text-[13px] leading-4 font-semibold text-white/80 light:bg-black/[0.06] light:text-black/80">
          {owner.login[0]}
        </span>
      }
      label={owner.login}
      detail={owner.repos === null ? kind : `${kind} · ${reposLine(owner.repos)}`}
    />
  );
}
