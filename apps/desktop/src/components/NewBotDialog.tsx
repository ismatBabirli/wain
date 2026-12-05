import { useEffect, useRef, useState, type ReactNode } from "react";

import BotAvatar from "@/components/BotAvatar";
import { BotCloudChips, BotMachinePickers } from "@/components/BotCloudPickers";
import { GroupPicker } from "@/components/BotGroups";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CloudIcon } from "@/components/WainIcons";
import PermissionSelector, { offersPermissionModes } from "@/components/composer/PermissionSelector";
import { DEFAULT_AVATAR, HUES, SHAPES, swatch } from "@/lib/botAvatar";
import { trackFeature } from "@/lib/analytics";
import { botSections, groupsOn, refreshBots, serverOfBot, useBots } from "@/lib/bots";
import { sizeLabel, useBotCloudState } from "@/lib/cloud";
import { botCloudShown, cloudBotMachine, resizeCloudBot, type BotCloudPick, type CloudBotAsk } from "@/lib/cloudBots";
import { stanceFor } from "@/lib/permission";
import { resumeBoat } from "@/lib/boat";
import { serverConnected, serverName, useServers, wokenBySend } from "@/lib/servers";
import { invoke, type ServerId } from "@/lib/transport";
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
  chat,
  server,
  onServerChange,
  picker,
  pick,
  onStarted,
  onCloudStart,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing?: Bot | null;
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
  /// Create with Cloud picked (#258): the dialog closes at once and the start
  /// runs in the bot's own chat, its steps drawn there.
  onCloudStart: (ask: Omit<CloudBotAsk, "key">) => void;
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
  const cloudState = useBotCloudState();
  const offersCloud = botCloudShown(cloudState) ? cloudState : null;
  const [cloud, setCloud] = useState<BotCloudPick | null>(null);
  // An edited bot's own Cloud machine, whose size alone moves (#258).
  const machine = editing ? cloudBotMachine(home) : null;
  const machineOrg = machine && offersCloud?.orgs.find((o) => o.id === machine.org.id);
  const [size, setSize] = useState<string | null>(null);
  // A size change while the bot works restarts its machine, which is asked first.
  const [restartAsk, setRestartAsk] = useState<string | null>(null);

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
    setGroup(editing ? (editing.group ?? null) : null);
    if (editing) {
      setName(editing.name);
      setAvatar(editing.avatar ?? DEFAULT_AVATAR);
    }
    setSize(null);
  }, [open, editing, chat]);

  const shut = () => {
    onOpenChange(false);
    setName("");
    setAvatar(DEFAULT_AVATAR);
    setError(null);
    setMade(null);
    setCloud(null);
    setRestartAsk(null);
  };

  // Held open while a save or create is in flight: closed and reopened
  // meanwhile, the old one's finish would close the new opening.
  const close = (next: boolean) => {
    if (next) onOpenChange(true);
    else if (!busy) shut();
  };

  /// Restarts the bot's machine at the size picked. Busy, nothing changes and
  /// the confirm asks; `restart` is its Restart.
  const resize = async (restart: boolean): Promise<boolean> => {
    if (!machine || !size || size === machine.size) return true;
    const answer = await resizeCloudBot(machine.id, size, restart);
    if (answer.busy) {
      setRestartAsk(answer.busy);
      return false;
    }
    return true;
  };

  const save = async (bot: Bot, restart = false) => {
    const at = serverOfBot(bot);
    // A paused bot's machine is asked back first, as a send would.
    if (wokenBySend(at) && !serverConnected(at)) await resumeBoat(at);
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
    // Last: a resize restarts the machine, and nothing reaches it until it is back.
    return resize(restart);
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

  const submit = async (restart = false) => {
    if (!name.trim() || busy) return;
    if (!editing && cloud) {
      onCloudStart({
        name: name.trim(),
        avatar,
        pick: cloud,
        group,
        harness: pick.harness,
        agent: { ...pick, permissionMode: stanceFor(pick.harness, permissionMode) },
      });
      shut();
      return;
    }
    setBusy(true);
    try {
      let chat: SessionIndexItem | undefined;
      if (editing) {
        if (!(await save(editing, restart))) return;
      } else chat = await create();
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

        <div className="flex flex-col items-center gap-1">
          {/* The machine on a row of its own where it is Cloud, as drawn. */}
          {(cloud || machine) && (
            <div className="flex flex-wrap items-center justify-center gap-1">
              {editing && machine ? (
                <>
                  <span className="flex h-7 items-center gap-1.5 px-1.5 text-ui">
                    <CloudIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    Cloud
                  </span>
                  {offersCloud && machineOrg && (
                    <BotCloudChips
                      state={offersCloud}
                      pick={{ org: machineOrg, size: size ?? machine.size }}
                      onChange={(next) => setSize(next.size)}
                      disabled={busy}
                      orgLocked
                    />
                  )}
                </>
              ) : (
                <BotMachinePickers
                  state={offersCloud}
                  server={server}
                  onServerChange={onServerChange}
                  cloud={cloud}
                  onCloudChange={setCloud}
                  disabled={busy || !!made}
                />
              )}
            </div>
          )}
        <div className="flex flex-wrap items-center justify-center gap-1">
          {!editing && (
            <>
              {/* Locked from Create on: the bot lives on the server it was
                  made on, and a retry starts that one. */}
              {!cloud && (
                <BotMachinePickers
                  state={offersCloud}
                  server={server}
                  onServerChange={onServerChange}
                  cloud={cloud}
                  onCloudChange={setCloud}
                  disabled={busy || !!made}
                />
              )}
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
      <AlertDialog open={!!restartAsk} onOpenChange={(next) => !next && setRestartAsk(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{editing?.name} is working</AlertDialogTitle>
            <AlertDialogDescription>Restart its machine at {sizeLabel(size ?? "")} now?</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setRestartAsk(null);
                void submit(true);
              }}
            >
              Restart
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
