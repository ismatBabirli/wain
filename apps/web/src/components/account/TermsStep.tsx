"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { type Purchase, postPurchase } from "./BillingActions";
import { BlueCard, Cards } from "./SignInParts";

const LINE = "text-[13px] leading-[18px] text-white/80 light:text-black/80";
const UNDERLINE = "underline decoration-1 underline-offset-[3px]";

/// What a buyer agrees to, in short, the box that accepts the terms, and
/// Continue to checkout, which stays shut until the box is ticked.
export function TermsStep({ orgId, orgName, purchase, terms }: { orgId: string; orgName: string; purchase: Purchase; terms: string }) {
  const router = useRouter();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!accepted || busy) return;
    setBusy(true);
    setProblem(null);
    const line = await postPurchase(orgId, purchase, terms, router);
    if (line) {
      setProblem(line);
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit}>
      <Cards>
        <div className="flex min-w-0 flex-1 basis-0 flex-col justify-between gap-8 bg-[#1C1C1C] p-6 sm:h-[300px] light:bg-[#F4F4F5]">
          <div className="flex flex-col gap-2">
            <p className="pb-1.5 font-mono text-[11px] leading-[14px] tracking-[0.06em] text-white/50 uppercase light:text-black/50">In short</p>
            <p className={LINE}>Machines are billed only while awake, in US dollars.</p>
            <p className={LINE}>At $0, every Cloud machine pauses until there&apos;s a plan or credit.</p>
            <p className={LINE}>
              After 30 days with no plan or credit, saved Cloud tasks, bots on Cloud and project setups are deleted. We warn you 7 days and 1 day before.
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <label className={`flex cursor-pointer items-start gap-2.5 ${LINE}`}>
              <span className="relative mt-px size-4 shrink-0">
                <input
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                  className="peer absolute inset-0 size-4 cursor-pointer appearance-none border border-white/40 bg-transparent checked:border-white checked:bg-white focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-white light:border-black/40 light:checked:border-[#0A0A0A] light:checked:bg-[#0A0A0A] light:focus-visible:outline-black"
                />
                <svg
                  viewBox="0 0 24 24"
                  aria-hidden
                  className="pointer-events-none absolute inset-0.5 hidden size-3 text-black peer-checked:block light:text-white"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="square"
                >
                  <path d="m5 12.5 4.5 4.5L19 7.5" />
                </svg>
              </span>
              <span>
                I accept the{" "}
                <a href="/docs/reference/cloud-terms" target="_blank" rel="noopener" className={UNDERLINE}>
                  Cloud terms
                </a>{" "}
                and the{" "}
                <a href="/docs/reference/refund-policy" target="_blank" rel="noopener" className={UNDERLINE}>
                  refund policy
                </a>{" "}
                for {orgName}.
              </span>
            </label>
            {problem && (
              <p role="alert" className="text-[13px] leading-[18px] text-[#FF6467] light:text-[#E5484D]">
                {problem}
              </p>
            )}
          </div>
        </div>
        <BlueCard label="Continue to checkout" busy={busy} disabled={!accepted} tall />
      </Cards>
    </form>
  );
}
