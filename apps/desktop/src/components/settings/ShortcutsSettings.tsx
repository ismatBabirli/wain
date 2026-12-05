import { useId, useRef, useState, type ReactNode } from "react";
import { RotateCcw, Search } from "lucide-react";

import { PointerIcon } from "@/components/WainIcons";
import SettingsHeaderAction from "@/components/settings/headerAction";
import SettingRow from "@/components/settings/SettingRow";
import { Note, Notes, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import ShortcutKeys, { DigitKeys } from "@/components/ShortcutKeys";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  chordFor,
  clearChord,
  holderOf,
  resetAllChords,
  resetChord,
  setChord,
  setShortcutHints,
  useShortcutHints,
  useShortcutOverrides,
} from "@/hooks/useShortcuts";
import {
  chordFromKey,
  isReserved,
  offered,
  SHORTCUT_GROUPS,
  SHORTCUTS,
  type ShortcutId,
  shortcutLabel,
} from "@/lib/shortcuts";
import {
  anyMods,
  DIGIT_CHORDS,
  type DigitChordId,
  digitSlot,
  heldMods,
  type Mods,
  modsAfterUp,
  modsFor,
  registryHolder,
  resetAllMods,
  sameMods,
  setMods,
  usableMods,
  useAnyModsOverride,
  useMods,
} from "@/lib/digitChords";
import { HAS_ISLAND, IS_MAC } from "@/lib/platform";
import { cn } from "@/lib/utils";

/// Who already answers `mods` plus one of the first `slots` digits: another
/// digit row, or the ordinary shortcut `registryHolder` would hand the key to.
function digitClash(mods: Mods, slots: number, except?: DigitChordId): string | null {
  const row = DIGIT_CHORDS.find((c) => c.id !== except && sameMods(modsFor(c.id), mods));
  if (row) return row.label;
  const by = Array.from({ length: slots }, (_, slot) => registryHolder(mods, slot)).find(
    (id) => id !== null,
  );
  return by ? shortcutLabel(by) : null;
}

/// The digit row an ordinary chord would land on. A recorded chord's `meta`
/// is ⌘ or ⌃ alike, and `useHotkey` answers both, so the keys actually
/// pressed are checked beside the accelerator they are stored as.
function digitRowFor(e: KeyboardEvent, chord: { meta: boolean; alt: boolean; shift: boolean; ctrl?: boolean }) {
  const slot = digitSlot(e.code);
  if (slot === null) return null;
  const stored = { meta: IS_MAC && chord.meta, ctrl: (!IS_MAC && chord.meta) || !!chord.ctrl, alt: chord.alt, shift: chord.shift };
  return (
    DIGIT_CHORDS.find(
      (c) =>
        slot < c.slots &&
        (sameMods(modsFor(c.id), stored) || sameMods(modsFor(c.id), heldMods(e))),
    ) ?? null
  );
}

/// One shortcut's row in its group's card: the name, and its keys at the end.
/// No tile, since the keys already say what the row is.
function KeyRow({ label, children, below }: { label: string; children: ReactNode; below?: ReactNode }) {
  return (
    <div className="flex flex-col">
      <div aria-hidden data-divider className="mx-3.5 h-px bg-hairline" />
      <div className="flex min-h-10 items-center justify-between gap-4 py-2 pr-2.5 pl-3.5">
        <span className="truncate text-ui text-foreground">{label}</span>
        <span className="flex shrink-0 items-center gap-0.5">{children}</span>
      </div>
      {below && <div className="-mt-1 flex flex-col gap-1 px-3.5 pb-2.5">{below}</div>}
    </div>
  );
}

/// One row for a modifier set bound over a run of digits.
///
/// Records modifiers alone: everything held is collected, and the set is taken
/// the moment the last key comes up, since with no digit to press there is no
/// other keystroke that could say "done".
function DigitRow({ id, label, slots }: { id: DigitChordId; label: string; slots: number }) {
  const mods = useMods(id);
  const [recording, setRecording] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const peak = useRef<Mods | null>(null);
  const fallback = DIGIT_CHORDS.find((c) => c.id === id)!.mods;
  const stop = () => {
    peak.current = null;
    setRecording(false);
  };
  // ⌘⇧3/4/5 never reach the app.
  const screenshots = IS_MAC && mods.meta && mods.shift && !mods.ctrl && !mods.alt && slots >= 3;
  return (
    <KeyRow
      label={label}
      below={
        (refused || screenshots) && (
          <>
            {refused && <p className="text-ui text-destructive">{refused}</p>}
            {screenshots && <p className="text-ui text-muted-foreground">macOS keeps ⌘ Shift 3, 4 and 5 for screenshots.</p>}
          </>
        )
      }
    >
          {!sameMods(mods, fallback) && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Reset to default"
                  onClick={() => {
                    const by = digitClash(fallback, slots, id);
                    if (by) return setRefused(`Default is used by ${by}.`);
                    setMods(id, null);
                    setRefused(null);
                  }}
                >
                  <RotateCcw />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="left">Reset to default</TooltipContent>
            </Tooltip>
          )}
          <button
            type="button"
            aria-label={recording ? `Press modifiers for ${label}` : `Change shortcut for ${label}`}
            className={cn(
              "flex h-6 cursor-pointer items-center rounded-md px-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              recording && "bg-muted",
            )}
            onClick={(e) => {
              e.currentTarget.focus();
              setRecording(true);
              setRefused(null);
            }}
            onBlur={stop}
            onKeyDown={(e) => {
              if (!recording) return;
              e.preventDefault();
              e.stopPropagation();
              if (e.key === "Escape") return stop();
              const held = heldMods(e.nativeEvent);
              const p = peak.current;
              peak.current = p
                ? { meta: p.meta || held.meta, ctrl: p.ctrl || held.ctrl, alt: p.alt || held.alt, shift: p.shift || held.shift }
                : held;
            }}
            onKeyUp={(e) => {
              const next = peak.current;
              if (!recording || !next || anyMods(modsAfterUp(e.nativeEvent))) return;
              e.preventDefault();
              e.stopPropagation();
              peak.current = null;
              // Off a Mac the OS owns Win or Super plus a digit, so those go unsuggested.
              if (!usableMods(next)) return setRefused(IS_MAC ? "Hold ⌘, ⌃ or ⌥." : "Hold Ctrl or Alt.");
              const by = digitClash(next, slots, id);
              if (by) return setRefused(`Already used by ${by}.`);
              setMods(id, next);
              setRefused(null);
              setRecording(false);
            }}
          >
            {recording ? (
              <span className="text-ui text-muted-foreground">Hold modifiers, then let go…</span>
            ) : (
              <DigitKeys id={id} />
            )}
          </button>
    </KeyRow>
  );
}

/// Every shortcut, grouped, each rebindable in place.
///
/// Click the caps and the next chord pressed is the binding; Esc backs out. A
/// chord another action already holds is refused with that action's name
/// rather than taken — two handlers firing on one press is the collision this
/// tab exists to stop, and silently unbinding the other is worse than a
/// refusal. Overlaps the app itself gates by context are one id, so they never
/// trip it.
///
/// The recorder is a button, and it stops the keystroke at itself: every
/// `useHotkey` listens on `document`, so without that the chord being recorded
/// would also fire whatever it currently means.
///
/// Remove is Backspace inside the recorder, where Reset is a button, because
/// they mean opposite things: removing leaves the action with no chord at all,
/// where resetting puts back what this build ships. Removing that quietly
/// restored the default would hand the key back to whatever the reader was
/// clearing it for — the clash is usually with something outside Wain, and the
/// default is what clashes. A cross per row was the first shape and read as
/// noise down a column of keycaps; the recorder already owns "what is this
/// key", so emptying it lives there, named in its own prompt.
export default function ShortcutsSettings({ onOpenIsland }: { onOpenIsland: () => void }) {
  const overrides = useShortcutOverrides();
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const [refused, setRefused] = useState<{ id: ShortcutId; reason: string } | null>(null);
  const digitsMoved = useAnyModsOverride();
  const anyOverride = Object.keys(overrides).length > 0 || digitsMoved;
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const matches = (label: string, group: string) =>
    !q || label.toLowerCase().includes(q) || group.toLowerCase().includes(q);
  const shown = SHORTCUT_GROUPS.map((group) => ({
    group,
    rows: SHORTCUTS.filter((s) => s.group === group && matches(s.label, group) && offered(s.id)),
    digits: DIGIT_CHORDS.filter((c) => c.group === group && matches(c.label, group)),
  })).filter((g) => g.rows.length + g.digits.length > 0);
  const islandShown = HAS_ISLAND && matches("Open Wain Island", "Wain Island");
  const hintsId = useId();
  const hints = useShortcutHints();

  return (
    <>
      <SettingsHeaderAction>
        <span className="ml-auto flex items-center gap-2">
          <span className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              // Escape empties the field first; the page's own Escape listener
              // honours `defaultPrevented`, so leaving takes a second press.
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  setQuery("");
                }
              }}
              placeholder="Search shortcuts"
              aria-label="Search shortcuts"
              spellCheck={false}
              className="h-7 w-50 pl-8 text-ui"
            />
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={!anyOverride}
            onClick={() => {
              resetAllChords();
              resetAllMods();
            }}
          >
            Reset all
          </Button>
        </span>
      </SettingsHeaderAction>
      <SettingsCard>
        <SettingRow id={hintsId} icon={<PointerIcon />} label="Show shortcut hints" description="Keys in the sidebar, tooltips and menus">
          <Switch id={hintsId} checked={hints} onCheckedChange={setShortcutHints} />
        </SettingRow>
      </SettingsCard>
      {shown.length === 0 && !islandShown && <p className="px-0.5 text-ui text-muted-foreground">No shortcut matches.</p>}
      {shown.map(({ group, rows, digits }) => (
        <SettingsSection key={group} title={group}>
          <SettingsCard>
          {rows.map(({ id, label }) => (
            <KeyRow key={id} label={label} below={refused?.id === id && <p className="text-ui text-destructive">{refused.reason}</p>}>
                  {id in overrides && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Reset to default"
                          onClick={() => {
                            const by = resetChord(id);
                            setRefused(
                              by ? { id, reason: `Default is used by ${shortcutLabel(by)}.` } : null,
                            );
                          }}
                        >
                          <RotateCcw />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="left">Reset to default</TooltipContent>
                    </Tooltip>
                  )}
                  <button
                    type="button"
                    aria-label={
                      recording === id ? `Press keys for ${label}` : `Change shortcut for ${label}`
                    }
                    className={cn(
                      // Sized to its caps, not a minimum width: centred in a
                      // fixed box, a short chord left a wider gap to the reset
                      // button beside it than a long one did.
                      "flex h-6 cursor-pointer items-center rounded-md px-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                      recording === id && "bg-muted",
                    )}
                    // Focused by hand: WebKit does not focus a button on click,
                    // so without this the keydown below never arrives and the
                    // row sits at "Press keys…" hearing nothing.
                    onClick={(e) => {
                      e.currentTarget.focus();
                      setRecording(id);
                      setRefused(null);
                    }}
                    onBlur={() => setRecording((r) => (r === id ? null : r))}
                    onKeyDown={(e) => {
                      if (recording !== id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.key === "Escape") {
                        setRefused(null);
                        return setRecording(null);
                      }
                      // Bare Backspace is never a chord (`chordFromKey` refuses
                      // it), so it is free to mean "no chord at all".
                      if (
                        (e.key === "Backspace" || e.key === "Delete") &&
                        !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
                      ) {
                        clearChord(id);
                        setRefused(null);
                        return setRecording(null);
                      }
                      const chord = chordFromKey(e);
                      if (!chord) return;
                      if (isReserved(chord))
                        return setRefused({ id, reason: "Reserved for a system shortcut." });
                      const by = holderOf(chord, id);
                      if (by) return setRefused({ id, reason: `Already used by ${shortcutLabel(by)}.` });
                      const row = digitRowFor(e.nativeEvent, chord);
                      if (row) return setRefused({ id, reason: `Already used by ${row.label}.` });
                      setChord(id, chord);
                      // Or the last refusal stays drawn under the chord that
                      // was just accepted.
                      setRefused(null);
                      setRecording(null);
                    }}
                  >
                    {recording === id ? (
                      <span className="text-ui text-muted-foreground">
                        {chordFor(id) === null ? "Press keys…" : `Press keys, ${IS_MAC ? "⌫" : "Backspace"} to remove`}
                      </span>
                    ) : chordFor(id) === null ? (
                      // `ShortcutKeys` draws nothing for an unbound id, which
                      // leaves the recorder an empty box nothing invites a click
                      // on — and no way back to a binding.
                      <span className="text-ui text-muted-foreground">Not set</span>
                    ) : (
                      <ShortcutKeys ids={[id]} />
                    )}
                  </button>
            </KeyRow>
          ))}
          {digits.map((c) => (
            <DigitRow key={c.id} id={c.id} label={c.label} slots={c.slots} />
          ))}
          </SettingsCard>
        </SettingsSection>
      ))}
      <Notes>
        <Note>Click a shortcut&apos;s keys and press new ones. Esc keeps the old ones.</Note>
        {islandShown && (
          <Note>
            {/* Off a Mac the screenshot key is fixed, so only the open key is a pick. */}
            {IS_MAC ? "Wain Island's open and screenshot keys are under" : "Wain Island's open key is under"}{" "}
            <button
              type="button"
              onClick={onOpenIsland}
              className="cursor-pointer text-foreground underline-offset-4 hover:underline"
            >
              Island
            </button>
            .
          </Note>
        )}
      </Notes>
    </>
  );
}
