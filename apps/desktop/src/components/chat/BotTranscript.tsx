import { ChevronDown, ChevronUp, Undo2 } from "lucide-react";
import { memo, useEffect, useMemo, useState, useId, type ReactNode } from "react";

import BotAvatar from "@/components/BotAvatar";

import AssistantMessage from "@/components/chat/AssistantMessage";
import DiffView from "@/components/chat/DiffView";
import EventRow from "@/components/chat/EventRow";
import { NewDivider } from "@/components/chat/NewDivider";
import { PartyChip, type Party } from "@/components/chat/PartyChip";
import { Reactable } from "@/components/chat/Reactions";
import { Button } from "@/components/ui/button";
import UserMessage from "@/components/chat/UserMessage";
import { OrbLine } from "@/components/chat/WorkingIndicator";
import { useStreamingBlock, useStreamingKind } from "@/hooks/useStreamingBlock";
import { seededAvatar } from "@/lib/botAvatar";
import { botNamed, previewLine, useBots } from "@/lib/bots";
import {
  botRows,
  chatItems,
  chatTime,
  itemKey,
  itemTime,
  inReviewTurn,
  lessonKind,
  startsTimeRun,
  taskContext,
  type BotRow,
  type BotSegment,
  type TalkItem,
} from "@/lib/botTranscript";
import { botPlaces, firstUnreadRow } from "@/lib/readMark";
import { isModClick } from "@/lib/platform";
import { stripSenderPrefix } from "@/lib/relay";
import { streamingCall } from "@/lib/streaming";
import { streamingLabel, toolArgument, toolLabel } from "@/lib/tools";
import { rowId } from "@/lib/provisional";
import { invoke } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type { AgentEvent, Bot, LearnedDiff, LearnedFile, ReadMark, ToolResult } from "@/types/events";

/// A task a bot started, as its card names it.
/// A task as its chat draws it. `sessionId` is the full id, since the bot may
/// have named the task by a prefix of it.
export type BotTask = { sessionId: string; title: string };
type TaskOf = (sessionId: string) => BotTask | undefined;

const NO_RESULTS = new Map<string, ToolResult>();

/// A bot's chat: the conversation and the tasks it started, and while it works
/// one line naming what it is doing — the only place its tool calls show.
export default function BotTranscript({
  segments,
  busy,
  preview,
  mark,
  taskOf,
  onOpenSession,
  onOpenBot,
  focus,
}: {
  /// The saved read position when the chat opened, frozen for the visit so the
  /// divider stays where the reader found it. `undefined` while it is asked
  /// for, `null` where the chat was never read: no divider.
  mark?: ReadMark | null;
  /// Every session of the chat, oldest first; the last is the one running.
  segments: readonly BotSegment[];
  busy: boolean;
  /// The open streaming block. Drawn only while it is reply text.
  preview?: ReactNode;
  taskOf?: (sessionId: string) => BotTask | undefined;
  /// `alone`: a ⌘-click, which switches to a task rather than opening its tab.
  onOpenSession: (sessionId: string, alone?: boolean) => void;
  onOpenBot?: (bot: Bot) => void;
  /// A task picked from the "Waiting on you" card: the bot's reply to its last
  /// report is lit for a moment under `data-bot-focus`, which the chat scrolls
  /// to. `at` tells a second pick of the same task apart.
  focus?: { sessionId: string; at: number } | null;
}) {
  const bots = useBots();
  const items = useMemo(() => chatItems(segments), [segments]);
  const events = segments.at(-1)?.events;
  // "From" rows, a task's reports, draw folded to one line each
  // (`FoldedMessage` in `TalkLine`): the bot's reply still carries what came
  // in, and the report opens in place where the reader wants it. A routine
  // run's report with no prompt stays hidden, as the phones keep it out.
  const rows = useMemo(
    () => botRows(items.filter((i) => !(i.kind === "report" && i.event.payload.type === "user_message" && i.event.payload.from?.routine))),
    [items],
  );
  const context = useMemo(() => (focus ? taskContext(items, focus.sessionId) : null), [items, focus]);
  const [lit, setLit] = useState(false);
  // The divider sits above the first row past the saved mark, and the mark never
  // moves during the visit: reading the chat must not erase where it began.
  const places = useMemo(() => botPlaces(segments), [segments]);
  const order = useMemo(() => segments.map((s) => s.sessionId), [segments]);
  const newFrom = useMemo(() => firstUnreadRow(rows, places, mark ?? null, order), [rows, places, mark, order]);
  const doing = useMemo(() => (busy && events ? currentTool(events) : null), [busy, events]);
  // Only reply text becomes a bubble. A tool call or a thought the model is
  // still composing would read as a message, so the orb line names it instead.
  const sessionId = segments.at(-1)?.sessionId ?? null;
  const streaming = useStreamingKind(sessionId);
  const review = useMemo(() => (busy && events ? inReviewTurn(events) : false), [busy, events]);

  const drawn = rows.map((item, i) => {
    // A time label opens the chat and follows every pause, as a messenger's.
    const at = itemTime(item);
    const time = startsTimeRun(i === 0 ? null : itemTime(rows[i - 1]), at) ? at : null;
    return (
      <ChatRow
        key={rowKey(item)}
        item={item}
        time={time}
        // Replies in a row sit close, as a messenger stacks them; a new turn
        // after the reader's message keeps the full gap.
        tight={!time && item.kind === "assistant" && rows[i - 1]?.kind === "assistant"}
        isNew={rowKey(item) === newFrom}
        bots={bots}
        taskOf={taskOf}
        onOpenSession={onOpenSession}
        onOpenBot={onOpenBot}
      />
    );
  });
  // The picked task's rows sit in one block, so they light and scroll as one.
  const inContext = rows.map((row) =>
    row.kind === "talk" ? row.items.some((t) => context?.has(itemKey(t))) : !!context?.has(itemKey(row)),
  );
  const first = inContext.indexOf(true);
  const last = inContext.lastIndexOf(true);
  // Lit when the block is drawn, which may be a page or two after the pick.
  const found = first >= 0;
  useEffect(() => {
    if (!focus || !found) return;
    setLit(true);
    const off = setTimeout(() => setLit(false), 1600);
    return () => clearTimeout(off);
  }, [focus, found]);

  // One flat keyed list either way, so the rows outside the block keep their
  // place and only the block's own remount: split into slots, a pick remounted
  // every row in the chat.
  const shown =
    first < 0
      ? drawn
      : [
          ...drawn.slice(0, first),
          <div
            key="bot-focus"
            data-bot-focus
            className={cn(
              "-mx-3 -my-2 flex flex-col gap-4 rounded-xl px-3 py-2 transition-colors duration-700",
              lit ? "bg-accent-command/12" : "bg-transparent",
            )}
          >
            {drawn.slice(first, last + 1)}
          </div>,
          ...drawn.slice(last + 1),
        ];

  return (
    <>
      {shown}
      {busy &&
        (preview && streaming === "text" && !review ? (
          <BotBubble tight={rows[rows.length - 1]?.kind === "assistant"}>{preview}</BotBubble>
        ) : (
          <OrbLine
            state="working"
            label={sessionId && streaming === "tool" ? (
              <StreamingActivity sessionId={sessionId} />
            ) : streaming ? "Thinking" : (doing ?? "Working")}
          />
        ))}
    </>
  );
}

const rowKey = (row: BotRow): string => ("key" in row ? row.key : rowId(row.event));

type ChatRowProps = {
  item: BotRow;
  /// The time label it opens with, if any.
  time: string | null;
  tight: boolean;
  /// Unread replies begin here.
  isNew: boolean;
  bots: Bot[];
  taskOf: TaskOf | undefined;
  onOpenSession: (sessionId: string, alone?: boolean) => void;
  onOpenBot?: (bot: Bot) => void;
};

/// Whether two renders of a row draw the same thing. Rows are rebuilt from the
/// log on every change, so they are compared by what they were built from,
/// never by identity — a page landing above would otherwise redraw every row
/// already on screen, which cost more with each page read.
function sameRow(a: ChatRowProps, b: ChatRowProps): boolean {
  return (
    sameItem(a.item, b.item) &&
    a.time === b.time &&
    a.tight === b.tight &&
    a.isNew === b.isNew &&
    a.bots === b.bots &&
    a.taskOf === b.taskOf &&
    a.onOpenSession === b.onOpenSession &&
    a.onOpenBot === b.onOpenBot
  );
}

function sameItem(x: BotRow, y: BotRow): boolean {
  if (x.kind === "talk" || y.kind === "talk") {
    return (
      x.kind === "talk" &&
      y.kind === "talk" &&
      x.items.length === y.items.length &&
      x.items.every((t, i) => itemKey(t) === itemKey(y.items[i]))
    );
  }
  if (x.kind === "user") return y.kind === "user" && x.event === y.event && x.reaction === y.reaction;
  if ("event" in x) return "event" in y && x.event === y.event;
  if (x.kind === "learned") return y.kind === "learned" && x.key === y.key && x.undone === y.undone;
  return rowKey(x) === rowKey(y);
}

/// One row of the chat, with the time label and NEW divider above it.
const ChatRow = memo(function ChatRow({ item, time, tight, isNew, bots, taskOf, onOpenSession, onOpenBot }: ChatRowProps) {
  return (
    <div data-read-row className="flex flex-col gap-4">
      {isNew && <NewDivider />}
      {time && <TimeLabel at={time} />}
      {item.kind === "learned" ? (
        <LearnedLine sessionId={item.sessionId} commit={item.commit} file={item.file} undone={item.undone} />
      ) : item.kind === "botMessage" ? (
        item.event.payload.type === "user_message" && (
          <FoldedMessage
            seed={item.botId}
            avatar={bots.find((b) => b.id === item.botId)?.avatar ?? seededAvatar(item.botId)}
            name={bots.find((b) => b.id === item.botId)?.name ?? item.title}
            preview={previewLine(stripSenderPrefix(item.event.payload.text, item.event.payload.from))}
            at={item.event.ts}
            ariaLabel={`Message from ${bots.find((b) => b.id === item.botId)?.name ?? item.title}`}
          >
            <UserMessage
              eventId={item.event.id}
              text={stripSenderPrefix(item.event.payload.text, item.event.payload.from)}
              images={item.event.payload.images}
              issues={item.event.payload.issues}
              bare
              onOpenSession={onOpenSession}
              onOpenBot={onOpenBot}
            />
          </FoldedMessage>
        )
      ) : item.kind === "botSent" ? (
        <BotLine
          verb="Messaged"
          bot={item.botId ? bots.find((b) => b.id === item.botId) : botNamed(bots, item.bot)}
          fallback={{ id: item.bot, title: item.bot }}
          onOpenBot={onOpenBot}
        />
      ) : item.kind === "routine" ? (
        <div className="flex flex-col items-end gap-1">
          <span className="pr-1 text-[12px] text-muted-foreground">{item.name} · routine</span>
          <UserMessage text={item.prompt} onOpenSession={onOpenSession} onOpenBot={onOpenBot} />
        </div>
      ) : item.kind === "talk" ? (
        <TalkLine items={item.items} taskOf={taskOf} onOpenSession={onOpenSession} onOpenBot={onOpenBot} />
      ) : item.kind === "task" ? (
        <StartedLine
          party={{ id: item.sessionId, title: taskOf?.(item.sessionId)?.title ?? item.title ?? "Task" }}
          onOpen={(alone) => onOpenSession(item.sessionId, alone)}
        />
      ) : item.kind === "user" && item.event.payload.type === "user_message" ? (
        <UserMessage
          eventId={item.event.id}
          text={item.event.payload.text}
          images={item.event.payload.images}
          issues={item.event.payload.issues}
          cwd={item.event.payload.cwd}
          reaction={item.reaction}
          onOpenSession={onOpenSession}
          onOpenBot={onOpenBot}
        />
      ) : item.kind === "assistant" && item.event.payload.type === "assistant_text" ? (
        <Reactable event={item.event} className={tight ? "-mt-2.5" : undefined}>
          <BotBubble className="max-w-full">
            <AssistantMessage text={item.event.payload.text} />
          </BotBubble>
        </Reactable>
      ) : (
        <EventRow event={item.event} resultByCallId={NO_RESULTS} onOpenSession={onOpenSession} onOpenBot={onOpenBot} />
      )}
    </div>
  );
}, sameRow);

/// The task a message went to or came from. A send may name its task by an id
/// prefix, which `taskOf` resolves.
function partyOf(item: TalkItem, taskOf: TaskOf | undefined): Party {
  if (item.kind === "report") {
    return { id: item.sessionId, title: taskOf?.(item.sessionId)?.title ?? item.title };
  }
  const task = taskOf?.(item.target);
  return { id: task?.sessionId ?? item.target, title: task?.title ?? "a task" };
}

/// One agent-sent message or task report, folded to a single line: who sent
/// it, the start of its text, then the time. The line is a button
/// (`aria-expanded`, its label names the sender); open, it is a card whose
/// header folds it again, and a report also ends in "Show less". Each folds
/// on its own and stays as left while scrolling; new ones arrive folded.
function FoldedMessage({
  seed,
  avatar,
  name,
  label,
  preview,
  at,
  ariaLabel,
  showLess = false,
  children,
}: {
  seed: string;
  avatar: ReturnType<typeof seededAvatar>;
  name: string;
  /// Drawn muted after the name, as a report's "Report".
  label?: string;
  preview: string;
  at: string;
  ariaLabel: string;
  showLess?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const face = (
    <BotAvatar still seed={seed} avatar={avatar} className="block size-5 shrink-0 scale-[1.18]" />
  );
  if (!open) {
    return (
      <button
        type="button"
        aria-expanded={false}
        aria-label={ariaLabel}
        onClick={() => setOpen(true)}
        className="flex max-w-[85%] items-center gap-2 self-end rounded-full border border-border bg-card px-3 py-1.5 text-left text-ui"
      >
        {face}
        <span className="shrink-0 font-medium">{name}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{preview}</span>
        <span className="shrink-0 text-muted-foreground">{chatTime(at)}</span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    );
  }
  return (
    <div className="flex w-full max-w-[85%] flex-col self-end rounded-2xl border border-border bg-card px-4 py-3">
      <button
        type="button"
        aria-expanded={true}
        aria-controls={bodyId}
        aria-label={ariaLabel}
        onClick={() => setOpen(false)}
        className="flex items-center gap-2 text-left text-ui"
      >
        {face}
        <span className="font-medium">{name}</span>
        {label && <span className="text-muted-foreground">{label}</span>}
        <span className="ml-auto shrink-0 text-muted-foreground">{chatTime(at)}</span>
        <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      <div id={bodyId} className="pt-2">
        {children}
      </div>
      {showLess && (
        <button
          type="button"
          aria-label="Collapse report"
          onClick={() => setOpen(false)}
          className="flex items-center gap-1 pt-2 text-ui text-muted-foreground"
        >
          Show less
          <ChevronUp className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/// A run of messages between the bot and its tasks, folded to one line naming
/// who and which way: "Messaged", "From", or "4 messages with" for a run
/// going both ways. The messages open beneath it on a click; folded, the
/// bot's own words around them carry what was said. Its tasks write on the
/// reader's side, where a relayed message lands, so a line with any of theirs
/// sits there too.
function TalkLine({
  items,
  bare = false,
  taskOf,
  onOpenSession,
  onOpenBot,
}: {
  items: TalkItem[];
  /// Inside an opened run, whose line already says which way: no verb.
  bare?: boolean;
  taskOf: TaskOf | undefined;
  onOpenSession: (sessionId: string, alone?: boolean) => void;
  onOpenBot?: (bot: Bot) => void;
}) {
  const [open, setOpen] = useState(false);
  // A lone report folds to its own pill and card, naming the task; a run of
  // messages keeps the one line naming who and which way.
  const lone = items.length === 1 ? items[0] : undefined;
  if (lone?.kind === "report" && lone.event.payload.type === "user_message") {
    const title = taskOf?.(lone.sessionId)?.title ?? lone.title;
    return (
      <FoldedMessage
        seed={lone.sessionId}
        avatar={seededAvatar(lone.sessionId)}
        name={title}
        label="Report"
        preview={previewLine(stripSenderPrefix(lone.event.payload.text, lone.event.payload.from))}
        at={lone.event.ts}
        ariaLabel={`Report from ${title}`}
        showLess
      >
        <UserMessage
          eventId={lone.event.id}
          text={stripSenderPrefix(lone.event.payload.text, lone.event.payload.from)}
          images={lone.event.payload.images}
          issues={lone.event.payload.issues}
          bare
          onOpenSession={onOpenSession}
          onOpenBot={onOpenBot}
        />
      </FoldedMessage>
    );
  }
  const parties = [...new Map(items.map((i) => partyOf(i, taskOf)).map((p) => [p.id, p])).values()];
  const from = items.filter((i) => i.kind === "report").length;
  const verb = from === 0 ? "Messaged" : from < items.length ? `${items.length} messages with` : "From";
  const side = from > 0 ? "self-end" : "self-start";

  return (
    <>
      <div className={cn("flex max-w-full items-center gap-0.5 text-ui text-muted-foreground", side)}>
        {!bare && <span className="shrink-0">{verb}</span>}
        {/* One task opens on a click when the bot wrote to it: what it was told
            is in its own chat. Several open to their rows, and a task's own
            message opens to its text. */}
        {from === 0 && parties.length === 1 ? (
          <PartyChip parties={parties} onClick={(e) => onOpenSession(parties[0].id, isModClick(e))} />
        ) : (
          <PartyChip parties={parties} expanded={open} onClick={() => setOpen((o) => !o)} />
        )}
      </div>
      {/* A run opens to its messages' own lines, each folded in turn; only
          a single message opens to its text. */}
      {open &&
        (items.length > 1 ? (
          // Railed and indented as the transcript's own tool groups are, so the
          // messages read as belonging to the line above.
          <div
            className={cn(
              "flex w-full flex-col gap-1.5 border-border/60",
              from > 0 ? "items-end border-r pr-3" : "items-start border-l pl-3",
            )}
          >
            {items.map((item) => (
              <TalkLine
                key={item.kind === "report" ? item.event.id : item.key}
                items={[item]}
                bare
                taskOf={taskOf}
                onOpenSession={onOpenSession}
                onOpenBot={onOpenBot}
              />
            ))}
          </div>
        ) : (
          items.map((item) =>
              item.kind === "report" ? (
                item.event.payload.type === "user_message" && (
                  // No `from`: the line above already names the task, with its face.
                  <UserMessage
                    key={item.event.id}
                    eventId={item.event.id}
                    text={stripSenderPrefix(item.event.payload.text, item.event.payload.from)}
                    images={item.event.payload.images}
                    issues={item.event.payload.issues}
                    onOpenSession={onOpenSession}
                    onOpenBot={onOpenBot}
                  />
                )
              ) : (
                <div
                  key={item.key}
                  className="max-w-[85%] self-start rounded-2xl bg-muted px-3.5 py-2 text-chat whitespace-pre-wrap"
                >
                  {item.text}
                </div>
              ),
          )
        ))}
    </>
  );
}

/// The time a run of messages began, centred and quiet, as a messenger draws it.
export function TimeLabel({ at }: { at: string }) {
  // `data-bot-passing`: a page landing above can take it away, so the chat
  // never keeps the reader's place on it.
  return (
    <p data-bot-passing className="self-center pt-2 text-[12px] text-muted-foreground/70">
      {chatTime(at)}
    </p>
  );
}

/// A bot's reply as a messenger draws the other side: a bubble on the left,
/// quieter than the reader's own card.
export function BotBubble({
  tight = false,
  className,
  children,
}: {
  tight?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "bot-bubble max-w-[85%] self-start rounded-xl bg-muted/50 px-3 py-2",
        tight && "-mt-2.5",
        className,
      )}
    >
      {children}
    </div>
  );
}

/// What the bot is running now: the newest call of this turn with no result.
function currentTool(events: readonly AgentEvent[]): string | null {
  const done = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const { payload, subagent } = events[i];
    if (payload.type === "user_message" || payload.type === "turn_completed") return null;
    if (subagent) continue;
    if (payload.type === "tool_call_completed") done.add(payload.callId);
    if (payload.type === "tool_call_started" && !done.has(payload.callId)) {
      const arg = toolArgument(payload.input);
      return arg ? `${toolLabel(payload.name, true)} ${arg}` : toolLabel(payload.name, true);
    }
  }
  return null;
}

/// Only tool arguments can change the orb line's label as the block grows.
function StreamingActivity({ sessionId }: { sessionId: string }) {
  const block = useStreamingBlock(sessionId);
  if (block?.type !== "tool_use" || !block.name) return "Thinking";
  const { target, added } = streamingCall(block.name, block.text);
  if (!target) return streamingLabel(block.name);
  return `${toolLabel(block.name, true)} ${target}${added ? ` +${added}` : ""}`;
}

/// A task the bot started, said the way its messages are: a line naming it,
/// which opens it. Whether it is still working is the Tasks tab's to say.
function StartedLine({ party, onOpen }: { party: Party; onOpen: (alone: boolean) => void }) {
  return (
    <div className="flex max-w-full items-center gap-0.5 self-start text-ui text-muted-foreground">
      <span className="shrink-0">Started a new task</span>
      <PartyChip parties={[party]} onClick={(e) => onOpen(isModClick(e))} />
    </div>
  );
}

/// What a turn taught the bot, one file a line: the kind in grey, then the
/// summary, plain in the chat. A click opens the diff beneath, and Undo lives
/// only there, under it. The bot says so in its reply too; this is the part it
/// cannot forget to say. Picked on [learned-chip.html](../../../demo/learned-chip.html).
export function LearnedLine({
  sessionId,
  commit,
  file,
  undone,
}: {
  sessionId: string;
  commit: string;
  file: LearnedFile;
  undone: boolean;
}) {
  const [diff, setDiff] = useState<LearnedDiff | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = async () => {
    if (open) return setOpen(false);
    setError(null);
    try {
      setDiff(diff ?? (await invoke<LearnedDiff>("bot_learned_diff", { sessionId, commit, path: file.path })));
      setOpen(true);
    } catch (e) {
      setError(String(e));
    }
  };
  const undo = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke("bot_undo_learned", { sessionId, commit, path: file.path });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex w-full flex-col items-start gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="group flex max-w-full min-w-0 cursor-pointer items-baseline gap-2 text-left text-ui"
      >
        <span className="shrink-0 text-muted-foreground">{lessonKind(file)}</span>
        <span
          className={cn(
            "min-w-0 truncate text-foreground/80 transition-colors group-hover:text-foreground",
            undone && "line-through opacity-60",
          )}
        >
          {file.summary}
        </span>
      </button>
      {error && <p className="text-[12px] text-destructive">{error}</p>}
      {open && diff && (
        <>
          <div className="w-full overflow-hidden rounded-lg border border-border/60">
            <DiffView sides={{ path: diff.path, oldText: diff.before, newText: diff.after }} />
          </div>
          {undone ? (
            <span className="text-[12px] text-muted-foreground/70">Undone</span>
          ) : (
            <Button variant="ghost" size="xs" className="-ml-2 text-muted-foreground" disabled={busy} onClick={undo}>
              <Undo2 data-icon="inline-start" />
              Undo
            </Button>
          )}
        </>
      )}
    </div>
  );
}

/// A message between this bot and another: "Message from" on the side a
/// relayed message lands, "Messaged" on the bot's own. The name opens the
/// other bot's chat; one since deleted or renamed draws the name it was sent
/// under, with nothing to open.
function BotLine({
  verb,
  incoming = false,
  bot,
  fallback,
  onOpenBot,
}: {
  verb: string;
  incoming?: boolean;
  bot: Bot | undefined;
  fallback: Party;
  onOpenBot?: (bot: Bot) => void;
}) {
  // Seeded off the bot's id, as the sidebar's face is.
  const party = bot ? { id: bot.id, title: bot.name, avatar: bot.avatar ?? seededAvatar(bot.id) } : fallback;
  return (
    <div
      className={cn(
        "flex max-w-full items-center gap-0.5 text-ui text-muted-foreground",
        incoming ? "self-end" : "self-start",
      )}
    >
      <span className="shrink-0">{verb}</span>
      <PartyChip parties={[party]} onClick={() => bot && onOpenBot?.(bot)} />
    </div>
  );
}

/// Three dots taking turns, the way a messenger says the other side is typing.
export function TypingDots({ small = false }: { small?: boolean }) {
  return (
    <span
      role="img"
      aria-label="Working"
      className={cn("flex items-center", small ? "gap-0.5" : "h-[1lh] gap-1 text-ui")}
    >
      {[0, 160, 320].map((delay) => (
        <span
          key={delay}
          className={cn(
            "rounded-full bg-muted-foreground/70 motion-safe:animate-[typing-dot_1.2s_ease-in-out_infinite]",
            small ? "size-1" : "size-1.5",
          )}
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}
