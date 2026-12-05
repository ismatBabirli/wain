import { useEffect, useState, type ReactNode } from "react";

import { ErrorDot, useNow } from "@/components/chat/CloudStart";
import OrgBadge from "@/components/OrgBadge";
import Spinner from "@/components/ui/spinner";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { BoatIcon, CloudIcon } from "@/components/WainIcons";
import {
  awakeLine,
  onBoat,
  PHASE_LABEL,
  phaseOf,
  sizeLabel,
  spentSince,
  useCloudStart,
  type MachinePhase,
} from "@/lib/cloud";
import { SIGN_IN_NAME } from "@/lib/cloudAccounts";
import { useServers } from "@/lib/servers";
import { invoke, type ServerId } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type { Harness } from "@/types/events";

/// The task header's machine for a Cloud task (#256): its size and state,
/// and one click away who pays, how long it has been awake and what that has
/// cost so far (E1). On the reader's own Boat (#260) it says Boat bills it,
/// and how long the machine has been awake. Sign out of Claude shows where
/// the agent signed in on the machine itself (#257). Draws nothing for a task
/// off Cloud.
export default function CloudMachineChip({ sessionId, server, harness }: { sessionId: string; server: ServerId; harness: Harness }) {
  const start = useCloudStart(sessionId);
  const info = useServers().find((s) => s.id === server && s.cloud) ?? null;
  const machine = info?.cloudMachine ?? null;
  const [open, setOpen] = useState(false);
  const phase: MachinePhase | null = start
    ? start.error
      ? "failed"
      : "starting"
    : machine
      ? phaseOf(machine, info?.boat?.phase === "resuming")
      : null;
  const now = useNow(open && phase === "awake");
  const signedIn = useSignedInHere(open && phase === "awake", server, harness);
  if (!phase) return null;
  const size = start?.size ?? machine?.size ?? "";
  const org = start?.org ?? machine?.org ?? null;
  const boat = start ? start.host === "boat" : onBoat(machine);
  const Icon = boat ? BoatIcon : CloudIcon;
  const title = `${boat ? "Your Boat" : "Cloud"} · ${sizeLabel(size)}`;
  const face = (
    <>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate text-muted-foreground">{title}</span>
      <span className="ml-1 flex shrink-0 items-center gap-[5px]">
        <PhaseMark phase={phase} />
        <span className={cn("font-medium", phase === "failed" || phase === "unreachable" ? "text-destructive" : "text-foreground")}>
          {PHASE_LABEL[phase]}
        </span>
      </span>
    </>
  );
  if (phase === "deleted") {
    return <div className="flex h-[26px] min-w-0 shrink items-center gap-1.5 px-2 text-ui">{face}</div>;
  }
  const spent = machine ? spentSince(machine, info?.cloudListedAt ?? null, now) : null;
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-[26px] min-w-0 shrink cursor-pointer items-center gap-1.5 rounded-md px-2 text-ui outline-hidden hover:bg-accent/60 data-[state=open]:bg-accent"
        >
          {face}
          <Chevron />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[270px] p-[5px]">
        <Row icon={<Icon className="size-4 shrink-0 text-foreground" />} title={title}>
          {boat ? (
            "Billed by Boat"
          ) : org && (
            <span className="flex items-center gap-1.5">
              <OrgBadge org={org} small className="size-3 rounded-[3px] text-[7px]" />
              {org.name} pays
            </span>
          )}
        </Row>
        <DropdownMenuSeparator className="mx-0 my-1" />
        <Row icon={<span className="flex size-4 shrink-0 items-center justify-center"><PhaseMark phase={phase} /></span>} title={PHASE_LABEL[phase]}>
          {machine?.unreachable
            ? machine.unreachable.message
            : spent
              ? phase === "awake" || !boat
                ? awakeLine(spent.seconds, boat ? null : spent.cents)
                : "Wakes on your next message"
              : start?.error
                ? `Couldn't start: ${start.error}`
                : "Making the machine"}
        </Row>
        {signedIn && (
          <>
            <DropdownMenuSeparator className="mx-0 my-1" />
            <DropdownMenuItem
              className="gap-2.5 px-2 py-[7px] text-ui"
              onSelect={() => void invoke("sign_out_agent", { harness }, server).catch(console.error)}
            >
              <svg viewBox="0 0 24 24" className="size-4 shrink-0 text-muted-foreground" aria-hidden>
                <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Sign out of {SIGN_IN_NAME[harness]} on this machine
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/// Whether `harness` on the machine is signed in by its own sign-in, read
/// each time the menu opens: an API key in use has nothing here to sign out.
function useSignedInHere(open: boolean, server: ServerId, harness: Harness): boolean {
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    if (!open || !SIGN_IN_NAME[harness]) return;
    let live = true;
    invoke<{ harness: Harness; way: string | null }[]>("cloud_agent_sign_ins", {}, server)
      .then((all) => live && setSignedIn(all.some((a) => a.harness === harness && a.way === "machine")))
      .catch(() => live && setSignedIn(false));
    return () => {
      live = false;
    };
  }, [open, server, harness]);
  return signedIn;
}

function Row({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5 rounded-md px-2 py-[7px] text-ui">
      {icon}
      <span className="flex min-w-0 grow flex-col gap-px">
        <span className="truncate font-medium text-foreground">{title}</span>
        <span className="text-xs leading-[15px] text-muted-foreground tabular-nums">{children}</span>
      </span>
    </div>
  );
}

const Chevron = () => (
  <svg viewBox="0 0 24 24" className="size-2.5 shrink-0" aria-hidden>
    <path d="m6 9 6 6 6-6" fill="none" stroke="var(--muted-foreground)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/// Each state's glyph, as the header boards draw them.
function PhaseMark({ phase }: { phase: MachinePhase }) {
  if (phase === "starting" || phase === "waking" || phase === "restoring") return <Spinner className="size-3 shrink-0 text-foreground" />;
  if (phase === "failed") return <ErrorDot className="size-3" />;
  if (phase === "awake") return <span className="size-[7px] shrink-0 rounded-full bg-accent-add" />;
  if (phase === "unreachable") return <span className="size-[7px] shrink-0 rounded-full bg-destructive" />;
  const path: Record<"paused" | "out_of_time" | "saved" | "deleted", [string, string]> = {
    paused: ["M7 5h3.5v14H7ZM13.5 5H17v14h-3.5Z", "var(--muted-foreground)"],
    out_of_time: [
      "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19ZM8.8 8h2.4v8H8.8Zm4 0h2.4v8h-2.4Z",
      "var(--color-accent-command)",
    ],
    saved: ["M4 4h16v4H4Zm1 5.5h14V19a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1Zm4.5 2.5v2h5v-2Z", "var(--muted-foreground)"],
    deleted: ["M9 3h6l1 2h4v2H4V5h4Zm-3 5h12l-1 12a1.5 1.5 0 0 1-1.5 1.4h-7A1.5 1.5 0 0 1 7 20Z", "var(--muted-foreground)"],
  };
  const [d, fill] = path[phase];
  return (
    <svg viewBox="0 0 24 24" className="size-3 shrink-0" aria-hidden>
      <path fillRule="evenodd" d={d} fill={fill} />
    </svg>
  );
}
