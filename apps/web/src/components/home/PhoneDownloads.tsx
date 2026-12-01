"use client";

import { useEffect, useState } from "react";

import { AppleGlyph } from "@/components/AppleGlyph";
import { APP_STORE } from "@/lib/links";
import { posthog } from "@/lib/posthog";

const FILLED =
  "inline-flex h-10 items-center gap-2 rounded-[6px] bg-white px-4 text-[14px] leading-5 font-medium text-[#0B0B0F] shadow-[inset_0_-1px_0_#4D4C4C,0_1px_2px_#00000040,0_10px_28px_-10px_#00000099] transition-opacity hover:opacity-90 light:bg-[#0A0A0A] light:text-white light:shadow-[inset_0_-1px_0_#000,0_1px_2px_#00000040]";
const LINK =
  "text-white underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white light:text-[#0A0A0A] light:decoration-black/30 light:hover:decoration-black";

/// The hero's buttons on a phone: the iPhone app, then a line pointing at the
/// desktop apps. An Android phone gets the line alone, since there is no
/// Android download to offer yet. The button renders until the user agent is
/// read, so the server's HTML is right for every phone but Android.
export function PhoneDownloads({ className = "" }: { className?: string }) {
  const [android, setAndroid] = useState(false);
  useEffect(() => setAndroid(/Android/i.test(navigator.userAgent)), []);

  return (
    <div className={className}>
      {!android && (
        <div className="mt-8 flex flex-col">
          <a
            href={APP_STORE}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => posthog.capture("app_store_click", { from: "hero" }, { transport: "sendBeacon" })}
            className={`${FILLED} w-full justify-center`}
          >
            <AppleGlyph className="-mt-0.5 size-4" />
            Download for iPhone
          </a>
        </div>
      )}
      <p className={`${android ? "mt-8" : "mt-4"} text-[14px] leading-5 tracking-[-0.01em] text-white/50 light:text-black/50`}>
        {android ? "Wain is on Mac, Windows and Linux." : "Also on Mac, Windows and Linux."}{" "}
        <a href="/download" className={LINK}>
          All downloads
        </a>
      </p>
    </div>
  );
}
