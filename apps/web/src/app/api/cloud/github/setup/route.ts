import { appConfigured } from "@/lib/cloud/github-app";
import { finishInstall } from "@/lib/cloud/github-owners";
import { count } from "@/lib/cloud/github-routes";
import { requestOrigin } from "@/lib/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// The Wain GitHub App's Setup URL: where GitHub sends the browser after an
/// install or a change of repos. With the state Wain's connect put on the
/// install page, it links the owner; then the browser goes on to the org's
/// page with the outcome as codes, never as text, so nobody can put words on
/// wainhq.com with a crafted link. A GitHub failure lands there too, as
/// `github_unavailable`.
export async function GET(req: Request) {
  if (!appConfigured()) return new Response(null, { status: 404 });
  const query = new URL(req.url).searchParams;
  const go = (path: string, params: Record<string, string>) =>
    Response.redirect(`${requestOrigin(req)}${path}?${new URLSearchParams(params)}`, 303);
  const state = query.get("state");
  // `request`: a member who isn't an admin asked the org's owners to install
  // it, and GitHub sends no installation. Without a state it was a change
  // made on GitHub, which every read already picks up.
  if (query.get("setup_action") === "request") return go("/app", { github: "requested" });
  if (!state) return go("/app", { github: "updated" });
  const done = await finishInstall(state, Number(query.get("installation_id")));
  // No owner in the URL: the site's pageviews send it whole to PostHog, and
  // the org's GitHub card names the owner anyway.
  const params: Record<string, string> = done.refused ? { github: "refused", reason: done.refused.code } : { github: "connected" };
  if (done.refused) count(req, "cloud_github_connect_failed", { reason: done.refused.code });
  else count(req, "cloud_github_connected", { via: "install" });
  return go(done.org ? `/app/${done.org}` : "/app", params);
}
