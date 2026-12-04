import { useEffect, useId, useRef, useState } from "react";
import { ArrowUp, MousePointer2, Pencil, Plus, Trash2 } from "lucide-react";

import { CommitIcon, PlayIcon, PullRequestIcon, SparkleIcon } from "@/components/WainIcons";
import { handoffIcon } from "@/components/composer/handoffIcons";
import { ConfirmOrKeep } from "@/components/settings/InRowConfirm";
import { Grip, useRowReorder } from "@/components/settings/rowReorder";
import { CardRow, IconTile, Note, Notes, SettingsCard } from "@/components/settings/SettingsCard";
import SettingsHeaderAction from "@/components/settings/headerAction";
import { Button } from "@/components/ui/button";
import { Input, inputClassName } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { setHandoffConfig, useHandoffConfig } from "@/hooks/useHandoffConfig";
import { builtinHandoff, labelFromPrompt } from "@/lib/handoff";
import type { BuiltinHandoffId, CustomHandoffButton, HandoffConfig, HandoffEntry } from "@/lib/handoff";
import { cn } from "@/lib/utils";

/// The buttons parked behind the composer's top edge: a picture of where they
/// are, then one list of built-ins and the reader's own, dragged into the order
/// the row draws them in.
export default function HandoffSettings() {
  const config = useHandoffConfig();
  // The row just added, whose label field takes focus once it is drawn.
  const [added, setAdded] = useState<string | null>(null);
  // One id, so one press leaves one question on screen.
  const [confirming, setConfirming] = useState<string | null>(null);

  const drag = useRowReorder(
    config,
    (entry) => entry.id,
    (entry, _delta, to) => {
      const next = config.filter((e) => e.id !== entry.id);
      next.splice(to, 0, entry);
      setHandoffConfig(next);
    },
  );

  const update = (id: string, patch: Partial<HandoffEntry>) =>
    setHandoffConfig(config.map((e) => (e.id === id ? ({ ...e, ...patch } as HandoffEntry) : e)));

  const add = () => {
    const id = `custom-${crypto.randomUUID()}`;
    setHandoffConfig([...config, { kind: "custom", id, label: "", prompt: "" }]);
    setAdded(id);
    setConfirming(null);
  };

  return (
    <>
      <SettingsHeaderAction>
        <Button variant="secondary" size="sm" className="ml-auto" onClick={add}>
          <Plus />
          Add button
        </Button>
      </SettingsHeaderAction>

      <SettingsCard className="p-4">
        <RowPicture config={config} />
      </SettingsCard>

      <SettingsCard ref={drag.list}>
        {drag.shown.map((entry, i) =>
          entry.kind === "builtin" ? (
            <BuiltinRow
              key={entry.id}
              drag={drag.row(i)}
              id={entry.id}
              on={entry.on}
              onChange={(on) => update(entry.id, { on })}
              onGripKey={(e) => drag.onGripKey(e, i)}
            />
          ) : (
            <CustomRow
              key={entry.id}
              drag={drag.row(i)}
              button={entry}
              editing={entry.id === added}
              onEdit={(on) => setAdded(on ? entry.id : null)}
              confirming={confirming === entry.id}
              onAskRemove={() => setConfirming(entry.id)}
              onKeep={() => setConfirming(null)}
              onChange={(patch) => update(entry.id, patch)}
              onRemove={() => {
                setConfirming(null);
                setHandoffConfig(config.filter((e) => e.id !== entry.id));
              }}
              onGripKey={(e) => drag.onGripKey(e, i)}
            />
          ),
        )}
      </SettingsCard>

      <Notes>
        <Note>The buttons rise out of the composer's top edge on hover. Each sends its prompt as if you had typed it.</Note>
        <Note>Drag to reorder. The preview shows them in this order.</Note>
      </Notes>
    </>
  );
}

/// The composer with its row risen out of the top edge and a cursor on it,
/// since "the composer's top edge" says little until it is seen — the Island
/// tab's pictures for the same reason. Drawn with the row's own buttons and the
/// composer's own surface, from the reader's config, so a switch, a new button
/// or a move shows up here as it is made.
function RowPicture({ config }: { config: HandoffConfig }) {
  const buttons = config.flatMap((entry) => {
    if (entry.kind === "builtin") {
      return entry.on
        ? [{ key: entry.id, label: builtinHandoff(entry.id).label, Icon: handoffIcon(entry.id) }]
        : [];
    }
    const label = entry.label.trim() || labelFromPrompt(entry.prompt);
    return label ? [{ key: entry.id, label, Icon: handoffIcon(null) }] : [];
  });

  return (
    // Inert: a picture of buttons, not buttons.
    <div aria-hidden inert className="pointer-events-none flex flex-col gap-1">
      {/* `px-3` and `gap-1` are the real row's: aligned with the card's inner
          edge, and clearing its top by the reserve. */}
      <div className="relative flex h-7 gap-1 overflow-hidden px-3">
        {buttons.map(({ key, label, Icon }) => (
          <Button key={key} type="button" size="sm" variant="secondary" tabIndex={-1} className="max-w-48">
            <Icon className="size-3.5" strokeWidth={1.5} />
            <span className="truncate">{label}</span>
          </Button>
        ))}
        {buttons.length > 0 && (
          <MousePointer2
            className="absolute top-4 left-16 size-4 fill-foreground text-background"
            strokeWidth={1.5}
          />
        )}
      </div>
      {/* The composer as it sits with one line in it: send on the same line. */}
      <div className="flex h-11 items-center justify-between rounded-2xl border border-input bg-composer pr-2 pl-4 shadow-(--shadow-surface)">
        <span className="text-ui text-muted-foreground">Ask anything</span>
        <span className="flex size-7 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <ArrowUp className="size-4" strokeWidth={2} />
        </span>
      </div>
    </div>
  );
}

/// The filled twins of the composer's handoff glyphs, for the rows' tiles; the
/// preview above keeps the composer's own line ones.
const TILE_ICONS: Record<BuiltinHandoffId, typeof SparkleIcon> = {
  commit: CommitIcon,
  pr: PullRequestIcon,
  runServer: PlayIcon,
};

/// When each built-in shows, since that is what its switch leaves unsaid.
const SHOWN_WHEN: Record<BuiltinHandoffId, string> = {
  commit: "Shown when there are uncommitted changes",
  pr: "Shown when the branch has work to propose and no pull request yet",
  runServer: "Shown whenever a session is open",
};

/// The drag's handlers and lift, spread onto a row.
type DragProps = ReturnType<ReturnType<typeof useRowReorder>["row"]>;

function BuiltinRow({
  drag,
  id,
  on,
  onChange,
  onGripKey,
}: {
  drag: DragProps;
  id: BuiltinHandoffId;
  on: boolean;
  onChange: (on: boolean) => void;
  onGripKey: (e: React.KeyboardEvent) => void;
}) {
  const switchId = useId();
  const { label } = builtinHandoff(id);
  const Icon = TILE_ICONS[id];
  return (
    <CardRow
      {...drag}
      lead={<Grip label={`Reorder ${label}`} onKeyDown={onGripKey} />}
      icon={
        <IconTile dim={!on}>
          <Icon />
        </IconTile>
      }
      title={
        <label htmlFor={switchId} className="truncate">
          {label}
        </label>
      }
      dim={!on}
      detail={SHOWN_WHEN[id]}
    >
      <Switch id={switchId} checked={on} onCheckedChange={onChange} />
    </CardRow>
  );
}

/// A button the reader added: its label and prompt, edited in the row
/// behind the pencil. A new one opens editing with its label focused.
function CustomRow({
  drag,
  button,
  editing,
  onEdit,
  confirming,
  onAskRemove,
  onKeep,
  onChange,
  onRemove,
  onGripKey,
}: {
  drag: DragProps;
  button: CustomHandoffButton;
  editing: boolean;
  onEdit: (on: boolean) => void;
  confirming: boolean;
  onAskRemove: () => void;
  onKeep: () => void;
  onChange: (patch: Partial<CustomHandoffButton>) => void;
  onRemove: () => void;
  onGripKey: (e: React.KeyboardEvent) => void;
}) {
  const label = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) label.current?.focus();
  }, [editing]);

  const fallback = labelFromPrompt(button.prompt);
  const name = button.label.trim() || fallback || "button";
  const remove = confirming ? (
    <ConfirmOrKeep confirmLabel={`Remove ${name}`} keepLabel={`Keep ${name}`} onConfirm={onRemove} onKeep={onKeep} />
  ) : (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={`Remove ${name}`}
      onClick={onAskRemove}
      className="rounded-md text-muted-foreground hover:text-foreground"
    >
      <Trash2 className="size-3.5" />
    </Button>
  );

  if (!editing)
    return (
      <CardRow
        {...drag}
        lead={<Grip label={`Reorder ${name}`} onKeyDown={onGripKey} />}
        icon={
          <IconTile>
            <SparkleIcon />
          </IconTile>
        }
        title={name}
        detail={button.prompt ? <span className="max-w-full truncate">{button.prompt}</span> : "No prompt yet"}
      >
        {!confirming && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Edit ${name}`}
            onClick={() => onEdit(true)}
            className="rounded-md text-muted-foreground hover:text-foreground"
          >
            <Pencil className="size-3.5" />
          </Button>
        )}
        {remove}
      </CardRow>
    );

  return (
    <CardRow
      {...drag}
      lead={<Grip label={`Reorder ${name}`} onKeyDown={onGripKey} />}
      icon={
        <IconTile>
          <SparkleIcon />
        </IconTile>
      }
      title={
        // Named for a screen reader; the placeholders say which is which.
        <Input
          ref={label}
          aria-label="Label"
          // Empty falls back to the prompt's first words, so the placeholder
          // is what the button will be called.
          placeholder={fallback || "Commit and push"}
          value={button.label}
          onChange={(e) => onChange({ label: e.target.value })}
          className="h-7 w-48 text-ui font-normal md:text-ui"
        />
      }
      below={
        // A textarea, since a pasted checklist or code block must keep its
        // line breaks — an `<input>` strips them and sends different
        // instructions. It grows with its text, capped so one long prompt
        // cannot push the list off the page.
        <textarea
          aria-label="Prompt"
          rows={1}
          placeholder="commit your changes and push them"
          value={button.prompt}
          onChange={(e) => onChange({ prompt: e.target.value })}
          className={cn(
            inputClassName,
            "field-sizing-content h-auto max-h-32 min-h-8 resize-none py-1.5 text-ui text-foreground md:text-ui",
          )}
        />
      }
    >
      <Button variant="ghost" size="sm" onClick={() => onEdit(false)}>
        Done
      </Button>
      {remove}
    </CardRow>
  );
}
