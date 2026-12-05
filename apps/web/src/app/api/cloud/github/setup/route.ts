import { appConfigured } from "@/lib/cloud/github-app";
import { finishInstall } from "@/lib/cloud/github-owners";
import { count } from "@/lib/cloud/github-routes";
import { encodeOutcome, SETUP_COOKIE, SETUP_PAGE, type SetupOutcome } from "@/lib/cloud/github-setup";
import { requestOrigin } from "@/lib/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// The Wain GitHub App's Setup URL: where GitHub sends the browser after an
/// install or a change of repos. With the state Wain's connect put on the
/// install page, it links the owner; then the browser goes on to the page
/// that says what happened, the outcome as codes in the URL, never as text,
/// so nobody can put words on wainhq.com with a crafted link. The owner and
/// the refusal's sentence ride a ten-minute cookie instead: the site's
/// pageviews send the URL whole to PostHog. A GitHub failure lands there too,
/// as `github_unavailable`.
export async function GET(req: Request) {
  if (!appConfigured()) return new Response(null, { status: 404 });
  const query = new URL(req.url).searchParams;
  const origin = requestOrigin(req);
  const go = (params: Record<string, string>, outcome?: SetupOutcome) => {
    const headers = new Headers({ Location: `${origin}${SETUP_PAGE}?${new URLSearchParams(params)}` });
    if (outcome) {
      const secure = origin.startsWith("https:") ? "; Secure" : "";
      headers.append(
        "Set-Cookie",
        `${SETUP_COOKIE}=${encodeOutcome(outcome)}; Path=${SETUP_PAGE}; Max-Age=600; HttpOnly; SameSite=Lax${secure}`,
      );
    }
    return new Response(null, { status: 303, headers });
  };
  const state = query.get("state");
  // `request`: a member who isn't an admin asked the org's owners to install
  // it, and GitHub sends no installation. Without a state it was a change
  // made on GitHub, which every read already picks up.
  if (query.get("setup_action") === "request") return go({ github: "requested" });
  if (!state) return go({ github: "updated" });
  const done = await finishInstall(state, Number(query.get("installation_id")));
  const outcome = { org: done.org?.name ?? null, owner: done.owner, message: done.refused?.message ?? null };
  if (done.refused) {
    count(req, "cloud_github_connect_failed", { reason: done.refused.code });
    return go({ github: "refused", reason: done.refused.code }, outcome);
  }
  count(req, "cloud_github_connected", { via: "install" });
  return go({ github: "connected" }, outcome);
}
