import { appGithubRoute, count } from "@/lib/cloud/github-routes";
import { linkOwner, listOwners } from "@/lib/cloud/github-owners";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// The org's GitHub card: the user's own GitHub account, and each owner the
/// org holds with its state and repos, read live from GitHub.
export const GET = appGithubRoute<{ org: string }>((_req, userId, { org }) => listOwners(userId, org));

/// `{login}`: links an owner the app is already installed on, once the user
/// proves on GitHub that they are it or administer it.
export const POST = appGithubRoute<{ org: string }>(async (req, userId, { org }) => {
  const body = await req.json().catch(() => null);
  const linked = await linkOwner(userId, org, body?.login);
  count(req, "cloud_github_connected", { via: "login" });
  return linked;
}, { connects: true });
