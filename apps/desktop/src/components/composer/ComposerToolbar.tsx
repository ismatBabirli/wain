import type { ComponentProps } from "react";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";

import AttachProjectDialog from "@/components/composer/AttachProjectDialog";
import BranchSelector from "@/components/composer/BranchSelector";
import WorktreeBranchSelector from "@/components/composer/WorktreeBranchSelector";
import BranchSwitchDialog from "@/components/composer/BranchSwitchDialog";
import ContextMeter from "@/components/composer/ContextMeter";
import TurnStats, { type TurnStatsView } from "@/components/composer/TurnStats";
import MachineSelector from "@/components/composer/MachineSelector";
import ModelSelector from "@/components/composer/ModelSelector";
import PermissionSelector, {
  offersPermissionModes,
} from "@/components/composer/PermissionSelector";
import ProjectSelector from "@/components/composer/ProjectSelector";
import TaskStatus from "@/components/composer/TaskStatus";
import type { TaskCounts } from "@/components/TasksPanel";
import WorktreeToggle from "@/components/composer/WorktreeToggle";
import { Button } from "@/components/ui/button";
import { invoke, LOCAL, serverOfPath, type ServerId } from "@/lib/transport";
import { isStandIn, taskMachines } from "@/lib/projectGroups";
import { serverName, startServers, useServers } from "@/lib/servers";
import ShortcutKeys from "@/components/ShortcutKeys";
import { githubSlug, leftBehind, useCloudPick } from "@/lib/cloud";
import { accountOf, loadCloudAccounts, SIGN_IN_NAME, useCloudAccounts } from "@/lib/cloudAccounts";
import { lockedMidTurn } from "@/lib/liveControls";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  ApprovalPolicy,
  BranchList,
  Effort,
  Harness,
  Model,
  ModelId,
  Project,
  WorkStatus,
} from "@/types/events";

type ComposerToolbarProps = {
  /// The server sends go to — the session's, else the picked project's.
  server: ServerId;
  /// Creation-time only, like project and branch: it decides which child runs.
  harness: Harness;
  onHarnessChange: (harness: Harness) => void;

  models: Model[];
  modelId: ModelId;
  effort: Effort | null;
  /// Whether the session runs at its agent's faster tier. Sits beside the model
  /// rather than in a control of its own: it is per *model* on both agents that
  /// have one, so the picker that names the model is where it belongs.
  fast: boolean;
  onFastChange: (fast: boolean) => void;
  /// What the harness said about fast mode last turn, if it said anything.
  fastNote: string | null;
  onModelChange: (modelId: ModelId, effort: Effort | null) => void;
  onRefreshModels: () => void;
  onReloadModels: () => void;
  onSeedProvider: (provider: string) => void;
  loadingModels: boolean;

  permissionMode: ApprovalPolicy;
  codexReview?: ComponentProps<typeof PermissionSelector>["review"];
  onPermissionModeChange: (mode: ApprovalPolicy) => void;

  projects: Project[];
  projectPath: string | null;
  projectPickerOpen?: boolean;
  onProjectPickerOpenChange?: (open: boolean) => void;
  onSelectProject: (path: string) => void;
  onAttachProject: (server: ServerId, list: Project[]) => void;

  branches: BranchList | null;
  branch: string | null;
  onSelectBranch: (branch: string) => void;

  /// Set while a switch waits on the uncommitted-changes prompt.
  pendingBranch: string | null;
  onConfirmBranchSwitch: (stash: boolean) => void;
  onCancelBranchSwitch: () => void;

  useWorktree: boolean;
  onToggleWorktree: () => void;
  /// The branch a worktree starts on; null is the default branch.
  worktreeBranch: string | null;
  onSelectWorktreeBranch: (branch: string | null) => void;
  onOpenWorktreeBranches: () => void;

  /// Opens the file picker. The attachments themselves are held in a
  /// module-level store keyed by session, not passed through here — this row is
  /// handed to `ChatInput` as an opaque node, so the two cannot share props.
  onAttach: () => void;

  /// How full the model's context is, or `null` before any turn has reported
  /// it. Sits at the far end of the row rather than among the pickers: it
  /// reports rather than sets, and nothing here changes it.
  contextUsage: { used: number; max: number } | null;
  /// Speed/cache caption (#424), drawn left of the context meter.
  turnStats?: TurnStatsView | null;
  /// A bot chat's tasks, drawn where the context ring sits elsewhere.
  tasks?: { counts: TaskCounts; onOpen: () => void };

  /// Where the session runs is fixed at creation, so the last three controls
  /// only exist before one starts.
  isNewSession: boolean;
  /// A bot's chat, which can move to another agent mid-conversation: the next
  /// send starts a new session there with the conversation handed over.
  agentSwitch?: boolean;
  /// A bot's first chat, or a bot on Cloud still starting, which draws no
  /// project pickers: it runs in its own folder rather than in a repo, and
  /// the header already names the bot.
  bot?: boolean;

  /// Whether this session's turn is in flight. Only the fx provider switch
  /// reads it — it is the one control here that moves the child on the click
  /// rather than at the next send.
  busy: boolean;
};

/// The composer's control row. Model and permission change a running session in
/// place; project, branch, and worktree decide where it starts and disappear
/// once it has — a control that can never be used is noise, and the session
/// header already shows the project and branch. Its own spacing from the card is
/// the caller's, since only the caller knows which side of it the row sits on.
export default function ComposerToolbar({
  server,
  harness,
  onHarnessChange,
  models,
  modelId,
  effort,
  fast,
  fastNote,
  onFastChange,
  onModelChange,
  onRefreshModels,
  onReloadModels,
  onSeedProvider,
  loadingModels,
  permissionMode,
  codexReview,
  onPermissionModeChange,
  projects,
  projectPath,
  projectPickerOpen,
  onProjectPickerOpenChange,
  onSelectProject,
  onAttachProject,
  branches,
  branch,
  onSelectBranch,
  pendingBranch,
  onConfirmBranchSwitch,
  onCancelBranchSwitch,
  useWorktree,
  worktreeBranch,
  onSelectWorktreeBranch,
  onOpenWorktreeBranches,
  onToggleWorktree,
  onAttach,
  contextUsage,
  turnStats,
  tasks,
  isNewSession,
  agentSwitch = false,
  bot,
  busy,
}: ComposerToolbarProps) {
  // Placement picks the checkout, so a branch checked out here would be one
  // the task never runs on.
  const project = projects.find((p) => p.path === projectPath);
  const cloud = !!useCloudPick(isNewSession && !bot ? project?.remote : null);
  const behind = useLeftBehind(cloud ? projectPath : null);
  const signInHint = useSignInHint(cloud, harness);
  // Every machine the task could go to, a stand-in on each without the repo.
  // Picking a stand-in puts the repo there through the attach dialog, so the
  // composer only ever holds a checkout that exists.
  const servers = useServers();
  const machines = projectPath ? taskMachines(projects, projectPath, startServers(servers)) : projects;
  const [attachOn, setAttachOn] = useState<ServerId | null>(null);
  const pickMachine = (path: string) => (isStandIn(path) ? setAttachOn(serverOfPath(path)) : onSelectProject(path));
  const row = (
    <div className="flex min-w-0 items-center gap-0.5 px-1">
      {/* No radius override: `icon-sm` already carries the app's rounded-square,
          and a circle here would be the one round control in a row of them. */}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onAttach}
            aria-label="Attach files"
            className="text-muted-foreground"
          >
            <Plus />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">
          Attach files
          <ShortcutKeys ids={["attach"]} />
        </TooltipContent>
      </Tooltip>

      {isNewSession && !bot && <MachineSelector projects={machines} value={projectPath} onSelect={pickMachine} />}
      <AttachProjectDialog
        open={attachOn !== null}
        onClose={() => setAttachOn(null)}
        initialServer={attachOn ?? LOCAL}
        initialRepo={githubSlug(project?.remote)}
        projects={projects}
        onAttached={onAttachProject}
      />

      <ModelSelector
        server={server}
        harness={harness}
        onHarnessChange={onHarnessChange}
        models={models}
        modelId={modelId}
        effort={effort}
        fast={fast}
        fastNote={fastNote}
        onFastChange={onFastChange}
        isNewSession={isNewSession}
        busy={busy}
        onChange={onModelChange}
        onRefreshModels={onRefreshModels}
        onReloadModels={onReloadModels}
        onSeedProvider={onSeedProvider}
        loadingModels={loadingModels}
      />

      {isNewSession && !bot && (
        <>
          <ProjectSelector
            open={projectPickerOpen}
            onOpenChange={onProjectPickerOpenChange}
            projects={projects}
            value={projectPath}
            onSelect={onSelectProject}
            onAttached={onAttachProject}
          />

          {/* Both describe a repo, so neither means anything until one is
              picked — and a worktree has nothing to fork from. */}
          {projectPath && (
            <>
              {/* A cloud task always runs in a worktree, so there is nothing to toggle. */}
              {!cloud && <WorktreeToggle on={useWorktree} onToggle={onToggleWorktree} />}

              {/* A cloud machine clones the repo fresh, so a branch only this
                  checkout holds means nothing there: it states the real base. */}
              {cloud ? (
                branches?.defaultBase && (
                  <span className="truncate px-1.5 text-ui text-muted-foreground">
                    {branches.defaultBase.slice(branches.defaultBase.indexOf("/") + 1)}
                  </span>
                )
              ) : useWorktree ? (
                <WorktreeBranchSelector
                  branches={branches}
                  value={worktreeBranch}
                  onSelect={onSelectWorktreeBranch}
                  onOpen={onOpenWorktreeBranches}
                />
              ) : (
                // Relative, so the switch popover anchors to the picker rather
                // than to the window.
                <div className="relative flex min-w-0 items-center">
                  <BranchSelector
                    branches={branches}
                    value={branch}
                    onSelect={onSelectBranch}
                    disabled={pendingBranch !== null}
                  />
                  <BranchSwitchDialog
                    target={pendingBranch}
                    dirty={branches?.dirty ?? 0}
                    onConfirm={onConfirmBranchSwitch}
                    onCancel={onCancelBranchSwitch}
                  />
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* Last of the pickers: it is the one control here most sessions set once
          and never touch, so it sits furthest from where the eye lands. A bot
          chat picks its stance here too, as a thread does. */}
      {offersPermissionModes(harness) && (
        <PermissionSelector
          harness={harness}
          value={permissionMode}
          review={codexReview}
          onChange={onPermissionModeChange}
          locked={lockedMidTurn(harness, "stance", busy)}
        />
      )}

      {/* `ml-auto` rather than a spacer, so a long branch name still gets the
          whole middle of the row and this stays pinned to the right edge. */}
      {(turnStats || (contextUsage && !(bot || agentSwitch))) && (
        <div className="ml-auto flex items-center gap-2">
          {turnStats && <TurnStats view={turnStats} />}
          {contextUsage && !(bot || agentSwitch) && (
            <ContextMeter used={contextUsage.used} max={contextUsage.max} />
          )}
        </div>
      )}
      {tasks && (
        <div className="ml-auto">
          <TaskStatus counts={tasks.counts} onOpen={tasks.onOpen} />
        </div>
      )}
    </div>
  );
  if (!behind && !signInHint) return row;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {row}
      {behind && (
        <p className="flex min-w-0 items-start gap-1.5 px-2.5 text-xs text-muted-foreground">
          <svg viewBox="0 0 24 24" className="mt-px size-[13px] shrink-0" aria-hidden>
            <path fillRule="evenodd" d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 4.8h2v2h-2Zm0 3.7h2v6.5h-2Z" fill="currentColor" />
          </svg>
          <span className="min-w-0">{behind}</span>
        </p>
      )}
      {signInHint && <SignInHint text={signInHint} />}
    </div>
  );
}

/// The hint's line under the toolbar.
export function SignInHint({ text }: { text: string }) {
  return (
    <p className="flex min-w-0 items-start gap-1.5 px-2.5 text-xs text-muted-foreground">
      <svg viewBox="0 0 24 24" className="mt-px size-[13px] shrink-0" aria-hidden>
        <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="min-w-0">{text}</span>
    </p>
  );
}

/// Where a Cloud task's agent will sign in (#257), while Cloud is picked and
/// the reader's account for it holds no key in use: on the machine, by them.
export function useSignInHint(cloud: boolean, harness: Harness): string | null {
  const accounts = useCloudAccounts();
  useEffect(() => {
    if (cloud && SIGN_IN_NAME[harness]) loadCloudAccounts().catch(() => {});
  }, [cloud, harness]);
  const account = cloud ? accountOf(accounts, harness) : null;
  return account?.way === "machine" ? `You'll sign in to ${account.agentName} on this machine.` : null;
}

/// What a Cloud task leaves behind in the checkout it was picked from, read
/// while Cloud is picked: the line says so, and sending still starts the task.
function useLeftBehind(path: string | null): string | null {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    setLine(null);
    if (!path) return;
    let live = true;
    const server = serverOfPath(path);
    invoke<WorkStatus>("work_status", { cwd: path }, server)
      .then((work) => live && setLine(leftBehind(work, serverName(server))))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [path]);
  return line;
}
