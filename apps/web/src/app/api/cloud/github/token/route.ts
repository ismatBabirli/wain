import { BoatError, listByLabel } from "@/lib/cloud/boat";
import { stateOf } from "@/lib/cloud/cloud";
import { githubToken, grantKey } from "@/lib/cloud/github";
import { appConfigured } from "@/lib/cloud/github-app";

export const runtime = "nodejs";

/// Whether the machine created with `nonce` as its `wain-tag` is up. A grant
/// only works while its machine does.
async function alive(nonce: string) {
  const state = (await listByLabel(`wain-tag=${nonce}`)).map(stateOf);
  return state.some((s) => s === "starting" || s === "running");
}

/// A Cloud machine trades its grant for an hour-long token on its one repo,
/// checked afresh every time (#254).
export async function POST(req: Request) {
  const secret = process.env.WAIN_CLOUD_SECRET;
  if (!appConfigured() || !secret || !process.env.BOAT_API_KEY) return new Response(null, { status: 404 });
  try {
    return await githubToken(req, { key: grantKey(secret), alive });
  } catch (e) {
    if (!(e instanceof BoatError)) throw e;
    console.error(`boat ${e.status} ${e.code}: ${e.message}`);
    return Response.json({ error: e.code, message: e.message }, { status: 502 });
  }
}
