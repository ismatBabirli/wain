import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import Spinner from "@/components/ui/spinner";
import { BoatIcon } from "@/components/WainIcons";
import { useAttachments } from "@/hooks/useAttachments";
import { useDraft } from "@/hooks/useDraft";
import { trackFeature } from "@/lib/analytics";
import { setCloudPick, type CloudPick } from "@/lib/cloud";
import { baseNotice, baseNoticeSkipped, requestCloudProject, skipBaseNotice, type RepoProjects } from "@/lib/cloudProjects";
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

/// A Cloud task for a repo with no base (#259): it would start on a bare
/// machine and install as it goes. Asked of wainhq.com once per repo while
/// Cloud is picked; says nothing where any org that could run the repo has a
/// base, where Cloud can't run it at all, or once told not to ask.
export function CloudBaseNotice({
  repo,
  org,
  composerKey,
  trayKey,
  onStart,
  onOpenSettings,
}: {
  repo: string;
  /// The org the Cloud pick bills, which alone is asked about.
  org: string;
  composerKey: string | null;
  trayKey: string | null;
  onStart: () => "empty" | void;
  onOpenSettings: () => void;
}) {
  const [due, setDue] = useState<{ repo: string; org: string; project: string | null } | null>(null);
  const [skipped, setSkipped] = useState(() => baseNoticeSkipped(repo));
  const [feedback, setFeedback] = useState<"reading" | "empty" | { error: string } | null>(null);
  const setup = useRef<Promise<{ project: { id: string } }> | null>(null);

  // A reply from the previous composer must never open Settings here.
  useLayoutEffect(() => () => {
    setup.current = null;
  }, [repo, org]);

  useEffect(() => {
    setFeedback(null);
    setSkipped(baseNoticeSkipped(repo));
    if (baseNoticeSkipped(repo)) return;
    let live = true;
    invoke<RepoProjects>("cloud_repo_projects", { repo }, LOCAL)
      .then((answer) => {
        const notice = baseNotice(answer, org);
        if (live) setDue(notice && { repo, ...notice });
      })
      // Saying nothing is right when the site can't be asked: the task still runs.
      .catch(() => live && setDue(null));
    return () => {
      live = false;
    };
  }, [repo, org]);

  if (skipped || due?.repo !== repo || due.org !== org) return null;
  const reading = feedback === "reading";
  const openProject = (id: string) => {
    requestCloudProject(org, id);
    onOpenSettings();
  };

  const setUp = async () => {
    if (setup.current) return;
    trackFeature("cloud_base_notice_setup");
    if (due.project) {
      setFeedback(null);
      openProject(due.project);
      return;
    }

    setFeedback("reading");
    const request = invoke<{ project: { id: string } }>("cloud_project_add", { org, repo }, LOCAL);
    setup.current = request;
    try {
      const { project } = await request;
      if (setup.current !== request) return;
      setFeedback(null);
      openProject(project.id);
    } catch (error) {
      if (setup.current === request) {
        setFeedback({ error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (setup.current === request) setup.current = null;
    }
  };

  return (
    <div className="mb-2 flex items-start gap-2 px-1">
      <BaseGlyph />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="pt-0.5 text-ui leading-4 text-foreground">
          <span className="font-medium">{repo} has no base yet.</span>
          <span className="text-muted-foreground"> Cloud tasks start from a bare machine and install as they go.</span>
        </p>
        <div className={BUTTONS}>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={reading}
            onClick={() => {
              trackFeature("cloud_base_notice_start");
              if (onStart() === "empty") {
                setFeedback("empty");
                focusComposer();
              }
            }}
          >
            Start anyway
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={reading}
            onClick={setUp}
          >
            Set up
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={reading}
            className="text-muted-foreground"
            onClick={() => {
              trackFeature("cloud_base_notice_skip");
              skipBaseNotice(repo);
              setSkipped(true);
            }}
          >
            Don't ask for this project
          </Button>
        </div>
        {reading && (
          <p role="status" className="flex items-center gap-1.5 text-ui leading-4 text-muted-foreground">
            <Spinner className="size-3.5 shrink-0" />
            Reading the repo…
          </p>
        )}
        {feedback === "empty" && <CloudStartHint composerKey={composerKey} trayKey={trayKey} />}
        {typeof feedback === "object" && feedback && (
          <p role="alert" className="break-words text-ui leading-4 text-destructive">
            Couldn't set up the project. {feedback.error}
          </p>
        )}
      </div>
    </div>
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
