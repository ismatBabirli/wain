import { invoke } from "@/lib/transport";
import type { ApprovalPolicy } from "@/types/events";

export type ApprovalOptions = {
  effective: ApprovalPolicy | null;
  reviewing: boolean;
  reason: string | null;
  autoAllowed: boolean;
  manualAllowed: boolean;
};

export const REVIEW_DESCRIPTION = "Codex reviews eligible requests. The workspace sandbox stays on.";

export async function codexApprovalOptions(cwd: string): Promise<ApprovalOptions> {
  try {
    return await invoke<ApprovalOptions>("codex_approval_options", { cwd });
  } catch (error) {
    const message = String(error);
    return {
      effective: null,
      reviewing: false,
      reason: message.includes("unknown command")
        ? "Update Wain on this host to check whether Codex can review approvals."
        : message,
      autoAllowed: false,
      manualAllowed: false,
    };
  }
}
