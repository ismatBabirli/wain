import type { NextFetchEvent, NextRequest } from "next/server";

import { capture } from "@/lib/capture";

/// Counts fetches of the install scripts, which `curl` and `irm` make and no
/// page script sees. The file is still served from `public/`; this only
/// watches. Wain's own fetchers add `via` (`update`, `app`, `cloud`), so an
/// update is not read as a new server.
export function proxy(request: NextRequest, event: NextFetchEvent) {
  if (request.method !== "GET") return;
  const via = request.nextUrl.searchParams.get("via") ?? "";
  const ua = request.headers.get("user-agent") ?? "";
  event.waitUntil(
    capture(
      "install_script_fetched",
      {
        script: request.nextUrl.pathname.endsWith(".ps1") ? "ps1" : "sh",
        via: /^[a-z]{1,16}$/.test(via) ? via : "manual",
        // The family alone: enough to tell an install from a crawler.
        client: /^curl\//.test(ua)
          ? "curl"
          : /^Wget\//i.test(ua)
            ? "wget"
            : /PowerShell/.test(ua)
              ? "powershell"
              : "other",
      },
      request.headers,
    ),
  );
}

export const config = { matcher: ["/install.sh", "/install.ps1"] };
