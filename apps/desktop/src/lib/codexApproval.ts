import { invoke } from "@/lib/transport";
import type { ApprovalPolicy, Harness } from "@/types/events";

export type ApprovalOptions = {
  effective: ApprovalPolicy | null;
  reviewing: boolean;
  reason: string | null;
  autoAllowed: boolean;
  manualAllowed: boolean;
  legacyHost?: true;
};

export const REVIEW_DESCRIPTION = "Codex reviews eligible requests. The workspace sandbox stays on.";

function missingCommand(error: unknown, command: string): boolean {
  return (error instanceof Error ? error.message : error) === `unknown command ${command}`;
}

export async function codexApprovalOptions(cwd: string): Promise<ApprovalOptions> {
  try {
    return await invoke<ApprovalOptions>("codex_approval_options", { cwd });
  } catch (error) {
    if (missingCommand(error, "codex_approval_options")) {
      return {
        effective: "auto",
        reviewing: false,
        reason: "Update Wain on this host to check whether Codex can review approvals.",
        autoAllowed: true,
        manualAllowed: true,
        legacyHost: true,
      };
    }
    return {
      effective: null,
      reviewing: false,
      reason: String(error),
      autoAllowed: false,
      manualAllowed: false,
    };
  }
}

export async function setCodexApproval(sessionId: string, choice: boolean | null): Promise<void> {
  try {
    await invoke("set_codex_approval", { sessionId, choice });
  } catch (error) {
    // Auto already goes through the base permissionMode field on the next send.
    if (choice !== false || !missingCommand(error, "set_codex_approval")) throw error;
  }
}

export function allowsCodexMode(options: ApprovalOptions | null, mode: ApprovalPolicy): boolean {
  if (!options) return true;
  if (mode === "auto") return options.effective !== null && options.autoAllowed;
  if (mode === "manual") return options.effective !== null && options.manualAllowed;
  return true;
}

export function dispatchTaskPrompt<T>(
  args: Record<string, unknown> & {
    harness: Harness;
    permissionMode: ApprovalPolicy;
    isNewSession: boolean;
    codexAutoReview: boolean | null;
  },
  options: ApprovalOptions | null,
): Promise<T> {
  // Dispatch in this call stack so a follow-up cannot overtake a new task.
  // A host with no completed probe still enforces its own policy on send.
  if (args.isNewSession && args.harness === "codex" && options) {
    const allowed = args.codexAutoReview
      ? options.effective !== null
      : allowsCodexMode(options, args.permissionMode);
    if (!allowed) {
      throw new Error(options.reason ?? "This host has no confirmed workspace permission mode.");
    }
  }
  return invoke<T>("send_msg", {
    ...args,
    codexAutoReview: options?.legacyHost ? null : args.codexAutoReview,
  });
}
