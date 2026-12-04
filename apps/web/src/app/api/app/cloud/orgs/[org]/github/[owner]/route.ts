import { accountId, appGithubRoute, count } from "@/lib/cloud/github-routes";
import { OwnerRefused, unlinkOwner } from "@/lib/cloud/github-owners";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Disconnect: drops the owner from this org alone. The app stays installed
/// on GitHub, where other orgs may still use it.
export const DELETE = appGithubRoute<{ org: string; owner: string }>(async (req, userId, { org, owner }) => {
  const id = accountId(owner);
  if (!id) throw new OwnerRefused(404, "not_found", "No such GitHub account.");
  const done = await unlinkOwner(userId, org, id);
  if (done.removed) count(req, "cloud_github_disconnected");
  return done;
});
