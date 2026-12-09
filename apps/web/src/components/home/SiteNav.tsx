import Link from "next/link";
import { GitHubGlyph } from "@/components/GitHubGlyph";
import { Wordmark } from "@/components/Wordmark";
import { fetchStars, formatStars } from "@/lib/github";
import { REPO } from "@/lib/links";
import { SchemeToggle } from "./SchemeToggle";

const NAV_CELL =
  "h-full shrink-0 items-center justify-center gap-1.5 border-l border-white/20 font-mono text-[11px] leading-[14px] tracking-[0.06em] text-white uppercase transition-colors hover:bg-white/10 focus-visible:relative focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 light:border-black/15 light:text-[#0A0A0A] light:hover:bg-black/5";

/// The wordmark masks the homepage tiles unless the nav sits on a bare page.
export async function SiteNav({
  bare = false,
  current,
  showPricing = false,
}: { bare?: boolean; current?: "download" | "pricing"; showPricing?: boolean } = {}) {
  const stars = await fetchStars();
  const pricingPage = current === "pricing";
  const pricingLink = showPricing || pricingPage;

  return (
    <nav aria-label="Main" className={`flex items-stretch ${pricingPage ? "mx-auto h-[46px] w-fit rounded-lg border border-white/20 light:border-black/15" : "h-10 justify-between"}`}>
      <Link href="/" aria-label="Wain home" className={`flex shrink-0 items-center focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 ${pricingPage ? "px-2 sm:px-4" : pricingLink ? "w-[120px] pl-4 max-[379px]:w-[84px] max-[379px]:pl-1" : "w-[120px] pl-4"} ${bare ? "" : "bg-black light:bg-white"}`}>
        <Wordmark className={`h-[18px] w-auto text-white light:text-[#0A0A0A] ${pricingPage ? "max-[350px]:h-[15px]" : ""}`} />
      </Link>
      {/* Each cell draws its own divider so hidden links leave no extra line. */}
      <div className={`flex ${pricingPage ? "" : "border-r border-b border-white/20 light:border-black/15"}`}>
        <SchemeToggle className={`${NAV_CELL} flex w-10 cursor-pointer ${pricingPage ? "overflow-hidden [&>svg]:h-full" : ""}`} />
        {/* A plain anchor: /docs is another deployment behind a rewrite, so
            client-side routing has nothing to route to. */}
        <a href="/docs" className={`${NAV_CELL} hidden w-[72px] sm:flex`}>
          Docs
        </a>
        <a
          href={REPO}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Wain on GitHub, ${formatStars(stars)} stars`}
          className={`${NAV_CELL} w-20 ${pricingPage ? "hidden sm:flex" : pricingLink ? "hidden min-[480px]:flex" : "flex max-[359px]:hidden"}`}
        >
          <GitHubGlyph className="size-3" />
          {formatStars(stars)}
        </a>
        {pricingLink && (
          <Link href="/pricing" aria-current={pricingPage ? "page" : undefined} className={`${NAV_CELL} flex w-16 aria-[current=page]:bg-white/10 aria-[current=page]:underline underline-offset-4 light:aria-[current=page]:bg-black/5`}>
            Pricing
          </Link>
        )}
        <a href="/download" aria-current={current === "download" ? "page" : undefined} className={`${NAV_CELL} flex ${pricingLink ? "w-[86px] max-[379px]:w-[74px] min-[480px]:w-[115px]" : "w-[115px]"} aria-[current=page]:bg-white/10 light:aria-[current=page]:bg-black/5`}>
          Download
        </a>
      </div>
    </nav>
  );
}
