import type { Metadata } from "next";

import { LinkGitHub } from "@/components/account/LinkGitHub";
import { H1, LEAD, PAGE } from "@/components/account/styles";
import { SiteNav } from "@/components/home/SiteNav";
import { githubAccount } from "@/lib/cloud/github-owners";
import { requireSession } from "@/lib/session";

export const metadata: Metadata = { title: "Link GitHub - Wain" };
export const dynamic = "force-dynamic";

/// Link GitHub, opened from Settings → Cloud (#254): links the reader's
/// GitHub account to the Wain account they are signed in as, through the
/// site's own GitHub sign-in, so Wain can prove which GitHub owners they may
/// connect. Coming back from GitHub lands here again and says it is done.
export default async function LinkGitHubPage() {
  const { user } = await requireSession("/app/link-github");
  const linked = await githubAccount(user.id);
  return (
    <div data-home className={PAGE}>
      <main className="px-5 pb-[120px] sm:px-8">
        <div className="mx-auto w-full max-w-[960px]">
          <SiteNav bare />
          <div className="lg:ml-[102px] lg:max-w-[756px]">
            <h1 className={H1}>{linked ? "GitHub is linked." : "Link GitHub."}</h1>
            <p className={LEAD}>
              {linked
                ? `${linked.login ? `Linked as ${linked.login}. ` : ""}Go back to Wain to connect your GitHub accounts.`
                : "Wain Cloud uses it to check which GitHub accounts and organizations you can connect."}
            </p>
            {!linked && (
              <div className="mt-10">
                <LinkGitHub available={Boolean(process.env.GITHUB_CLIENT_ID)} />
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
