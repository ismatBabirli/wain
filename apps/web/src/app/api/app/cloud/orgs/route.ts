import { cloudOpenTo } from "@/lib/cloud/access";
import { appConfigured } from "@/lib/cloud/github-app";
import { userOrgs } from "@/lib/cloud/github-owners";
import { pool } from "@/lib/db";
import { bearer, userForAppToken } from "@/lib/link";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Settings → Cloud's organization picker (#254): every Wain org the app's
/// user is in, and whether they manage it. Gated like the GitHub card it
/// leads to: 404 while no GitHub App is set up or Cloud isn't open to them.
export async function GET(req: Request) {
  if (!appConfigured()) return new Response(null, { status: 404 });
  const token = bearer(req);
  const user = token ? await userForAppToken(token, pool, req) : null;
  if (!user) return Response.json({ error: "invalid_token" }, { status: 401 });
  if (!cloudOpenTo(user.email)) return new Response(null, { status: 404 });
  return Response.json({ orgs: await userOrgs(user.id) });
}
