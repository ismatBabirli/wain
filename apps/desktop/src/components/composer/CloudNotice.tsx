import { X } from "lucide-react";
import { useEffect, useState } from "react";

import Orb from "@/components/Orb";
import { Button } from "@/components/ui/button";
import { trackFeature } from "@/lib/analytics";
import type { PlaceStep } from "@/lib/cloud";
import { baseNotice, baseNoticeSkipped, requestCloudProject, skipBaseNotice, type RepoProjects } from "@/lib/cloudProjects";
import { invoke, LOCAL } from "@/lib/transport";

const SAID: Record<PlaceStep, [string, string]> = {
  starting: ["Starting a cloud machine", "This can take a minute. The task goes when it's up."],
  cloning: ["Cloning onto its cloud machine", "The task goes once the clone lands."],
};

/// A new task getting its own cloud machine. Sits where `BoatNotice` does, in
/// the same shape.
export function CloudNotice({ step }: { step: PlaceStep }) {
  const [title, detail] = SAID[step];
  return (
    <div className="mb-2 flex min-h-7 items-center gap-2 px-1">
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <Orb state="searching" variant="lighthouse" speed={3} label={title} />
      </span>
      <p className="min-w-0 flex-1 truncate text-ui text-foreground">
        {title}
        <span className="text-muted-foreground">
          {" · "}
          {detail}
        </span>
      </p>
    </div>
  );
}

/// A cloud step that failed — no machine started, a clone or a resume that
/// didn't land — said in full, with Retry sending the composer's text again.
export function CloudFailedNotice({
  message,
  onRetry,
  onDismiss,
}: {
  message: string;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="mb-2 flex min-h-7 items-start gap-2 px-1">
      <p className="min-w-0 flex-1 py-1 text-ui break-words text-destructive">{message}</p>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        Retry
      </Button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        className="mt-1.5 shrink-0 rounded p-0.5 text-destructive opacity-70 transition-opacity hover:opacity-100"
      >
        <X className="size-3.5" strokeWidth={2} />
      </button>
    </div>
  );
}

/// Set up: the repo's project in that org, added first where it has none, is
/// what Settings → Cloud opens on. A failed add still opens the Cloud page,
/// whose Projects card says why when the reader tries there.
async function setUp(org: string, project: string | null, repo: string) {
  const id =
    project ??
    (await invoke<{ project: { id: string } }>("cloud_project_add", { org, repo }, LOCAL)
      .then((r) => r.project.id)
      .catch(() => null));
  if (id) requestCloudProject(org, id);
}

/// A Cloud task for a repo with no base (#259): it would start on a bare
/// machine and install as it goes. Asked of wainhq.com once per repo while
/// Cloud is picked; says nothing where any org that could run the repo has a
/// base, where Cloud can't run it at all, or once told not to ask.
export function CloudBaseNotice({ repo, onStart, onOpenSettings }: { repo: string; onStart: () => void; onOpenSettings: () => void }) {
  const [due, setDue] = useState<{ repo: string; org: string; project: string | null } | null>(null);
  const [skipped, setSkipped] = useState(() => baseNoticeSkipped(repo));

  useEffect(() => {
    setSkipped(baseNoticeSkipped(repo));
    if (baseNoticeSkipped(repo)) return;
    let live = true;
    invoke<RepoProjects>("cloud_repo_projects", { repo }, LOCAL)
      .then((answer) => {
        const notice = baseNotice(answer);
        if (live) setDue(notice && { repo, ...notice });
      })
      // Saying nothing is right when the site can't be asked: the task still runs.
      .catch(() => live && setDue(null));
    return () => {
      live = false;
    };
  }, [repo]);

  if (skipped || due?.repo !== repo) return null;
  return (
    <div className="mb-2 flex items-start gap-2 px-1">
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <svg viewBox="0 0 24 24" className="size-[15px]" aria-hidden>
          <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9ZM4 7.5l8 4.5 8-4.5M12 12v9" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
        </svg>
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="pt-0.5 text-ui leading-4 text-foreground">
          <span className="font-medium">{repo} has no base yet.</span>
          <span className="text-muted-foreground"> Cloud tasks start from a bare machine and install as they go.</span>
        </p>
        <div className="flex flex-wrap items-center gap-1.5 [&>button]:h-[26px] [&>button]:px-2.5 [&>button]:text-ui">
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              trackFeature("cloud_base_notice_start");
              onStart();
            }}
          >
            Start anyway
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              trackFeature("cloud_base_notice_setup");
              setUp(due.org, due.project, repo).finally(onOpenSettings);
            }}
          >
            Set up
          </Button>
          <Button
            variant="ghost"
            size="xs"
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
      </div>
    </div>
  );
}
