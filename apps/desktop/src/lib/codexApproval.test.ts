import { beforeEach, expect, it, vi } from "vitest";
import {
  allowsCodexMode,
  codexApprovalOptions,
  dispatchTaskPrompt,
  setCodexApproval,
  type ApprovalOptions,
} from "./codexApproval";
import { invoke } from "@/lib/transport";

vi.mock("@/lib/transport", () => ({ invoke: vi.fn() }));

const rpc = vi.mocked(invoke);
const newTask = {
  sessionId: "task",
  harness: "codex",
  permissionMode: "auto",
  isNewSession: true,
  codexAutoReview: true,
} as const;

beforeEach(() => rpc.mockReset());

it("sends the legacy Auto mode when a paired host lacks the capability RPC", async () => {
  rpc.mockRejectedValueOnce("unknown command codex_approval_options");
  const options = await codexApprovalOptions("wain://paired/work");
  expect(options).toMatchObject({ effective: "auto", reviewing: false, legacyHost: true });
  expect(allowsCodexMode(options, "auto")).toBe(true);
  await dispatchTaskPrompt(newTask, options);
  expect(rpc).toHaveBeenLastCalledWith("send_msg", { ...newTask, codexAutoReview: null });
});

it("accepts an existing Auto choice only when the setter itself is missing", async () => {
  rpc.mockRejectedValueOnce(new Error("unknown command set_codex_approval"));
  await expect(setCodexApproval("task", false)).resolves.toBeUndefined();
  rpc.mockRejectedValueOnce("unknown command set_codex_approval");
  await expect(setCodexApproval("task", true)).rejects.toBe("unknown command set_codex_approval");
  rpc.mockRejectedValueOnce("Host policy disallows Auto.");
  await expect(setCodexApproval("task", false)).rejects.toBe("Host policy disallows Auto.");
});

it("disables both workspace choices when a current host confirms no mode", async () => {
  const denial: ApprovalOptions = {
    effective: null,
    reviewing: false,
    reason: "Host policy disallows Codex's workspace sandbox.",
    autoAllowed: true,
    manualAllowed: true,
  };
  rpc.mockResolvedValueOnce(denial);
  const options = await codexApprovalOptions("/work");
  expect(allowsCodexMode(options, "auto")).toBe(false);
  expect(allowsCodexMode(options, "manual")).toBe(false);
  expect(() => dispatchTaskPrompt(newTask, options)).toThrow(denial.reason!);
  expect(() => dispatchTaskPrompt({ ...newTask, codexAutoReview: false }, options)).toThrow(denial.reason!);
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("leaves a permitted fallback to the host without enabling a denied Auto choice", async () => {
  const options: ApprovalOptions = {
    effective: "manual",
    reviewing: false,
    reason: "Host policy disallows Auto.",
    autoAllowed: false,
    manualAllowed: true,
  };
  expect(allowsCodexMode(options, "auto")).toBe(false);
  expect(allowsCodexMode(options, "manual")).toBe(true);
  expect(() => dispatchTaskPrompt({ ...newTask, codexAutoReview: false }, options)).toThrow("Host policy disallows Auto.");
  await dispatchTaskPrompt(newTask, options);
  expect(rpc).toHaveBeenCalledExactlyOnceWith("send_msg", newTask);
});

it("does not infer a legacy host from a different failure mentioning an unknown command", async () => {
  rpc.mockRejectedValueOnce("Codex probe failed: unknown command codex_approval_options");
  const options = await codexApprovalOptions("/work");
  expect(options.legacyHost).toBeUndefined();
  expect(() => dispatchTaskPrompt(newTask, options)).toThrow("Codex probe failed");
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("dispatches the new task and its follow-up in order while a probe is pending", async () => {
  let resolveProbe!: (options: ApprovalOptions) => void;
  const probe = new Promise<ApprovalOptions>((resolve) => { resolveProbe = resolve; });
  rpc.mockReturnValueOnce(probe);
  const checking = codexApprovalOptions("/work");

  const first = dispatchTaskPrompt(newTask, null);
  const followUp = { ...newTask, isNewSession: false, codexAutoReview: null };
  const second = dispatchTaskPrompt(followUp, null);
  expect(rpc.mock.calls).toEqual([
    ["codex_approval_options", { cwd: "/work" }],
    ["send_msg", newTask],
    ["send_msg", followUp],
  ]);

  resolveProbe({ effective: "auto", reviewing: true, reason: null, autoAllowed: true, manualAllowed: true });
  await Promise.all([checking, first, second]);
});
