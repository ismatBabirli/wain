import { appGithubRoute } from "@/lib/cloud/github-routes";
import { connectUrl } from "@/lib/cloud/github-owners";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Connect GitHub: the install page the app opens in the browser. GitHub
/// sends the browser back to `/api/cloud/github/setup`.
export const POST = appGithubRoute<{ org: string }>((_req, userId, { org }) => connectUrl(userId, org), {
  connects: true,
});
