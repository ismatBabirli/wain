import { LockKeyhole } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import Spinner from "@/components/ui/spinner";
import { BoatIcon } from "@/components/WainIcons";
import { useAttachments } from "@/hooks/useAttachments";
import { useDraft } from "@/hooks/useDraft";
import { trackFeature } from "@/lib/analytics";
import { setCloudPick, type CloudPick } from "@/lib/cloud";
import { BASE_BENEFIT, baseNotice, baseNoticeSkipped, requestCloudProject, skipBaseNotice, type RepoProjects } from "@/lib/cloudProjects";
import { focusComposer } from "@/lib/composerFocus";
import { invoke, LOCAL } from "@/lib/transport";
import { cn } from "@/lib/utils";

/// A Cloud task's standing line (#256): over the composer while the org pays
/// nothing and its saved task counts down to deletion (`warn`), or in place of
/// the composer once Wain deleted it (`gone`), since nothing sent there could run.
export function CloudBanner({ tone, text }: { tone: "warn" | "gone"; text: string }) {
  return (
    <div
      className={cn(
        "flex items-center gap-2.5 rounded-lg px-4 text-ui text-foreground",
        tone === "warn"
          ? "mb-2 min-h-9 bg-[color-mix(in_oklab,var(--color-accent-command)_16%,transparent)] py-2"
          : "min-h-11 rounded-xl bg-accent py-3",
      )}
    >
      <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-hidden>
        {tone === "warn" ? (
          <path
            fillRule="evenodd"
            d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 5h2v6.2h-2Zm0 8h2v2h-2Z"
            fill="var(--color-accent-command)"
          />
        ) : (
          <path
            fillRule="evenodd"
            d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 4.5h2v2h-2Zm0 3.8h2v6.7h-2Z"
            fill="var(--muted-foreground)"
          />
        )}
      </svg>
      <p className="min-w-0">{text}</p>
    </div>
  );
}

/// The box glyph a base notice opens with, the board's.
const BaseGlyph = () => (
  <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
    <svg viewBox="0 0 24 24" className="size-[15px]" aria-hidden>
      <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9ZM4 7.5l8 4.5 8-4.5M12 12v9" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
    </svg>
  </span>
);

const BUTTONS = "flex flex-wrap items-center gap-1.5 [&>button]:h-[26px] [&>button]:px-2.5 [&>button]:text-ui";

/// A task on the reader's own Boat for a repo whose org has a base (#260):
/// bases run on Wain Cloud only, so this one starts bare. Says nothing where
/// the org has no base to miss, or where the site can't be asked.
export function BoatBaseNotice({ pick, onStart }: { pick: CloudPick; onStart: () => void }) {
  const [based, setBased] = useState<string | null>(null);
  const key = `${pick.repo} ${pick.org.id}`;
  useEffect(() => {
    let live = true;
    invoke<RepoProjects>("cloud_repo_projects", { repo: pick.repo }, LOCAL)
      .then((answer) => live && setBased(answer.orgs.some((o) => o.id === pick.org.id && o.project?.hasBase) ? key : null))
      .catch(() => live && setBased(null));
    return () => {
      live = false;
    };
  }, [pick.repo, pick.org.id, key]);

  if (based !== key) return null;
  // Cloud may not take the Boat's size on this org's plan: the largest it does.
  const size = pick.org.blocked[pick.size] ? pick.org.largest : pick.size;
  return (
    <div className="mb-2 flex items-start gap-2 px-1">
      <BaseGlyph />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="pt-0.5 text-ui leading-4 text-foreground">
          <span className="font-medium">Bases run on Wain Cloud only for now.</span>
          <span className="text-muted-foreground"> On your Boat, this task starts from a bare machine and installs as it goes.</span>
        </p>
        <div className={BUTTONS}>
          <Button variant="outline" size="xs" onClick={onStart}>
            Start anyway
          </Button>
          {!pick.org.refused && (
            <Button variant="outline" size="xs" onClick={() => setCloudPick({ repo: pick.repo, org: pick.org, size })}>
              Use Wain Cloud
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/// A task whose machine is on a Boat Wain can't use now (#260): removed with
/// its machines kept, or its key or sign-in refused. The machine is still
/// there, so connecting again picks the task up.
export function BoatUnreachable({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="mb-2 flex items-start gap-2 px-1">
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <BoatIcon className="size-[13px]" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="pt-0.5 text-ui leading-4 text-foreground">
          <span className="font-medium">Can't reach your Boat.</span>
          <span className="text-muted-foreground"> This task's machine is still on Boat. Connect again to pick up where it left off.</span>
        </p>
        <div className={BUTTONS}>
          <Button variant="outline" size="xs" onClick={onConnect}>
            Connect again
          </Button>
        </div>
      </div>
    </div>
  );
}

const PUSH_TITLE = "Push access required";
const PUSH_MESSAGE = "You need push access to build a base or start a Cloud task for this project.";
const BASE_OPTIONAL = "A base is optional. Without one, the task installs dependencies as it runs.";
export const SETUP_HINT = "Opens Cloud project setup.";

/// Tracks the repo's current decision across the notice and the regular composer send.
export function useCloudBaseDecision(repo: string | undefined, key: string | null, refreshPaused: boolean) {
  const active = useRef<{ key: string | null; request?: Promise<RepoProjects | null>; answer?: RepoProjects } | null>(null);
  const [result, setResult] = useState<{ key: string; answer: RepoProjects } | null>(null);
  useLayoutEffect(() => {
    active.current = { key };
    setResult(null);
    return () => { active.current = null; };
  }, [key]);

  const refresh = useCallback(async () => {
    const scope = active.current;
    if (scope?.key !== key) return "stale" as const;
    if (!scope || !repo || !key) return null;
    const request = scope.request ??= invoke<RepoProjects>("cloud_repo_projects", { repo, checkPush: true }, LOCAL)
      .catch(() => null);
    const answer = await request;
    if (active.current !== scope) return "stale" as const;
    if (scope.request === request) {
      scope.request = undefined;
      if (answer) {
        scope.answer = { ...answer, canPush: answer.canPush ?? scope.answer?.canPush };
        setResult({ key, answer: scope.answer });
      }
    }
    return scope.answer ?? null;
  }, [repo, key]);

  useEffect(() => {
    if (!key || refreshPaused) return;
    const read = () => { void refresh(); };
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [key, refresh, refreshPaused]);

  return { answer: result?.key === key ? result.answer : null, refresh };
}

/// The compact decision above the composer, including a refusal from GitHub.
export function CloudBaseNotice({
  repo, org, composerKey, trayKey, answer, refresh, onStart, onOpenSettings, onChooseProject,
}: {
  repo: string;
  org: string;
  composerKey: string | null;
  trayKey: string | null;
  answer: RepoProjects | null;
  refresh: () => Promise<RepoProjects | "stale" | null>;
  onStart: () => "empty" | void;
  onOpenSettings: () => void;
  onChooseProject: () => void;
}) {
  const [skipped, setSkipped] = useState(() => baseNoticeSkipped(repo));
  const [feedback, setFeedback] = useState<"reading" | "empty" | { error: string } | null>(null);
  const reading = useRef(false);
  const alive = useRef(false);
  const headingId = useId();
  const hintId = useId();
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const due = answer && !skipped ? baseNotice(answer, org) : null;
  const denied = answer?.canPush === false;

  const openProject = (id: string) => {
    requestCloudProject(org, id);
    onOpenSettings();
  };

  const setUp = async () => {
    if (!due || reading.current) return;
    reading.current = true;
    trackFeature("cloud_base_notice_setup");
    setFeedback("reading");
    try {
      const latest = await refresh();
      if (!alive.current || latest === "stale" || latest?.canPush === false) return;
      const target = latest ? baseNotice(latest, org) : due;
      if (!target) return;
      const id = target.project ?? (await invoke<{ project: { id: string } }>(
        "cloud_project_add", { org, repo }, LOCAL,
      )).project.id;
      if (alive.current) openProject(id);
    } catch (error) {
      const latest = await refresh();
      if (alive.current && latest !== "stale" && latest?.canPush !== false) {
        setFeedback({ error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      reading.current = false;
      if (alive.current) setFeedback((value) => value === "reading" ? null : value);
    }
  };

  return (
    <>
      <div className="sr-only" role="status">
        {denied ? `${PUSH_TITLE}. ${PUSH_MESSAGE}` : ""}
      </div>
      {(denied || due) && (
        <section aria-labelledby={headingId} className="mb-2 flex items-start gap-2 rounded-xl border border-hairline bg-(--surface-raised) px-2.5 py-2.5">
          {denied ? <LockKeyhole aria-hidden className="mt-0.5 size-5 shrink-0 p-0.5 text-muted-foreground" /> : <BaseGlyph />}
          <div className="flex min-w-0 flex-1 flex-col gap-1 text-ui leading-4 [overflow-wrap:anywhere]">
            <h2 id={headingId} className="font-semibold">{denied ? PUSH_TITLE : `${repo} has no base yet.`}</h2>
            {denied ? (
              <>
                <p className="text-muted-foreground">{PUSH_MESSAGE}</p>
                <Button type="button" size="sm" className="mt-2 min-h-11 w-fit whitespace-normal" onClick={onChooseProject}>
                  Choose another project
                </Button>
              </>
            ) : (
              <>
                <p>{BASE_BENEFIT}</p>
                <p className="text-muted-foreground">{BASE_OPTIONAL}</p>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 [&>button]:h-auto [&>button]:min-h-7 [&>button]:whitespace-normal">
                  <Button type="button" size="xs" disabled={feedback === "reading"} onClick={() => {
                    trackFeature("cloud_base_notice_start");
                    if (onStart() === "empty") {
                      setFeedback("empty");
                      focusComposer();
                    }
                  }}>
                    Start without a base
                  </Button>
                  <Button type="button" variant="outline" size="xs" aria-describedby={hintId} disabled={feedback === "reading"} onClick={setUp}>
                    Build base
                  </Button>
                  <span id={hintId} hidden>{SETUP_HINT}</span>
                  <Button type="button" variant="ghost" size="xs" disabled={feedback === "reading"} className="text-muted-foreground" onClick={() => {
                    trackFeature("cloud_base_notice_skip");
                    skipBaseNotice(repo);
                    setSkipped(true);
                  }}>
                    Don't ask for this project
                  </Button>
                </div>
                {feedback === "reading" && (
                  <p role="status" className="flex items-center gap-1.5 text-muted-foreground">
                    <Spinner className="size-3.5 shrink-0" />
                    Reading the repo…
                  </p>
                )}
                {feedback === "empty" && <CloudStartHint composerKey={composerKey} trayKey={trayKey} />}
                {typeof feedback === "object" && feedback && (
                  <p role="alert" className="text-destructive">Couldn't set up the project. {feedback.error}</p>
                )}
              </>
            )}
          </div>
        </section>
      )}
    </>
  );
}

/// Subscribe only while the hint is requested, keeping keystrokes out of App.
function CloudStartHint({ composerKey, trayKey }: { composerKey: string | null; trayKey: string | null }) {
  const [draft] = useDraft(composerKey);
  const attachments = useAttachments(trayKey);
  if (draft.trim() || attachments.length) return null;

  return (
    <p role="status" className="text-ui leading-4 text-muted-foreground">
      Enter a prompt or attach a file to start.
    </p>
  );
}
