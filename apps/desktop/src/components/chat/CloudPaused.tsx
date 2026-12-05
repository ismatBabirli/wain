import { BillingButton, Dot, openBilling } from "@/components/settings/CloudBilling";
import { useCloudOrgs } from "@/hooks/useCloudOrgs";
import { useServers } from "@/lib/servers";
import type { ServerId } from "@/lib/transport";

/// "Paused: Plorigo is out of Cloud time." at the end of a Cloud task's chat
/// while its machine is paused for want of credit (#255), with Add credit and
/// Change plan for whoever manages the org. Drawn to "Task paused at $0, line
/// and buttons" in Paper ("Wain — Design System" › Desktop).
export default function CloudPaused({ server }: { server: ServerId | null }) {
  const machine = useServers().find((s) => s.id === server && s.cloud)?.cloudMachine ?? null;
  const paused = machine?.phase === "paused" && machine.pausedFor === "no_credit";
  // Who manages the org, and its slug, are the org list's to say.
  const { orgs } = useCloudOrgs(paused);
  if (!paused || !machine) return null;
  const org = orgs?.orgs.find((o) => o.id === machine.org.id);
  const go = (link: "plan" | "credit") => org && orgs && openBilling(orgs.siteUrl, org.slug, link);
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 py-0.5">
      <span className="flex items-center gap-2">
        <Dot d="paused" className="text-destructive" />
        <p className="min-w-0 text-tool text-foreground">Paused: {machine.org.name} is out of Cloud time.</p>
      </span>
      {org?.manage && (
        <span className="flex items-center gap-1.5">
          <BillingButton link="credit" onOpen={() => go("credit")} className="h-[26px]" />
          <BillingButton link="plan" onOpen={() => go("plan")} className="h-[26px]" />
        </span>
      )}
    </div>
  );
}
