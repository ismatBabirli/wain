import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronLeft, Minus, Plus, RotateCcw } from "lucide-react";

import { openUrl } from "@tauri-apps/plugin-opener";

import AppIcon from "@/components/AppIcon";
import type { PanelSide } from "@/components/RightPanel";
import ThemeSwatches, { useRovingGroup } from "@/components/ThemeSwatches";
import ChangelogSettings from "@/components/settings/ChangelogSettings";
import {
  AgentsIcon,
  AppearanceIcon,
  BellIcon,
  CameraIcon,
  CardsIcon,
  ChangelogIcon,
  CloudIcon,
  ClockIcon,
  CompassIcon,
  ComposerIcon,
  CopyIcon,
  CloseIcon,
  CursorIcon,
  DrawerIcon,
  FontIcon,
  FontSizeIcon,
  HideIcon,
  PasteIcon,
  ScrollbackIcon,
  TerminalIcon,
  CupIcon,
  DownloadIcon,
  FeedbackIcon,
  FlaskIcon,
  FolderIcon,
  InfoIcon,
  IntegrationsIcon,
  IslandIcon,
  IssueIcon,
  KeyboardIcon,
  MicrophoneIcon,
  PaletteIcon,
  PointerIcon,
  ServersIcon,
  ShieldIcon,
  SidePanelIcon,
  SparkleIcon,
  SpacesIcon,
  StarIcon,
  VaultIcon,
  ZoomIcon,
} from "@/components/WainIcons";
import { CancelOrConfirm } from "@/components/settings/InRowConfirm";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import Spinner from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCloudOrgs } from "@/hooks/useCloudOrgs";
import type { useIntegrations } from "@/hooks/useIntegrations";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { chordFor, useShortcutOverrides } from "@/hooks/useShortcuts";
import { useTheme } from "@/hooks/useTheme";
import { type ManualCheck, updateFailure } from "@/hooks/useUpdater";
import { downloadChromium, removeChromium, useChromium } from "@/lib/browser";
import { BREAK_CARDS } from "@/components/breakScenes";
import { BREAK_INTERVALS, setBreakDue, setBreakSettings, useBreakSettings } from "@/lib/breaks";
import { chromiumBusy, chromiumPercent, describeChromium } from "@/lib/chromium";
import {
  cachedApps,
  fileOpenerChoices,
  load,
  OPEN_FILE_KEY,
  pickFileOpener,
} from "@/lib/openWith";
import AccountCard from "@/components/settings/AccountCard";
import AccountsSettings from "@/components/settings/AccountsSettings";
import AppShell from "@/components/layout/AppShell";
import WindowControls from "@/components/layout/WindowControls";
import SettingsHeaderAction, { type SettingsHeading, SettingsHeaderSlot, SettingsHeadingSlot } from "@/components/settings/headerAction";
import CloudSettings from "@/components/settings/CloudSettings";
import ServersSettings from "@/components/settings/ServersSettings";
import SecretsSettings from "@/components/settings/SecretsSettings";
import HandoffSettings from "@/components/settings/HandoffSettings";
import SettingRow from "@/components/settings/SettingRow";
import NotificationsSettings from "@/components/settings/NotificationsSettings";
import PrivacySettings from "@/components/settings/PrivacySettings";
import { CardRow, IconTile, Note, Notes, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { version as APP_VERSION } from "../../src-tauri/tauri.conf.json";
import ShortcutsSettings from "@/components/settings/ShortcutsSettings";
import SpacesSettings from "@/components/settings/SpacesSettings";
import TranscriptionSettings from "@/components/settings/TranscriptionSettings";
import { useTranscriptionSettings } from "@/hooks/useTranscription";
import { IS_LINUX, IS_MAC, IS_WINDOWS, MACHINE } from "@/lib/platform";
import { formatChord, type ShortcutId } from "@/lib/shortcuts";
import { cloudListed } from "@/lib/cloudGithub";
import { listedSettingsTabs, shownSettingsTab, type SettingsTab } from "@/lib/settingsTabs";
import { applyIsland, ISLAND_ENABLED, ISLAND_KEY, ISLAND_KEYS, type IslandKey } from "@/lib/island";
import { captureCaps, captureFrom, decodeCapture, DEFAULT_CAPTURE, encodeCapture } from "@/lib/islandCapture";
import { useWindowFocused } from "@/lib/focus";
import { invoke } from "@/lib/transport";
import { hasLightMode, modeFor, THEMES, type ThemeMode } from "@/lib/theme";
import { stepZoom, useZoom } from "@/lib/zoom";
import {
  FONT_STEPS,
  SCROLLBACK_OPTIONS,
  setTerminalSettings,
  type TerminalSettings,
  useTerminalSettings,
} from "@/lib/terminalUi";
import { cn } from "@/lib/utils";
import type {
  ExternalApp,
  Project,
  SessionIndexItem,
  UpdateChannel,
  UpdateStatus,
} from "@/types/events";

const REPO_URL = "https://github.com/ismatbabirli/wain";
const ISSUES_URL = `${REPO_URL}/issues/new`;

/// The app's preferences, such as they are.
///
/// A page taking the whole window, drawn by `App` in place of the shell, which
/// it hides rather than unmounts so every transcript is where it was left.
///
/// Mounted in `App` rather than beside the gear that opens it: the sidebar
/// unmounts when it collapses, and a page living there would take the ⌘,
/// shortcut with it. Mounted while closed too, and drawing nothing, because
/// the transcription hook's download listener has to outlive the page.
export default function SettingsPage({
  open,
  onClose,
  initialTab,
  projects,
  spaces,
  startNamingSpace,
  onSetProjectSpace,
  onRemoveProject,
  onCreateSpace,
  onRenameSpace,
  onRemoveSpace,
  onMoveSpace,
  onMoveProject,
  panelInNewTasks,
  onPanelInNewTasksChange,
  autoHidePanel,
  onAutoHidePanelChange,
  panelSide,
  onPanelSideChange,
  integrations,
  updateStatus,
  updateManual,
  updateBlocked,
  onCheckUpdates,
  onInstallUpdate,
  updateChannel,
  onUpdateChannelChange,
  cwd,
  sessionItems,
}: {
  open: boolean;
  onClose: () => void;
  /// Which tab to open on. The composer's mic button sends the reader straight
  /// to Transcription when no model is downloaded, which is the whole reason
  /// this is a prop rather than internal state.
  initialTab: SettingsTab;
  /// Every attached project, not the active space's — this is where one is
  /// filed into a space, so a narrowed list would hide the rows to move.
  projects: Project[];
  spaces: string[];
  /// Opens the Spaces tab with its new-space field already up, which is where
  /// the sidebar's own "New space" lands.
  startNamingSpace?: boolean;
  onSetProjectSpace: (path: string, space: string | null) => void;
  onRemoveProject: (path: string) => void;
  onCreateSpace: (name: string) => void;
  onRenameSpace: (from: string, to: string) => void;
  onRemoveSpace: (name: string) => void;
  onMoveSpace: (name: string, delta: number) => void;
  onMoveProject: (path: string, delta: number) => void;
  /// Owned by `App` like the two below: it is what opens a new session's pane.
  panelInNewTasks: boolean;
  onPanelInNewTasksChange: (shown: boolean) => void;
  /// Owned by `App` for the reason the update channel is: the effect that acts
  /// on this lives there, and a second `useLocalStorage` copy here would write
  /// a value that effect never sees.
  autoHidePanel: boolean;
  onAutoHidePanelChange: (next: boolean) => void;
  panelSide: PanelSide;
  onPanelSideChange: (next: PanelSide) => void;
  /// Owned by `App`, because the issues page and the composer read it too.
  integrations: ReturnType<typeof useIntegrations>;
  /// The updater's state, owned by `App` — the sidebar's own `UpdateRow` draws
  /// the same fields, and a second copy of the hook would run its own check.
  updateStatus: UpdateStatus | null;
  updateManual: ManualCheck;
  /// A turn is in flight somewhere, so installing would kill a child mid-turn.
  updateBlocked: boolean;
  onCheckUpdates: () => void;
  onInstallUpdate: () => void;
  /// Owned by `useUpdater`, for the reason its own doc comment gives: a second
  /// `useLocalStorage` here would write a value the checking effect never sees.
  updateChannel: UpdateChannel;
  onUpdateChannelChange: (next: UpdateChannel) => void;
  /// Where the Accounts tab asks its questions: every probe runs here and the
  /// login terminal opens here, since a CLI resolves its own config against the
  /// directory it is started in.
  cwd: string;
  /// Names the chats on Notifications' list.
  sessionItems: SessionIndexItem[];
}) {
  const transcription = useTranscriptionSettings(open);
  const cloud = useCloudOrgs(open);

  if (!open) return null;

  return (
    <SettingsTabs initialTab={initialTab} cloud={cloudListed(cloud.orgs)} onClose={onClose}>
      {(goTo) => ({
        appearance: (
          <>
            <Section title="Theme">
              <ThemeRow />
              <ModeRow />
            </Section>
            <Section title="Size">
              <ZoomRow />
            </Section>
            <Section title="Layout">
              <AutoHideRow
                label="Auto-hide side panel outside Chat"
                checked={autoHidePanel}
                onChange={onAutoHidePanelChange}
              />
              <PanelSideRow value={panelSide} onChange={onPanelSideChange} />
              <NewTasksPanelRow shown={panelInNewTasks} onChange={onPanelInNewTasksChange} />
            </Section>
            <AppearanceNotes />
          </>
        ),
        composer: <HandoffSettings />,
        terminal: <TerminalRows />,
        breaks: <BreakRows />,
        privacy: <PrivacySettings />,
        shortcuts: <ShortcutsSettings onOpenIsland={() => goTo("island")} />,
        notifications: <NotificationsSettings items={sessionItems} />,
        island: <IslandSettings />,
        spaces: (
          <SpacesSettings
            projects={projects}
            spaces={spaces}
            startNaming={startNamingSpace}
            onSetProjectSpace={onSetProjectSpace}
            onRemoveProject={onRemoveProject}
            onCreateSpace={onCreateSpace}
            onRenameSpace={onRenameSpace}
            onRemoveSpace={onRemoveSpace}
            onMoveSpace={onMoveSpace}
            onMoveProject={onMoveProject}
          />
        ),
        servers: <ServersSettings />,
        cloud: cloud.orgs && <CloudSettings orgs={cloud.orgs} onRefresh={cloud.refresh} />,
        accounts: <AccountsSettings cwd={cwd} />,
        secrets: <SecretsSettings />,
        transcription: (
          <TranscriptionSettings t={transcription} />
        ),
        integrations: (
          <>
            <Section>
              <OpenFilesRow />
              <BrowserRow />
              {/* Draws nothing until something is connected: connecting
                  happens on the issues page. */}
              <IssueTrackerRow {...integrations} />
            </Section>
            <Notes>
              <Note>Markdown opens in the panel instead, and {IS_MAC ? "Finder" : "the file manager"} selects a file rather than opening it.</Note>
              <Note>Removing the browser gives back its 300 MB. Chromium downloads again the next time Wain starts.</Note>
              {integrations.integrations?.linear && <Note>Disconnecting forgets the key. Sessions keep the issues they are tagged with.</Note>}
            </Notes>
          </>
        ),
        about: (
          <>
            <Section>
              <UpdatesRow
                channel={updateChannel}
                status={updateStatus}
                manual={updateManual}
                blocked={updateBlocked}
                onCheck={onCheckUpdates}
                onInstall={onInstallUpdate}
              />
              <BetaUpdatesRow
                channel={updateChannel}
                onChange={onUpdateChannelChange}
              />
              <SettingRow id="changelog" icon={<SparkleIcon />} label="What's new" description="What changed in each version">
                <Button id="changelog" variant="secondary" size="sm" onClick={() => goTo("changelog")}>
                  View changelog
                </Button>
              </SettingRow>
            </Section>
            <Section>
              <SettingRow
                id="support"
                icon={<StarIcon />}
                label="Support"
                description="Wain is free and open source. Starring the repo helps other people find it."
              >
                <Button id="support" variant="secondary" size="sm" onClick={() => void openUrl(REPO_URL)}>
                  Star on GitHub
                </Button>
              </SettingRow>
              <SettingRow
                id="feedback"
                icon={<FeedbackIcon />}
                label="Feedback"
                description="Found a bug or want something? Open an issue on GitHub, or send a PR."
              >
                <Button id="feedback" variant="secondary" size="sm" onClick={() => void openUrl(ISSUES_URL)}>
                  Open an issue
                </Button>
              </SettingRow>
            </Section>
          </>
        ),
        changelog: <ChangelogSettings channel={updateChannel} />,
      })}
    </SettingsTabs>
  );
}

/// A shortcut's chord as one string, "⌘⌥T", or null while it is unbound.
function keys(id: ShortcutId): string | null {
  const chord = chordFor(id);
  return chord && formatChord(chord).join(IS_MAC ? "" : "+");
}

/// The page's chords, said once under its cards rather than on every row.
/// Each clause goes with its chord, so an unbound one is never named.
function AppearanceNotes() {
  useShortcutOverrides();
  const [theme, mode, zin, zout, zreset, side] = (
    ["theme.next", "mode.toggle", "zoom.in", "zoom.out", "zoom.reset", "panel.side"] as const
  ).map(keys);
  const pickers = [theme && `${theme} moves to the next theme`, mode && `${mode} switches light and dark`].filter(Boolean).join(" and ");
  const zoom = [zin && zout && `${zin} and ${zout} zoom`, zreset && `${zreset} resets`].filter(Boolean).join(", ");
  const first = [pickers, zoom].filter(Boolean).map((t) => `${t}.`).join(" ");
  return (
    <Notes>
      {first && <Note>{first}</Note>}
      <Note>
        Zoom makes text and everything else larger or smaller.
        {side && ` ${side} moves the Changes and PR panel to the other side.`}
      </Note>
    </Notes>
  );
}

/// Zoom's own buttons, beside the chords that do the same.
function ZoomRow() {
  const zoom = useZoom();
  return (
    <SettingRow id="zoom" icon={<ZoomIcon />} label="Zoom" description={`${Math.round(zoom * 100)}%`}>
      <span className="flex items-center gap-1.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="secondary" size="icon-sm" aria-label="Zoom out" disabled={zoom <= 0.5} onClick={() => stepZoom(-1)}>
              <Minus />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Zoom out</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button id="zoom" variant="secondary" size="icon-sm" aria-label="Zoom in" disabled={zoom >= 3} onClick={() => stepZoom(1)}>
              <Plus />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Zoom in</TooltipContent>
        </Tooltip>
        <Button variant="secondary" size="sm" disabled={zoom === 1} onClick={() => stepZoom(0)}>
          Reset
        </Button>
      </span>
    </SettingRow>
  );
}

/// The palette, picked by looking at it — the swatches are [ThemeSwatches],
/// under the row's title rather than beside it.
///
/// [ThemeSwatches]: ./ThemeSwatches.tsx
function ThemeRow() {
  const id = useId();
  const { theme } = useTheme();
  return (
    <SettingRow
      id={id}
      asGroup
      stacked
      icon={<PaletteIcon />}
      label="Theme"
      description={THEMES.find((t) => t.id === theme)?.label}
    >
      <ThemeSwatches labelledBy={id} />
    </SettingRow>
  );
}

/// Which app a filename in the transcript opens in.
///
/// Finder is the default and the fallback, and it *reveals* rather than opens —
/// which is also what the link did before this setting existed, so an
/// uninstalled editor or a launch that fails costs the preference and never the
/// click. The menu offers editors and Finder only: a terminal is in the panel
/// button's list because it can be handed a directory, and handing it one file
/// answers nothing.
///
/// Drawn disabled rather than hidden wherever it cannot apply, since the
/// sentence underneath is then the only place the reason can be said. Off macOS
/// there is no detection at all; on macOS with no editor installed there is a
/// list of one, which is a menu that cannot change anything.
function OpenFilesRow() {
  const id = useId();
  const [stored, setStored] = useLocalStorage<string | null>(OPEN_FILE_KEY, null);
  // `null` until the first read lands, so an empty list can still mean "this
  // machine has nothing" rather than "nobody has asked yet".
  const [apps, setApps] = useState<ExternalApp[] | null>(() => {
    const warm = cachedApps();
    return warm.length ? warm : null;
  });

  /// Asks again, on mount and whenever the menu opens — an editor installed
  /// while Wain was running is otherwise absent until a restart, and the menu
  /// opening is the one moment the list has to be current.
  const refresh = useCallback(() => {
    void load().then(setApps);
  }, []);

  useEffect(refresh, [refresh]);

  const choices = fileOpenerChoices(apps ?? []);
  const pick = pickFileOpener(apps ?? [], stored);
  const editors = choices.filter((app) => app.kind === "editor");
  // Finder on a Mac; off it, whichever file manager the scan listed.
  const files = choices.find((app) => app.kind === "files")?.name ?? (IS_MAC ? "Finder" : "the file manager");

  const unavailable = !IS_MAC && !IS_LINUX && !IS_WINDOWS
    ? "Opening a file in another app needs macOS, Linux or Windows for now."
    : apps !== null && editors.length === 0
      ? `No editor Wain knows about is installed, so filenames open in ${files}.`
      : null;

  return (
    <SettingRow
      id={id}
      icon={<FolderIcon />}
      label="Open files with"
      description={unavailable ?? "Where a filename in the chat opens"}
    >
      {/* Opening the menu re-reads the list — see `refresh`. */}
      <DropdownMenu onOpenChange={(open) => open && refresh()}>
        <DropdownMenuTrigger asChild>
          <Button
            id={id}
            variant="outline"
            size="sm"
            // `apps === null` is the read not having landed. Disabled rather
            // than drawn from a guess — either guess is wrong for somebody.
            disabled={apps === null || unavailable !== null}
            className="justify-between font-normal"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              {pick && <AppIcon app={pick} className="size-4" />}
              {/* "None" rather than "Finder" where nothing was detected: off
                  macOS the reveal is some other file manager, and naming
                  Finder there would be a control lying about what it does. */}
              <span className="truncate">{pick?.name ?? "None"}</span>
            </span>
            <ChevronDown className="size-3 shrink-0 opacity-60" />
          </Button>
        </DropdownMenuTrigger>

        {/* Aligned to the end because the control sits at the page's right
            edge, where a start-aligned menu opens past it.

            Sized to the longest app name, floored at the trigger's own width.
            The default is the other way round — `w-(--radix-…-trigger-width)`
            pins the menu *to* the trigger — which is right for a control that
            fills its row and wrong for one that has shrunk to a single app
            name, where it made the menu narrower than its own items. */}
        <DropdownMenuContent
          align="end"
          className="w-auto min-w-(--radix-dropdown-menu-trigger-width)"
        >
          {choices.map((app, i) => (
            <Fragment key={app.path}>
              {/* An inset dotted rule between the editors and Finder,
                  `PickerMenu`'s own idiom and the same one the panel's split
                  button uses. Finder is a different kind of answer, and a flat
                  list of both reads as one. */}
              {i > 0 && choices[i - 1].kind !== app.kind && (
                <DropdownMenuSeparator className="mx-2 my-1 h-0 border-t border-dotted border-border/80 bg-transparent" />
              )}
              <DropdownMenuItem
                onSelect={() => setStored(app.path)}
                className="cursor-pointer"
              >
                <AppIcon app={app} className="size-4" />
                <span className="flex-1 truncate">{app.name}</span>
                {app.path === pick?.path && <Check className="size-3.5 shrink-0" />}
              </DropdownMenuItem>
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingRow>
  );
}

/// Set *and* order, so a mode added later is one entry. System leads because it is
/// the answer for anyone who has already told their OS once.
const MODES: { id: ThemeMode; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

/// Three segments rather than a switch, because there are three answers.
///
/// A switch can only ask light-or-dark, which leaves `system` — the one most people
/// want, and the only one that keeps following the OS after it is set — reachable
/// from nowhere. Driven off `mode` as *chosen*, never `resolvedMode`: the whole point
/// of System is that it reads Dark today and Light tonight, and a control drawn from
/// what is on screen would show Dark and lose the distinction.
///
/// On a dark-only theme the whole group gives way to a sentence saying so, rather
/// than dropping its light segments. Two segments where there were three reads as the control being broken,
/// and it would still be lying — `system` is not offerable either, since the OS can
/// resolve it to light.
function ModeRow() {
  const id = useId();
  const { theme, mode: chosen, setMode } = useTheme();
  const available = hasLightMode(theme);
  // What is drawn: a dark-only theme shows Dark selected, while the reader's own
  // mode waits in the store for the next theme that can use it.
  const mode = modeFor(theme, chosen);

  return (
    <SettingRow
      id={id}
      asGroup
      icon={<AppearanceIcon />}
      label="Mode"
      // On a dark-only theme the control gives way to the one fact, rather than
      // three disabled segments under a sentence explaining them.
      description={!available ? "This theme is dark only." : MODE_DETAIL[mode]}
    >
      {available && (
        <SegmentedRadio options={MODES} value={mode} onPick={setMode} labelledBy={id} />
      )}
    </SettingRow>
  );
}

const MODE_DETAIL: Record<ThemeMode, string> = {
  system: `Follows this ${MACHINE}`,
  light: "Always light",
  dark: "Always dark",
};

/// Track and thumb, the way a segmented control reads everywhere: the selected
/// one is a raised card sitting *in* a recessed rail, so the group says "one of
/// these" before any label is read. Shared so every pick on this page has one
/// radius and one rail.
function SegmentedRadio<T extends string>({
  options,
  value,
  onPick,
  labelledBy,
}: {
  options: readonly { id: T; label: string }[];
  value: T;
  onPick: (next: T) => void;
  labelledBy: string;
}) {
  const index = options.findIndex((o) => o.id === value);
  const { refs, onKeyDown } = useRovingGroup(options.length, index, (next) =>
    onPick(options[next].id),
  );

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
      className="inline-flex w-fit gap-0.5 rounded-md bg-(--fill-soft,var(--muted)) p-0.5"
    >
      {options.map(({ id, label }, i) => (
        <button
          key={id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={value === id}
          tabIndex={value === id ? 0 : -1}
          onClick={() => onPick(id)}
          className={cn(
            "flex h-6 cursor-pointer items-center rounded-sm px-2.5 text-ui leading-4 transition-colors",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            value === id
              ? "bg-card font-medium text-foreground ring-1 ring-hairline dark:bg-veil-strong"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/// Which manifest updates come from.
///
/// A button that arms a confirm, the disconnect row's shape exactly — and not a
/// switch, which was the first draft. The change wants confirming, because it
/// makes the app start downloading a different build on its own; a switch that
/// must be confirmed cannot move on click, and a switch that does not move
/// reads as broken. A button carries the ask honestly: its label names the act
/// (Turn on / Turn off), which also says which channel is live.
///
/// Sits in About because that tab is where the app talks about itself, beside
/// the row saying which build you are running.
///
/// The description is one line, and deliberately not the mechanism. An earlier
/// draft spent a second sentence on the fact that switching back is not a
/// downgrade — true, and nobody asked: the reader wants to know what they get,
/// not how the updater compares versions. `useUpdater`'s own comments hold
/// that. It also stays put while the confirm is up.
function BetaUpdatesRow({
  channel,
  onChange,
}: {
  channel: UpdateChannel;
  onChange: (next: UpdateChannel) => void;
}) {
  const id = useId();
  /// The channel the reader is about to move to, or null at rest. Resets with
  /// the page, since the tab bodies are switched rather than hidden.
  const [confirming, setConfirming] = useState<UpdateChannel | null>(null);

  // The button only arms the confirm, whose question takes its place at once.
  const beta = channel === "beta";
  return (
    <SettingRow
      id={id}
      icon={<FlaskIcon />}
      label="Beta updates"
      description={
        confirming
          ? confirming === "beta"
            ? "New versions arrive before they're fully tested."
            : "Back to stable releases."
          : beta
            ? "You get new versions early, before they're fully tested."
            : "Get new versions early, before they're fully tested."
      }
    >
      {confirming ? (
        <CancelOrConfirm
          verb={confirming === "beta" ? "Join" : "Leave"}
          destructive={false}
          autoFocus
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            onChange(confirming);
            setConfirming(null);
          }}
        />
      ) : (
        <Button id={id} variant="secondary" size="sm" onClick={() => setConfirming(beta ? "stable" : "beta")}>
          {beta ? "Leave beta" : "Join beta"}
        </Button>
      )}
    </SettingRow>
  );
}

/// Check for updates, and install one that has already downloaded.
///
/// The same answer the menu item gives, in a place a collapsed sidebar cannot
/// take away — `UpdateRow` lives inside `<aside>`, so "Check for Updates…" had
/// nowhere to report to while the sidebar was shut.
///
/// **One button, and its label is the whole state.** Checking, up to date,
/// downloading and ready are four answers to one question, so a sentence under
/// the row would say a second time what the label already says — and the label
/// is where the reader is looking, having just pressed it. The verdicts retire
/// themselves after a few seconds, so the button settles back to the offer.
///
/// It draws whatever the updater is doing rather than only what this button
/// started: a background check that already found something leaves the row
/// offering the restart, which is the more useful of the two answers. A blocked
/// install takes `UpdateRow`'s treatment exactly — `aria-disabled` and a
/// tooltip, never `disabled`, which fires no pointer events to open one.
function UpdatesRow({
  channel,
  status,
  manual,
  blocked,
  onCheck,
  onInstall,
}: {
  channel: UpdateChannel;
  status: UpdateStatus | null;
  manual: ManualCheck;
  blocked: boolean;
  onCheck: () => void;
  onInstall: () => void;
}) {
  const id = useId();
  const ready = status?.state === "ready";
  const downloading = status?.state === "downloading";

  const label = ready
    ? `Restart to update (v${status.version})`
    : downloading
      ? `Downloading${status.percent === null ? "…" : ` ${status.percent}%`}`
      : manual === "checking"
        ? "Checking…"
        : manual === "up_to_date"
          ? "Up to date"
          : manual === "failed"
            ? "Couldn't check"
            : "Check for updates";

  const button = (
    <Button
      id={id}
      variant="secondary"
      size="sm"
      // Only the install has a reason worth a tooltip, so only it gives up
      // `disabled` for the aria form. A download in flight is its own answer,
      // and the hook's in-flight guard would refuse a second check anyway.
      aria-disabled={ready && blocked}
      disabled={!ready && (manual === "checking" || downloading)}
      onClick={() => {
        if (!ready) return onCheck();
        if (!blocked) onInstall();
      }}
      className="aria-disabled:cursor-default aria-disabled:opacity-50"
    >
      {manual === "checking" && !ready && <Spinner className="size-3.5" />}
      {label}
    </Button>
  );

  // The same sentence the sidebar row draws, since this page covers it — a
  // reader who pressed the button here would otherwise get no answer at all.
  return (
    <SettingRow
      id={id}
      icon={<DownloadIcon />}
      label={`Wain ${APP_VERSION}`}
      description={
        updateFailure(manual) ??
        (ready
          ? `${status.version} is ready to install`
          : manual === "up_to_date"
            ? "Up to date"
            : channel === "beta"
              ? "On beta releases"
              : "On stable releases")
      }
    >
      {ready && blocked ? (
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent side="top">
            Waiting for the running turn to finish.
          </TooltipContent>
        </Tooltip>
      ) : (
        button
      )}
    </SettingRow>
  );
}

/// Whether the Browser view takes a pane of chrome with it. Appearance rather
/// than Integrations: the setting is about what the window does with its own
/// chrome, not about the browser.
function AutoHideRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const id = useId();

  return (
    <SettingRow
      id={id}
      icon={<SidePanelIcon />}
      label={label}
      description={checked ? "On" : "Off"}
    >
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </SettingRow>
  );
}

const BREAK_OPTIONS = BREAK_INTERVALS.map((m, i) => ({
  id: String(m),
  label: i === BREAK_INTERVALS.length - 1 ? `${m} min` : String(m),
}));

/// The hourly break reminder: whether it runs, how often, which cards it can
/// show, and a way to see it without waiting the interval out.
export function BreakRows() {
  const switchId = useId();
  const everyId = useId();
  const settings = useBreakSettings();
  const onCount = BREAK_CARDS.filter((c) => !settings.off.includes(c.name)).length;

  return (
    <>
      <SettingsHeaderAction>
        <Button variant="secondary" size="sm" className="ml-auto" onClick={() => setBreakDue(true)}>
          Preview
        </Button>
      </SettingsHeaderAction>
      <Section>
        <SettingRow id={switchId} icon={<ClockIcon />} label="Break reminders" description="Asks you to get up, walk and stretch">
          <Switch
            id={switchId}
            checked={settings.on}
            onCheckedChange={(on) => setBreakSettings({ ...settings, on })}
          />
        </SettingRow>
        <SettingRow id={everyId} asGroup icon={<ClockIcon />} label="Remind every" description={`${settings.minutes} minutes`}>
          <SegmentedRadio
            options={BREAK_OPTIONS}
            value={String(settings.minutes)}
            onPick={(m) => setBreakSettings({ ...settings, minutes: Number(m) })}
            labelledBy={everyId}
          />
        </SettingRow>
      </Section>
      <Section title="Cards">
        {BREAK_CARDS.map(({ name }) => {
          const on = !settings.off.includes(name);
          return (
            <SettingRow key={name} id={`break-${name}`} icon={<CardsIcon />} label={name} description={on ? "On" : "Off"} dim={!on}>
              <Switch
                id={`break-${name}`}
                checked={on}
                // The last card on stays on, or a break would have nothing to show.
                disabled={on && onCount === 1}
                onCheckedChange={(next) =>
                  setBreakSettings({
                    ...settings,
                    off: next ? settings.off.filter((n) => n !== name) : [...settings.off, name],
                  })
                }
              />
            </SettingRow>
          );
        })}
      </Section>
      <Notes>
        <Note>Each break picks one card at random. The last card that is on stays on.</Note>
        <Note>Preview shows a break now, without waiting for the timer.</Note>
      </Notes>
    </>
  );
}

const TERMINAL_PLACES = [
  { id: "tab", label: "Tab" },
  { id: "drawer", label: "Drawer under the chat" },
] as const;
const TERMINAL_FONTS = [
  { id: "wain", label: "Wain's code font", detail: "Geist Mono, the font Wain shows code in" },
  { id: "system", label: "System monospace", detail: "Your system's own monospace font" },
] as const;
const TERMINAL_CURSORS = [
  { id: "block", label: "Block" },
  { id: "bar", label: "Bar" },
  { id: "underline", label: "Underline" },
] as const;
const COPY_KEYS = IS_MAC ? "⌘C" : "Ctrl+Shift+C";

/// Settings → Terminal: where a new one opens, how it draws, and the three
/// questions that keep a stray close or paste from costing anything.
function TerminalRows() {
  const id = useId();
  const ids = {
    place: `${id}place`,
    font: `${id}font`,
    size: `${id}size`,
    cursor: `${id}cursor`,
    blink: `${id}blink`,
    scroll: `${id}scroll`,
    copy: `${id}copy`,
    close: `${id}close`,
    paste: `${id}paste`,
    secrets: `${id}secrets`,
  };
  const t = useTerminalSettings();
  const set = (next: Partial<TerminalSettings>) => setTerminalSettings({ ...t, ...next });
  useShortcutOverrides();
  const open = keys("terminal.toggle");
  const font = TERMINAL_FONTS.find((f) => f.id === t.font) ?? TERMINAL_FONTS[0];
  const size =
    t.fontStep === 0 ? "Follows Wain's zoom" : `${Math.abs(t.fontStep)} ${t.fontStep > 0 ? "larger" : "smaller"} than Wain's zoom`;

  return (
    <>
      <Section title="Where">
        <SettingRow
          id={ids.place}
          asGroup
          icon={<DrawerIcon />}
          label="Open terminals in"
          description={`Where ${open ? `${open} puts` : "Wain opens"} a new terminal. Each one can move later.`}
        >
          <SegmentedRadio options={TERMINAL_PLACES} value={t.place} onPick={(place) => set({ place })} labelledBy={ids.place} />
        </SettingRow>
      </Section>
      <Section title="Text">
        <SettingRow id={ids.font} icon={<FontIcon />} label="Font" description={font.detail}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button id={ids.font} type="button" size="sm" variant="outline" className="justify-between">
                {font.label}
                <ChevronDown className="size-3 shrink-0 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={t.font} onValueChange={(next) => set({ font: next as TerminalSettings["font"] })}>
                {TERMINAL_FONTS.map((f) => (
                  <DropdownMenuRadioItem key={f.id} value={f.id}>
                    {f.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>
        <SettingRow id={ids.size} icon={<FontSizeIcon />} label="Font size" description={size}>
          <span className="flex items-center gap-1.5">
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label="Smaller"
              disabled={t.fontStep <= FONT_STEPS.min}
              onClick={() => set({ fontStep: t.fontStep - 1 })}
            >
              <Minus />
            </Button>
            <Button
              id={ids.size}
              variant="secondary"
              size="icon-sm"
              aria-label="Larger"
              disabled={t.fontStep >= FONT_STEPS.max}
              onClick={() => set({ fontStep: t.fontStep + 1 })}
            >
              <Plus />
            </Button>
          </span>
        </SettingRow>
        <SettingRow id={ids.cursor} asGroup icon={<CursorIcon />} label="Cursor" description="The agent's cursor is drawn hollow">
          <SegmentedRadio options={TERMINAL_CURSORS} value={t.cursor} onPick={(cursor) => set({ cursor })} labelledBy={ids.cursor} />
          <span className="flex items-center gap-2">
            <label htmlFor={ids.blink} className="text-ui text-muted-foreground">
              Blink
            </label>
            <Switch id={ids.blink} checked={t.blink} onCheckedChange={(blink) => set({ blink })} />
          </span>
        </SettingRow>
      </Section>
      <Section title="Output">
        <SettingRow id={ids.scroll} icon={<ScrollbackIcon />} label="Scrollback" description="Lines each terminal keeps above the screen">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button id={ids.scroll} type="button" size="sm" variant="outline" className="justify-between">
                {t.scrollback.toLocaleString("en-US")} lines
                <ChevronDown className="size-3 shrink-0 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={String(t.scrollback)} onValueChange={(next) => set({ scrollback: Number(next) })}>
                {SCROLLBACK_OPTIONS.map((n) => (
                  <DropdownMenuRadioItem key={n} value={String(n)}>
                    {n.toLocaleString("en-US")} lines
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>
        <SettingRow
          id={ids.copy}
          icon={<CopyIcon />}
          label="Copy on select"
          description={t.copyOnSelect ? "On. Selecting text copies it." : `Off. ${COPY_KEYS} copies what you selected.`}
        >
          <Switch id={ids.copy} checked={t.copyOnSelect} onCheckedChange={(copyOnSelect) => set({ copyOnSelect })} />
        </SettingRow>
      </Section>
      <Section title="Safety">
        <SettingRow
          id={ids.close}
          icon={<CloseIcon />}
          label="Ask before closing a running terminal"
          description={t.askOnClose ? "Keep it running or end it" : "Off. Closing a terminal ends what runs in it."}
        >
          <Switch id={ids.close} checked={t.askOnClose} onCheckedChange={(askOnClose) => set({ askOnClose })} />
        </SettingRow>
        <SettingRow
          id={ids.paste}
          icon={<PasteIcon />}
          label="Warn before pasting several lines"
          description={t.warnPaste ? "Each line runs as its own command" : "Off. A paste goes in at once."}
        >
          <Switch id={ids.paste} checked={t.warnPaste} onCheckedChange={(warnPaste) => set({ warnPaste })} />
        </SettingRow>
        <SettingRow
          id={ids.secrets}
          icon={<HideIcon />}
          label="Hide secrets on screen"
          description={t.hideSecrets ? "On. Tokens and keys in the output are covered." : "Off. On covers tokens and keys in the output."}
        >
          <Switch id={ids.secrets} checked={t.hideSecrets} onCheckedChange={(hideSecrets) => set({ hideSecrets })} />
        </SettingRow>
      </Section>
      <Notes>
        <Note>{open ? `${open} opens a terminal. ` : ""}It starts in the task's folder with your login shell.</Note>
        <Note>Hide secrets changes only what is drawn. What the agent reads has secrets masked either way.</Note>
      </Notes>
    </>
  );
}

const NEW_TASKS_PANEL: { id: "shown" | "hidden"; label: string }[] = [
  { id: "shown", label: "Shown" },
  { id: "hidden", label: "Hidden" },
];

/// Whether a new task opens with the side panel. Each task keeps its own after
/// that, so a change here moves only tasks made from then on.
function NewTasksPanelRow({ shown, onChange }: { shown: boolean; onChange: (shown: boolean) => void }) {
  const id = useId();
  useShortcutOverrides();
  const toggle = keys("panel.toggle");
  return (
    <SettingRow
      id={id}
      asGroup
      icon={<SidePanelIcon />}
      label="Side panel in new tasks"
      description={`${toggle ? `${toggle} shows or hides it in a task. ` : ""}Each task keeps its own.`}
    >
      <SegmentedRadio
        options={NEW_TASKS_PANEL}
        value={shown ? "shown" : "hidden"}
        onPick={(pick) => onChange(pick === "shown")}
        labelledBy={id}
      />
    </SettingRow>
  );
}

const PANEL_SIDES: { id: PanelSide; label: string }[] = [
  { id: "left", label: "Left" },
  { id: "right", label: "Right" },
];

function PanelSideRow({
  value,
  onChange,
}: {
  value: PanelSide;
  onChange: (next: PanelSide) => void;
}) {
  const id = useId();

  return (
    <SettingRow id={id} asGroup icon={<SidePanelIcon />} label="Panel side" description={`${value === "left" ? "Left" : "Right"} of the chat`}>
      <SegmentedRadio options={PANEL_SIDES} value={value} onPick={onChange} labelledBy={id} />
    </SettingRow>
  );
}

/// The in-app browser's Chromium: downloaded after install rather than shipped,
/// so this is where the reader sees it land, retries a failed fetch, or takes
/// the 300MB back. Nothing to draw in a build without the browser, where the
/// status read fails and stays `null`.
///
/// Remove asks twice in the row, the way the model list does — the file comes
/// back with one press, but only after a download the reader may not want
/// twice on a slow link.
function BrowserRow() {
  const id = useId();
  const status = useChromium();
  const [confirming, setConfirming] = useState(false);
  // Why the last Remove was refused — once CEF has loaded the framework the
  // answer is "quit and reopen", and a button that swallows that looks like
  // one that does nothing.
  const [error, setError] = useState<string | null>(null);

  if (!status) return null;

  return (
    <SettingRow
      id={id}
      icon={<CompassIcon />}
      label="Browser"
      description={
        error ? (
          <span className="text-destructive">{error}</span>
        ) : confirming ? (
          "Chromium will be downloaded again the next time Wain starts."
        ) : (
          describeChromium(status)
        )
      }
    >
      {chromiumBusy(status) ? (
        status.state === "downloading" ? (
          <span className="text-ui tabular-nums text-muted-foreground">
            {chromiumPercent(status)}%
          </span>
        ) : (
          <Spinner className="size-4 text-muted-foreground" />
        )
      ) : status.state === "ready" ? (
        confirming ? (
          <CancelOrConfirm
            verb="Remove"
            onCancel={() => {
              setConfirming(false);
              setError(null);
            }}
            onConfirm={async () => {
              try {
                await removeChromium();
                setConfirming(false);
                setError(null);
              } catch (e) {
                setError(String(e));
              }
            }}
          />
        ) : (
          <Button id={id} variant="outline" size="sm" onClick={() => setConfirming(true)}>
            Remove
          </Button>
        )
      ) : (
        <Button id={id} variant="outline" size="sm" onClick={() => void downloadChromium()}>
          {status.state === "failed" ? "Retry" : "Download"}
        </Button>
      )}
    </SettingRow>
  );
}

/// The connected issue tracker — and **only** when there is one.
///
/// Connecting happens on the issues page, not here. That page is the surface
/// with nothing to show without a key, so it is where the field that fixes it
/// belongs; a second copy in this page would be a second form for one slot,
/// and a settings row offering to connect something the reader has never seen
/// is a row they cannot judge. What is left here is what settings are actually
/// for: seeing what is connected, and taking it back.
function IssueTrackerRow({
  integrations,
  busy,
  error,
  disconnect,
}: ReturnType<typeof useIntegrations>) {
  /// The button arms a confirm that replaces it — the same shape the sidebar's
  /// delete and the PR panel's merge use. Asked for because the key is not
  /// recoverable from here: taking it back means finding the tracker's own
  /// settings page and minting a new one, which is a long way to be sent by a
  /// button pressed on the way to somewhere else.
  const [confirming, setConfirming] = useState(false);

  const account = integrations?.linear ?? null;

  // Nothing connected is nothing to say. The reader is not missing a control:
  // the Issues page in the sidebar is where this starts.
  if (!account) return null;

  return (
        <CardRow
          icon={
            <IconTile status="connected">
              <IssueIcon />
            </IconTile>
          }
          title="Issue tracker"
          detail={
            error ? (
              <span className="text-destructive">{error}</span>
            ) : confirming ? (
              "Wain will forget the key. Sessions keep the issues they are tagged with."
            ) : (
              `Linear · ${account.orgName}, as ${account.userName}`
            )
          }
        >
          {confirming ? (
            <CancelOrConfirm
              verb="Disconnect"
              busy={busy}
              onCancel={() => setConfirming(false)}
              onConfirm={async () => {
                await disconnect();
                setConfirming(false);
              }}
            />
          ) : (
            <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
              Disconnect
            </Button>
          )}
        </CardRow>
  );
}

const ISLAND_TAPS = [
  { id: "single", label: "Single tap" },
  { id: "double", label: "Double tap" },
] as const;

/// Wain Island's picks. The switch and the key are Wain's to keep, in local
/// storage, and handed to the island at every launch; the rest are the island's
/// own preferences, which its right-click menu writes too, so they are read
/// back from it — on arrival and every few seconds while the window is in
/// front, since a pick made in the island's menu moves no focus here. Every row
/// works while the island is off, so it opens the way the reader left it.
function IslandSettings() {
  const [on, setOn] = useLocalStorage<boolean>(ISLAND_ENABLED, true);
  const [key, setKey] = useLocalStorage<IslandKey>(ISLAND_KEY, "control");
  const [prefs, setPrefs] = useState<Record<string, string>>({});
  const focused = useWindowFocused();
  useEffect(() => {
    if (!focused) return;
    const read = () => void invoke<Record<string, string>>("island_prefs").then(setPrefs).catch(() => {});
    read();
    const timer = setInterval(read, 3000);
    return () => clearInterval(timer);
  }, [focused]);
  const save = (name: string, value: string) => {
    setPrefs((p) => ({ ...p, [name]: value }));
    invoke("set_island_pref", { name, value }).catch((err) => console.warn("[island]", err));
  };
  const onId = useId();
  const keyId = useId();
  const tapId = useId();
  const placeId = useId();
  const layoutId = useId();
  const messagesId = useId();
  const double = prefs["island.tap"] === "double";
  const placement = ISLAND_PLACEMENTS[prefs["island.placement"] === "bottom" ? 1 : 0];
  const layout = ISLAND_LAYOUTS[prefs["island.mode"] === "compact" ? 0 : 1];
  const messages = prefs["island.transcript"] !== "hidden";

  return (
    <>
      <Section>
        <SettingRow id={onId} icon={<IslandIcon />} label="Wain Island" description="A composer over every app, for prompts, dictation and cards">
          <Switch
            id={onId}
            checked={on}
            onCheckedChange={(next) => {
              setOn(next);
              void applyIsland({ on: next, key });
            }}
          />
        </SettingRow>
      </Section>
      <Section title="Keys">
        <SettingRow
          id={keyId}
          icon={<PointerIcon />}
          label="Shortcut"
          description={IS_MAC && double ? "Tap it twice to open the island" : "Press and let go on its own to open the island"}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button id={keyId} type="button" size="sm" variant="outline" className="justify-between">
                {ISLAND_KEYS.find((k) => k.value === key)?.label}
                <ChevronDown className="size-3 shrink-0 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup
                value={key}
                onValueChange={(next) => {
                  setKey(next as IslandKey);
                  void applyIsland({ on, key: next as IslandKey });
                }}
              >
                {ISLAND_KEYS.map((k) => (
                  <DropdownMenuRadioItem key={k.value} value={k.value}>
                    {k.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>
        {/* The Linux and Windows island opens on one tap, two opening it
            listening, and takes its screenshot on Super/Win+Shift+2: neither
            is a pick there. */}
        {IS_MAC && (
          <SettingRow
            id={tapId}
            asGroup
            icon={<PointerIcon />}
            label="Open with"
            description={double ? "Two quick taps, so a stray tap never opens it" : "One tap, the quickest way in"}
          >
            <SegmentedRadio
              options={ISLAND_TAPS}
              value={double ? "double" : "single"}
              onPick={(v) => save("island.tap", v)}
              labelledBy={tapId}
            />
          </SettingRow>
        )}
        {IS_MAC && (
          <CaptureKeyRow
            value={prefs["island.captureKey"]}
            taken={on && prefs["island.captureTaken"] === "1"}
            onChange={(v) => save("island.captureKey", v)}
          />
        )}
      </Section>
      <Section title="Look">
        <SettingRow id={placeId} asGroup icon={<IslandIcon />} label="Position" description={placement.hint}>
          <SegmentedRadio
            options={ISLAND_PLACEMENTS}
            value={placement.id}
            onPick={(v) => save("island.placement", v)}
            labelledBy={placeId}
          />
        </SettingRow>
        <SettingRow id={layoutId} asGroup icon={<SidePanelIcon />} label="Layout" description={layout.hint}>
          <SegmentedRadio
            options={ISLAND_LAYOUTS}
            value={layout.id}
            onPick={(v) => save("island.mode", v)}
            labelledBy={layoutId}
          />
        </SettingRow>
        {/* The Linux and Windows island draws no transcript above the draft yet. */}
        {IS_MAC && (
          <SettingRow id={messagesId} icon={<ComposerIcon />} label="Messages" description={messages ? "On" : "Off"}>
            <Switch
              id={messagesId}
              checked={messages}
              onCheckedChange={(next) => save("island.transcript", next ? "shown" : "hidden")}
            />
          </SettingRow>
        )}
      </Section>
      <Notes>
        <Note>Right-click the island to change these from the island itself.</Note>
        {IS_MAC && (
          <Note>
            Press the shortcut again while the island is open to dictate. Pinch on the island to hide messages; spread two
            fingers to bring them back.
          </Note>
        )}
      </Notes>
    </>
  );
}

/// The Mac's `notch` is the top of the screen on Linux and Windows, which have none.
const ISLAND_PLACEMENTS = [
  IS_MAC ? { id: "notch", label: "Notch", hint: "Hanging from the notch" } : { id: "notch", label: "Top", hint: "At the top of the screen" },
  { id: "bottom", label: "Bottom", hint: IS_MAC ? "Above the Dock" : "At the bottom of the screen" },
] as const;
const ISLAND_LAYOUTS = [
  { id: "compact", label: "Compact", hint: "The orb beside the input" },
  { id: "expanded", label: "Expanded", hint: "The orb alone, the input under it" },
] as const;

/// A global chord, since a screenshot is taken from whatever app is in front.
/// Recorded like the Shortcuts tab's: click, press, Escape backs out and
/// Backspace leaves no chord at all.
function CaptureKeyRow({
  value,
  taken,
  onChange,
}: {
  value: string | undefined;
  /// The island could not register the chord, so pressing it does nothing.
  taken: boolean;
  onChange: (next: string) => void;
}) {
  const id = useId();
  const [recording, setRecording] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const capture = decodeCapture(value);
  const fallback = encodeCapture(DEFAULT_CAPTURE);
  const isDefault = value === undefined || encodeCapture(capture) === fallback;

  return (
    <SettingRow
      id={id}
      icon={<CameraIcon />}
      label="Screenshot key"
      description={
        refused || taken ? (
          <span className="text-destructive">{refused ?? "Another app already uses this shortcut. Pick another."}</span>
        ) : (
          "Takes a screenshot into the draft from any app"
        )
      }
    >
        <span className="flex items-center gap-0.5">
          {!isDefault && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-xs" aria-label="Reset to default" onClick={() => onChange(fallback)}>
                  <RotateCcw />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="left">Reset to default</TooltipContent>
            </Tooltip>
          )}
          <button
            id={id}
            type="button"
            className={cn(
              "flex h-6 cursor-pointer items-center rounded-md px-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              recording && "bg-muted",
            )}
            onClick={(e) => {
              e.currentTarget.focus();
              setRecording(true);
              setRefused(null);
            }}
            onBlur={() => setRecording(false)}
            onKeyDown={(e) => {
              if (!recording) return;
              // Stopped here, or the page's Escape listener leaves Settings.
              e.preventDefault();
              e.stopPropagation();
              if (e.key === "Escape") return setRecording(false);
              if (e.key === "Backspace") {
                onChange("none");
                setRecording(false);
                return;
              }
              if (["Meta", "Control", "Alt", "Shift"].includes(e.key)) return;
              const got = captureFrom(e.nativeEvent);
              if ("refused" in got) return setRefused(got.refused);
              onChange(encodeCapture(got.key));
              setRefused(null);
              setRecording(false);
            }}
          >
            {recording ? (
              <span className="text-ui text-muted-foreground">
                Press a shortcut, {IS_MAC ? "⌫" : "Backspace"} for none…
              </span>
            ) : capture ? (
              <KbdGroup>
                {captureCaps(capture).map((cap) => (
                  <Kbd key={cap}>{cap}</Kbd>
                ))}
              </KbdGroup>
            ) : (
              <span className="text-ui text-muted-foreground">Not set</span>
            )}
          </button>
        </span>
    </SettingRow>
  );
}

/// A card of rows, under a quiet heading where the block has no label of its
/// own: the tab's title already names the first card.
function Section({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) {
  const card = <SettingsCard>{children}</SettingsCard>;
  if (!title) return card;
  return (
    <SettingsSection title={title} action={action}>
      {card}
    </SettingsSection>
  );
}

/// Set and order live in [settingsTabs.ts](../lib/settingsTabs.ts), so a group
/// added later is one id there, one entry here and one body. Icons are Wain's
/// own set from Paper ([WainIcons](./WainIcons.tsx)), at 16px.
const TAB_LOOKS: Record<SettingsTab, { label: string; Icon: typeof PaletteIcon }> = {
  appearance: { label: "Appearance", Icon: AppearanceIcon },
  spaces: { label: "Spaces", Icon: SpacesIcon },
  servers: { label: "Servers", Icon: ServersIcon },
  cloud: { label: "Cloud", Icon: CloudIcon },
  accounts: { label: "Agents", Icon: AgentsIcon },
  secrets: { label: "Vault", Icon: VaultIcon },
  transcription: { label: "Transcription", Icon: MicrophoneIcon },
  integrations: { label: "Integrations", Icon: IntegrationsIcon },
  shortcuts: { label: "Shortcuts", Icon: KeyboardIcon },
  notifications: { label: "Notifications", Icon: BellIcon },
  island: { label: "Island", Icon: IslandIcon },
  composer: { label: "Composer", Icon: ComposerIcon },
  terminal: { label: "Terminal", Icon: TerminalIcon },
  breaks: { label: "Breaks", Icon: CupIcon },
  privacy: { label: "Privacy", Icon: ShieldIcon },
  changelog: { label: "Changelog", Icon: ChangelogIcon },
  about: { label: "About", Icon: InfoIcon },
};

export type { SettingsTab };

/// The page's groups as a list down the left, standing where the sidebar
/// stands, with the picked group filling the rest of the window.
///
/// **About holds updates, support and feedback**, which is the one grouping
/// worth arguing about. Each is the app talking about itself rather than doing
/// something for you: which build this is, and how to reach the person who
/// wrote it.
///
/// Bodies are switched, not hidden, unlike the right panel's. There is no
/// scroll position or expensive render to preserve here, and mounting them all
/// would have the external-app scan run on every open whichever tab the reader
/// wanted. The pick resets on close, since this only mounts while open.
function SettingsTabs({
  initialTab,
  cloud,
  onClose,
  children,
}: {
  initialTab: SettingsTab;
  /// Whether Cloud is listed: only for a signed-in account it is open to.
  cloud: boolean;
  onClose: () => void;
  /// Handed a way to switch tab, which About's link to the changelog needs.
  children: (goTo: (tab: SettingsTab) => void) => Record<SettingsTab, ReactNode>;
}) {
  const id = useId();
  const [want, setTab] = useState<SettingsTab>(initialTab);
  // A route in from outside — the What's new card's View all, the mic's
  // missing model — can land while the page is already open.
  useEffect(() => setTab(initialTab), [initialTab]);
  const tabs = useMemo(() => listedSettingsTabs(cloud).map((t) => ({ id: t, ...TAB_LOOKS[t] })), [cloud]);
  // Drawn rather than set, so a route to Cloud still lands there once the
  // site's answer lists it, and falls to the first tab meanwhile.
  const tab = shownSettingsTab(want, tabs.map((t) => t.id));
  // State rather than a ref, since a portal needs the node during render and a
  // ref holds nothing on the first one.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [heading, setHeading] = useState<SettingsHeading | null>(null);

  const index = tabs.findIndex((t) => t.id === tab);
  const { refs, onKeyDown } = useRovingGroup(tabs.length, index, (next) => setTab(tabs[next].id));

  // Focus lands on the picked group, so the arrows work at once and nothing
  // behind the page keeps it. It follows a pick moved under it — a route to
  // Cloud landing once the site lists it — but only while it is on a tab.
  const placed = useRef(false);
  useEffect(() => {
    if (placed.current && !refs.current.some((el) => el && el === document.activeElement)) return;
    placed.current = true;
    refs.current[index]?.focus();
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  // On the document, so Escape leaves from wherever focus is, body included.
  // Anything inside that answers Escape itself — a menu, the chord recorder,
  // the space name field — marks the event handled first, and keeps it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // The main window's own shell, so the list sits on the frame where the
  // sidebar does and the page is the raised sheet beside it.
  return (
    <AppShell
      // Up to the window's top: with no tab row there is nothing for the
      // header to hold over the sheet.
      tall
      header={
        <header className="relative flex h-(--titlebar-h) items-center justify-end px-3" data-tauri-drag-region="deep">
          <WindowControls padded />
        </header>
      }
      sidebar={
        // Scrolls, since the account card above the tabs nearly fills a
        // window at its 480px minimum and the shell clips what overflows.
        <aside className="flex min-h-0 w-60 shrink-0 flex-col gap-0.5 overflow-y-auto px-2 py-1.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onClose}
                className="flex h-7 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-ui text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground/55"
              >
                <ChevronLeft className="size-3.5 shrink-0" />
                Back to tasks
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">
              Back to tasks
              <Kbd>Esc</Kbd>
            </TooltipContent>
          </Tooltip>
          <AccountCard />
          <div
            role="tablist"
            aria-label="Settings"
            aria-orientation="vertical"
            onKeyDown={onKeyDown}
            className="flex flex-col gap-0.5"
          >
            {tabs.map(({ id: value, label, Icon }, i) => (
              <button
                key={value}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                type="button"
                role="tab"
                id={`${id}-${value}`}
                aria-selected={tab === value}
                aria-controls={`${id}-panel`}
                tabIndex={tab === value ? 0 : -1}
                onClick={() => setTab(value)}
                className={cn(
                  "flex h-[30px] shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-left text-ui text-foreground transition-colors outline-none",
                  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-foreground/55",
                  tab === value ? "bg-foreground/11 font-medium" : "hover:bg-foreground/6",
                )}
              >
                <Icon className="size-4 shrink-0" />
                {label}
              </button>
            ))}
          </div>
        </aside>
      }
      footer={null}
    >
      {/* The scroll box spans the sheet so the bar sits at its edge; the text
          inside is capped, since a row stretched across a wide window leaves
          its label and its switch a screen apart. `shrink-0` on the sections,
          since a column flex item shrinks toward its content before the
          container agrees to scroll. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Centred: the column is cards now, and cards read as the page rather
            than as rows hung off its left edge. */}
        <div className="mx-auto flex w-full max-w-[704px] flex-col gap-6 px-8 py-10 [&>*]:shrink-0">
          {/* A tab hangs a header action here through a portal. The slot is
              `contents`, so what lands in it lays out in this row — an action
              takes `ml-auto` to the far end, a back arrow `-order-1` to lead
              the title. */}
          {/* No line under the title: what a tab is for is said in its notes,
              under its cards. */}
          <div className="flex flex-col gap-1.5">
            {heading && (
              <button
                type="button"
                onClick={heading.back.onBack}
                className="flex h-[18px] w-fit cursor-pointer items-center gap-1 rounded-sm text-ui leading-4 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <ChevronLeft className="size-3" strokeWidth={2.4} />
                {heading.back.label}
              </button>
            )}
            <div className="flex h-8 items-center gap-2">
              <h1 className="truncate text-xl leading-[26px] font-semibold">{heading?.title ?? tabs[index].label}</h1>
              <div ref={setSlot} className="contents" />
            </div>
          </div>
          <div
            role="tabpanel"
            id={`${id}-panel`}
            aria-labelledby={`${id}-${tab}`}
            className="flex flex-col gap-6 [&>*]:shrink-0"
          >
            <SettingsHeadingSlot.Provider value={setHeading}>
              <SettingsHeaderSlot.Provider value={slot}>{children(setTab)[tab]}</SettingsHeaderSlot.Provider>
            </SettingsHeadingSlot.Provider>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
