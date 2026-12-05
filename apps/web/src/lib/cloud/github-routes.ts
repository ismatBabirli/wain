import { capture } from "../capture";
import { pool } from "../db";
import { bearer, userForAppToken } from "../link";
import { cloudOpenTo } from "./access";
import { appConfigured, GitHubError } from "./github-app";
import { OwnerRefused } from "./github-owners";

/// Wraps an app route of Settings → Cloud's GitHub card (#254): 404 while no
/// GitHub App is set up here or Cloud isn't open to the account, 401 without
/// a live app sign-in, and a refusal answered as `{error, message}` with its
/// own status. `connects` counts each refusal as a failed connect.
export function appGithubRoute<P>(
  handler: (req: Request, userId: string, params: P) => Promise<unknown>,
  { connects = false } = {},
) {
  return async (req: Request, ctx: { params: Promise<P> }) => {
    if (!appConfigured()) return new Response(null, { status: 404 });
    const token = bearer(req);
    const user = token ? await userForAppToken(token, pool, req) : null;
    if (!user) return Response.json({ error: "invalid_token" }, { status: 401 });
    if (!cloudOpenTo(user.email)) return new Response(null, { status: 404 });
    try {
      return Response.json(await handler(req, user.id, await ctx.params));
    } catch (e) {
      if (e instanceof OwnerRefused) {
        if (connects) count(req, "cloud_github_connect_failed", { reason: e.code });
        return Response.json({ error: e.code, message: e.message }, { status: e.status });
      }
      if (e instanceof GitHubError) {
        console.error(`github ${e.status}: ${e.message}`);
        return Response.json({ error: "github_unavailable", message: e.message }, { status: 502 });
      }
      throw e;
    }
  };
}

/// A GitHub account id from a path, or null for anything else.
export function accountId(text: string): number | null {
  const n = /^\d{1,16}$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/// A count of what happened, by outcome and reason alone: never an owner,
/// repo or account name.
export function count(req: Request, event: string, properties: Record<string, string> = {}) {
  void capture(event, properties, req.headers);
}
