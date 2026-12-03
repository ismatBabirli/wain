import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";

import BotAvatar from "@/components/BotAvatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { swatch } from "@/lib/botAvatar";
import { BOT_TEMPLATES, templateServer, templatesBlocked, type BotTemplate } from "@/lib/botTemplates";
import { refreshBots, useBots } from "@/lib/bots";
import { useServers } from "@/lib/servers";
import { invoke } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type { Bot } from "@/types/events";

/// New bot's two ways in (#192): the template gallery, or the blank bot's
/// dialog. Add makes the bot at once, with no form, on the server where the
/// last bot was made, and hands it back for its chat to open.
export default function NewBotChoices({
  open,
  onOpenChange,
  onScratch,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onScratch: () => void;
  onAdded: (bot: Bot) => void;
}) {
  const [gallery, setGallery] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const server = templateServer(useBots());
  useServers();
  const blocked = templatesBlocked(server);

  // Reset on opening, not on closing: a reset at close swaps the gallery for
  // the choices while the dialog is still fading out.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setGallery(false);
      setError(null);
    }
  }

  const close = () => onOpenChange(false);

  // A failed create made no bot, so its retry is another Add. The buttons stay
  // disabled while one is in flight, so a second click makes no second bot.
  const add = async (template: BotTemplate) => {
    if (adding) return;
    setAdding(template.id);
    setError(null);
    try {
      const bot = await invoke<Bot>("create_template_bot", { template: template.id }, server);
      await refreshBots(server);
      close();
      onAdded(bot);
    } catch (e) {
      setError(String(e));
    } finally {
      setAdding(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent
        dismissible={!adding}
        aria-describedby={undefined}
        className={gallery ? "max-w-[774px] gap-4" : "max-w-112 gap-3.5"}
      >
        {gallery ? (
          <TemplateGallery
            adding={adding}
            error={error}
            onAdd={(t) => void add(t)}
            onBack={() => {
              setGallery(false);
              setError(null);
            }}
          />
        ) : (
          <>
            <DialogTitle className="text-lg leading-6 font-semibold">New bot</DialogTitle>
            <Choice
              strong
              title="Browse templates"
              detail={blocked ?? "Start with a role and starter skills."}
              disabled={!!blocked}
              onClick={() => setGallery(true)}
            >
              <span className="flex shrink-0 items-center gap-[3px]">
                {BOT_TEMPLATES.map((t) => (
                  <BotAvatar key={t.id} still seed={t.id} avatar={t.avatar} className="size-[23px]" />
                ))}
              </span>
            </Choice>
            <Choice
              title="Start from scratch"
              detail="Choose a name and face for a blank bot."
              onClick={() => {
                close();
                onScratch();
              }}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/// The gallery: a card per template, in Rust's order, each with its Add.
export function TemplateGallery({
  adding,
  error,
  onAdd,
  onBack,
}: {
  /// The template whose Add is in flight, which holds every Add.
  adding: string | null;
  error: string | null;
  onAdd: (template: BotTemplate) => void;
  onBack: () => void;
}) {
  return (
    <>
      <div className="flex items-center gap-2 pr-6">
        <button
          type="button"
          aria-label="Back"
          disabled={!!adding}
          onClick={onBack}
          className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <ChevronLeft className="size-3.5" />
        </button>
        <DialogTitle className="text-lg leading-6 font-semibold">Bot templates</DialogTitle>
      </div>
      <div className="flex gap-3">
        {BOT_TEMPLATES.map((t) => (
          <div
            key={t.id}
            data-template={t.id}
            className="flex min-w-0 flex-1 flex-col gap-2.5 rounded-lg border border-border bg-(--veil-raised) p-2"
          >
            <div
              className="flex h-[122px] items-center justify-center rounded-md"
              style={{ background: panel(t.avatar.hue) }}
            >
              <BotAvatar seed={t.id} avatar={t.avatar} animate="always" className="size-21" />
            </div>
            <div className="flex flex-col gap-1 px-0.5">
              <p className="text-ui font-semibold text-foreground">{t.name}</p>
              <p className="min-h-9 text-ui text-muted-foreground">{t.blurb}</p>
            </div>
            <div className="flex justify-end px-0.5 pb-0.5">
              <Button size="sm" disabled={!!adding} aria-label={`Add ${t.name}`} onClick={() => onAdd(t)}>
                {adding === t.id ? "Adding…" : "Add"}
              </Button>
            </div>
          </div>
        ))}
      </div>
      {error && <p className="text-ui text-destructive">{error}</p>}
    </>
  );
}

/// The card's panel: its face's colour washed into the surface, so it follows
/// light, dark and every palette. 30% is the Template gallery board's three
/// panels on the dark surface.
const panel = (hue: number) => `color-mix(in srgb, ${swatch(hue)} 30%, var(--surface-card))`;

/// One of the two rows. `strong` is the one the Creation choices board lifts.
function Choice({
  title,
  detail,
  strong = false,
  disabled = false,
  onClick,
  children,
}: {
  title: string;
  detail: string;
  strong?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex cursor-pointer items-center gap-3 rounded-lg px-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:cursor-default",
        strong
          ? "h-17 bg-veil-strong shadow-[inset_0_0_0_1px_var(--ring)] disabled:bg-transparent disabled:shadow-[inset_0_0_0_1px_var(--border)]"
          : "h-14.5 border border-border hover:bg-(--veil-raised)",
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span
          className={cn(
            "text-ui",
            strong ? "font-semibold" : "font-medium",
            disabled ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {title}
        </span>
        <span className="text-ui text-muted-foreground">{detail}</span>
      </span>
      {!disabled && children}
      {!disabled && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
    </button>
  );
}
