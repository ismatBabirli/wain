import { userOrgs } from "@/lib/cloud/github-owners";
import { pool } from "@/lib/db";
import { bearer, userForAppToken } from "@/lib/link";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Settings → Cloud's organization picker (#254): every Wain org the app's
/// user is in, and whether they manage it.
export async function GET(req: Request) {
  const token = bearer(req);
  const user = token ? await userForAppToken(token, pool, req) : null;
  if (!user) return Response.json({ error: "invalid_token" }, { status: 401 });
  return Response.json({ orgs: await userOrgs(user.id) });
}
