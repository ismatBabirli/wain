import { accountId, appGithubRoute } from "@/lib/cloud/github-routes";
import { OwnerRefused, ownerRepos } from "@/lib/cloud/github-owners";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Show repositories: what the app reaches on one owner the org holds.
export const GET = appGithubRoute<{ org: string; owner: string }>((_req, userId, { org, owner }) => {
  const id = accountId(owner);
  if (!id) throw new OwnerRefused(404, "not_found", "No such GitHub account.");
  return ownerRepos(userId, org, id);
});
