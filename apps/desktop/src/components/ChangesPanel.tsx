import { memo } from "react";
import { GitCompare } from "lucide-react";

import FileIcon from "@/components/FileIcon";
import Counts from "@/components/changes/Counts";
import { Button } from "@/components/ui/button";
import type { useChanges } from "@/hooks/useChanges";
import { splitPath } from "@/lib/changes";
import { cn } from "@/lib/utils";
import type { ChangedFile } from "@/types/events";

type ChangesPanelProps = ReturnType<typeof useChanges> & {
  /// The tree id to diff against, or null when the session recorded none.
  baseline: string | null;
  /// Opens the main column's Diff view — the empty state's way out, since the
  /// question a reader asks of an empty turn is what the repository holds.
  onOpenRepo: () => void;
  /// The file the session's Changes tab shows, drawn selected.
  selected: string | null;
  /// Shows a file in the Changes tab (#248). The panel draws no diff itself:
  /// it is too narrow to read one in.
  onOpenFile: (path: string) => void;
};

/// What the newest turn that wrote anything changed, file by file. A row opens
/// its diff in the Changes tab, at the chat's width.
export default function ChangesPanel({
  baseline,
  changes,
  error,
  onOpenRepo,
  selected,
  onOpenFile,
}: ChangesPanelProps) {
  // A directory that isn't a repo records no snapshot, so there is no "before"
  // to diff — said plainly rather than dressed up as an empty change list.
  if (!baseline) {
    return <Empty>No snapshot for this session. This panel needs a git repository.</Empty>;
  }
  if (error && !changes) return <Empty tone="error">{error}</Empty>;
  if (!changes) return <Empty>Reading the working tree…</Empty>;
  // The header names a list, so with no list it is a heading over an empty
  // state — which reads as this turn being *reported* on rather than as nothing
  // having happened. The empty state says which turn it means itself.
  if (changes.files.length === 0) return <NoChanges onOpenRepo={onOpenRepo} />;

  return (
    <>
      <div className="flex shrink-0 items-center gap-2 px-[18px] pt-1.5 pb-2 text-ui">
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {changes.files.length} file{changes.files.length > 1 ? "s" : ""} changed this turn
        </span>
        <Counts added={changes.added} removed={changes.removed} className="text-xs" />
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2.5 pb-2.5">
        {changes.files.map((file) => (
          <FileRow key={file.path} file={file} selected={file.path === selected} onOpen={onOpenFile} />
        ))}
      </div>
    </>
  );
}

/// What an empty turn looks like, and where to go instead.
///
/// One message for every way of arriving here — no turn sent yet, a turn still
/// running, a turn that only read files. They are the same fact to the reader,
/// and three sentences for one empty list would make the panel look like it was
/// reporting something.
///
/// It offers the Diff view because that is the question an empty turn raises:
/// the panel answers "what did this turn touch" and the reader's next thought
/// is what the repository holds. The browser pane's empty stage makes the same
/// bargain — a sentence alone leaves them hunting for the tab.
function NoChanges({ onOpenRepo }: { onOpenRepo: () => void }) {
  return (
    <div className="flex flex-1 items-center justify-center p-4 text-ui">
      <div className="flex w-full max-w-sm flex-col items-center gap-3 text-center">
        {/* The glyph rides the line it labels rather than sitting over it: on
            its own row it reads as an illustration, which is more than a pane
            this size has room to mean. */}
        <p className="flex items-center gap-2 text-sidebar-foreground">
          <GitCompare className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} />
          No files changed this turn.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="outline" size="sm" onClick={onOpenRepo}>
            Open Diff view
          </Button>
        </div>
      </div>
    </div>
  );
}

/// Centred in whatever space is left, matching the browser's empty stage.
function Empty({ children, tone }: { children: React.ReactNode; tone?: "error" }) {
  return (
    <p
      className={cn(
        "flex flex-1 items-center justify-center p-8 text-center text-ui",
        tone === "error" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {children}
    </p>
  );
}

/// Memoized because the panel re-renders on every session event, while a row's
/// own props only change when a fresh read finds different trees (`useChanges`
/// keeps the old object otherwise).
const FileRow = memo(function FileRow({
  file,
  selected,
  onOpen,
}: {
  file: ChangedFile;
  selected: boolean;
  onOpen: (path: string) => void;
}) {
  const { dir, name } = splitPath(file.path);

  return (
    <button
      type="button"
      onClick={() => onOpen(file.path)}
      title={file.path}
      aria-current={selected || undefined}
      className={cn(
        "flex h-[30px] w-full shrink-0 items-center gap-2 rounded-lg px-2 text-left text-ui transition-colors",
        selected ? "bg-sidebar-accent" : "hover:bg-sidebar-accent",
      )}
    >
      <FileIcon path={file.path} />
      {/* Name first, folder after it and truncating first: the name is what
          has to survive a narrow panel. */}
      <span className="min-w-0 shrink truncate text-foreground">{name}</span>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
        {dir.replace(/\/$/, "")}
        {file.oldPath && ` ← ${splitPath(file.oldPath).name}`}
      </span>
      {file.binary ? (
        <span className="shrink-0 text-xs text-muted-foreground">binary</span>
      ) : (
        // Fixed lanes, so the counts line up down the list.
        <span className="flex shrink-0 font-mono text-xs">
          <span className="min-w-[30px] text-right text-accent-add">{file.added > 0 && `+${file.added}`}</span>
          {/* U+2212, as `Counts` draws it. */}
          <span className="min-w-6 text-right text-destructive">{file.removed > 0 && `−${file.removed}`}</span>
        </span>
      )}
    </button>
  );
});
