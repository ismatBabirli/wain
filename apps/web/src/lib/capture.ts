// PostHog from the server, for what no page script sees: an install script
// fetched by `curl`, an account made inside an OAuth callback. A plain POST
// rather than posthog-node, which batches and flushes on a timer that a
// returning proxy or hook would cut short.
const KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY;

/// Sends one anonymous event, or nothing on a build without a key. Never
/// throws: a lost count is better than a failed install or sign-up.
export async function capture(
  event: string,
  properties: Record<string, string | undefined>,
  headers: Headers,
  distinctId: string = crypto.randomUUID(),
): Promise<void> {
  if (!KEY) return;
  // Cloudflare's, so PostHog notes the visitor's country rather than this
  // server's. The project drops the address once the country is read.
  const ip = headers.get("cf-connecting-ip");
  try {
    await fetch("https://us.i.posthog.com/i/v0/e/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: KEY,
        event,
        distinct_id: distinctId,
        properties: {
          ...properties,
          source: "site",
          $process_person_profile: false,
          ...(ip && { $ip: ip }),
        },
      }),
      signal: AbortSignal.timeout(3000),
    });
  } catch (e) {
    console.error("[capture]", event, e);
  }
}

/// The id in the site's PostHog cookie, so a server event joins that visitor's
/// pageviews and download clicks. None for a browser asking not to be tracked,
/// which the page script honours too (`respect_dnt`).
export function visitorId(headers: Headers): string | undefined {
  if (headers.get("sec-gpc") === "1" || headers.get("dnt") === "1") return;
  const m = headers.get("cookie")?.match(/(?:^|;\s*)ph_[^=;]*_posthog=([^;]+)/);
  if (!m) return;
  try {
    const id: unknown = JSON.parse(decodeURIComponent(m[1])).distinct_id;
    return typeof id === "string" && id.length <= 200 ? id : undefined;
  } catch {
    return;
  }
}
