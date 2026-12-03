import { useEffect, useRef, useState, type ReactNode } from "react";

import BotAvatar from "@/components/BotAvatar";
import { GroupPicker } from "@/components/BotGroups";
import ServerFilledIcon from "@/components/icons/ServerFilledIcon";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import PermissionSelector, { offersPermissionModes } from "@/components/composer/PermissionSelector";
import { DEFAULT_AVATAR, HUES, SHAPES, swatch } from "@/lib/botAvatar";
import { trackFeature } from "@/lib/analytics";
import { botSections, groupsOn, refreshBots, serverOfBot, useBots } from "@/lib/bots";
import { stanceFor } from "@/lib/permission";
import { serverName, useServers } from "@/lib/servers";
import { invoke, LOCAL, type ServerId } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type {
  ApprovalPolicy,
  Bot,
  BotAvatar as Avatar,
  Effort,
  Harness,
  ModelId,
  SessionIndexItem,
} from "@/types/events";

/// What the bot's chat runs on, as the composer's picker has it. The stance is
/// the dialog's own pick, since a new bot opens on Auto whatever the composer
/// holds: a Plan thread behind the dialog says nothing about how a bot runs.
export type BotPick = {
  harness: Harness;
  model: ModelId;
  effort: Effort | null;
  fast: boolean;
};

/// Makes a bot — a name, a face, a stance and what it runs on — and starts its
/// chat with the bot speaking first. Its job is told in reply, never in a form.
///
/// Given `editing`, the same dialog filled in with that bot's name, face and
/// its chat's stance, saving those alone: its server and agent are its chat's,
/// not the form's.
export default function NewBotDialog({
  open,
  onOpenChange,
  editing,
  group: openOn = null,
  chat,
  server,
  onServerChange,
  picker,
  pick,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing?: Bot | null;
  /// The group a new bot opens on: the one whose header's plus opened it.
  group?: string | null;
  /// The edited bot's chat, whose stance the dialog shows and saves. A bot
  /// with no chat yet has nowhere to keep one, so it draws no stance picker.
  chat?: SessionIndexItem;
  /// Where the bot is made and runs: its folder, its chat and its tasks.
  server: ServerId;
  onServerChange: (server: ServerId) => void;
  /// The composer's own agent and model picker, bound to `pick`.
  picker: ReactNode;
  pick: BotPick;
  onStarted: (chat: SessionIndexItem) => void;
}) {
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<Avatar>(DEFAULT_AVATAR);
  const [permissionMode, setPermissionMode] = useState<ApprovalPolicy>("auto");
  // Picked by the reader alone (#183): nothing files a bot from its name.
  const [group, setGroup] = useState<string | null>(null);
  const groups = botSections(useBots(), (b) => b).flatMap((s) => (s.name ? [s.name] : []));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A bot already made whose first chat failed to start: a retry starts it
  // again rather than making a second bot beside it.
  const [made, setMade] = useState<Bot | null>(null);
  // The stance it opened on, so Save sends one only when the reader moved it:
  // a rename must not write back a stance it merely read.
  const seeded = useRef<ApprovalPolicy | null>(null);

  const harness = editing ? chat?.harness : pick.harness;
  // Where the bot lives, which is what says whether it can be grouped.
  const home = editing ? serverOfBot(editing) : server;
  useServers();

  // Filled in once per opening: refilled on every change, an index update
  // landing mid-edit would put the reader's pick back. One made before there
  // was a pick starts from the default face, since its seeded one has no
  // shape name.
  useEffect(() => {
    if (!open) {
      seeded.current = null;
      return;
    }
    if (seeded.current !== null) return;
    const opening = (editing && chat?.permissionMode) || "auto";
    seeded.current = opening;
    setPermissionMode(opening);
    setGroup(editing ? (editing.group ?? null) : openOn);
    if (editing) {
      setName(editing.name);
      setAvatar(editing.avatar ?? DEFAULT_AVATAR);
    }
  }, [open, editing, chat, openOn]);

  const shut = () => {
    onOpenChange(false);
    setName("");
    setAvatar(DEFAULT_AVATAR);
    setError(null);
    setMade(null);
  };

  // Held open while a save or create is in flight: closed and reopened
  // meanwhile, the old one's finish would close the new opening.
  const close = (next: boolean) => {
    if (next) onOpenChange(true);
    else if (!busy) shut();
  };

  const save = async (bot: Bot) => {
    const at = serverOfBot(bot);
    const stance = harness && stanceFor(harness, permissionMode);
    const moved = harness && seeded.current !== null && stance !== stanceFor(harness, seeded.current);
    // Sent only when changed, and empty to take it out, as `edit_bot` reads it.
    const regrouped = (group ?? "") !== (bot.group ?? "");
    await invoke<Bot>(
      "edit_bot",
      { id: bot.id, name: name.trim(), avatar, ...(moved && { permissionMode: stance }), ...(regrouped && { group: group ?? "" }) },
      at,
    );
    await refreshBots(at);
    if (regrouped && group) trackFeature("bot_grouped");
  };

  const create = async () => {
    let bot = made;
    if (!bot) {
      // An older server would make it ungrouped and answer as if filed.
      const filed = groupsOn(server) ? group : null;
      bot = await invoke<Bot>("create_bot", { name: name.trim(), avatar, group: filed }, server);
      setMade(bot);
      await refreshBots(server);
      if (filed) trackFeature("bot_grouped");
    }
    return invoke<SessionIndexItem>(
      "start_bot",
      { id: bot.id, ...pick, permissionMode: stanceFor(pick.harness, permissionMode) },
      serverOfBot(bot),
    );
  };

  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      let chat: SessionIndexItem | undefined;
      if (editing) await save(editing);
      else chat = await create();
      shut();
      if (chat) onStarted(chat);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // A fixed seed for the picker, so the faces differ by shape and colour alone.
  const seed = "new-bot";

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-96 gap-5">
        <DialogTitle>{editing ? "Edit bot" : "New bot"}</DialogTitle>

        <BotAvatar seed={seed} avatar={avatar} animate="always" className="mx-auto size-24" />

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name your bot"
            aria-label="Bot name"
            className="text-center text-ui md:text-ui"
          />
        </form>

        <div role="radiogroup" aria-label="Shape" className="grid grid-cols-5 justify-items-center gap-2">
          {SHAPES.map((shape) => (
            <button
              key={shape.name}
              type="button"
              role="radio"
              aria-checked={avatar.shape === shape.name}
              aria-label={shape.name}
              onClick={() => setAvatar((a) => ({ ...a, shape: shape.name }))}
              className={cn(
                "flex size-12 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-muted/60",
                avatar.shape === shape.name && "bg-[var(--fill-soft,var(--muted))] hover:bg-[var(--fill-soft,var(--muted))]",
              )}
            >
              <BotAvatar seed={seed} avatar={{ shape: shape.name, hue: avatar.hue }} className="size-9" />
            </button>
          ))}
        </div>

        <div role="radiogroup" aria-label="Colour" className="flex flex-wrap justify-center gap-2.5">
          {HUES.map((colour) => (
            <button
              key={colour.hue}
              type="button"
              role="radio"
              aria-checked={avatar.hue === colour.hue}
              aria-label={colour.name}
              onClick={() => setAvatar((a) => ({ ...a, hue: colour.hue }))}
              style={{ background: swatch(colour.hue) }}
              className={cn(
                "size-7 cursor-pointer rounded-full ring-offset-2 ring-offset-popover",
                avatar.hue === colour.hue && "ring-2 ring-ring/70",
              )}
            />
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-1">
          {!editing && (
            <>
              {/* Locked from Create on: the bot lives on the server it was
                  made on, and a retry starts that one. */}
              <ServerPicker value={server} onChange={onServerChange} disabled={busy || !!made} />
              {picker}
            </>
          )}
          {harness && offersPermissionModes(harness) && (
            <PermissionSelector harness={harness} value={permissionMode} onChange={setPermissionMode} />
          )}
          {/* Locked from Create on too: a retry starts the bot already made. */}
          <GroupPicker
            value={group}
            groups={groups}
            blocked={groupsOn(home) ? null : `Update ${serverName(home)} to group its bots`}
            disabled={busy || (!editing && !!made)}
            onChange={setGroup}
          />
        </div>

        {error && <p className="text-ui text-destructive">{error}</p>}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => close(false)}>
            Cancel
          </Button>
          <Button type="button" size="sm" disabled={!name.trim() || busy} onClick={() => void submit()}>
            {editing ? "Save" : "Create"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/// Which server the bot is made on: This Mac and every remote turned on, an
/// unreachable one disabled. Draws nothing with no remote to choose from.
function ServerPicker({
  value,
  onChange,
  disabled,
}: {
  value: ServerId;
  onChange: (server: ServerId) => void;
  disabled: boolean;
}) {
  // A relayed machine leaves the list with its server's last bot task there,
  // and would take the bot with it.
  const remotes = useServers().filter((s) => s.on && !s.via);
  if (remotes.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label="Server"
          className="max-w-40 gap-1.5 px-1.5 text-ui text-muted-foreground"
        >
          <ServerFilledIcon className="size-3.5 shrink-0" />
          <span className="truncate">{serverName(value)}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto max-w-96 min-w-40">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          <DropdownMenuRadioItem value={LOCAL} className="text-ui">
            {serverName(LOCAL)}
          </DropdownMenuRadioItem>
          {remotes.map((s) => (
            <DropdownMenuRadioItem key={s.id} value={s.id} disabled={s.status !== "connected"} className="text-ui">
              <span className="truncate">{s.name}</span>
              {s.status !== "connected" && <span className="ml-auto shrink-0 pl-3 opacity-70">disconnected</span>}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
