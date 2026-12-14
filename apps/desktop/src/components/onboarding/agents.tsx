import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { useAgentAccounts } from "@/hooks/useAgentAccounts";
import { rereadAgentAvailability } from "@/hooks/useAgentAvailability";
import { onFocusChange } from "@/lib/focus";
import { AGENT_LABELS, HARNESS_ORDER } from "@/lib/model";
import { IS_MAC, IS_WINDOWS } from "@/lib/platform";
import { invoke, LOCAL } from "@/lib/transport";
import type { AuthOption, Harness, IntegrationsView } from "@/types/events";

export type SetupState = "checking" | "ready" | "signin" | "install" | "installing" | "signing" | "failed";

export type SetupRow = { harness: Harness; label: string; state: SetupState; error: string | null };

/// fx runs on macOS and Linux alone, so a Windows reader is never offered it.
const HARNESSES = HARNESS_ORDER.filter((h) => !(IS_WINDOWS && h === "fx"));

/// Agents whose shell is Git Bash on Windows: Claude Code runs under it, pi's
/// bash tool needs it.
const ON_GIT_BASH: Harness[] = ["claude_code", "pi"];
/// The mark a Git install failure carries into the row's error slot, so the
/// reader's next press retries Git rather than the agent's own install.
const needsGit = (harness: Harness) => `${AGENT_LABELS[harness]} needs Git for Windows`;

export type AgentSetup = {
  rows: SetupRow[];
  ready: SetupRow[];
  /// The one thing to do about `harness`: install it, sign it in, or retry a
  /// failed install in a terminal.
  act: (harness: Harness) => void;
};

/// Every agent on this machine, read the way the Accounts tab reads them, plus
/// whatever onboarding is doing about each one right now.
export function useAgentSetup(): AgentSetup {
  const { agents, refresh } = useAgentAccounts("", LOCAL);
  // What this screen started, keyed by agent: the accounts read can't say
  // "installing", and a login in Terminal reads as signed out until it lands.
  const [doing, setDoing] = useState<Partial<Record<Harness, { state: SetupState; error?: string }>>>({});
  // Installs handed to a terminal, looked for again when the window comes back.
  const inTerminal = useRef(new Set<Harness>());

  useEffect(
    () =>
      onFocusChange((focused) => {
        if (!focused) return;
        const pending = [...inTerminal.current];
        void Promise.all(pending.map((harness) => invoke<boolean>("recheck_agent", { harness }, LOCAL).catch(() => false))).then(
          (found) => {
            // One still missing stays handed to the terminal, so its card never
            // falls back to the in-app install that already failed.
            pending.forEach((harness, i) => {
              if (!found[i]) return;
              inTerminal.current.delete(harness);
              mark(harness, null);
            });
            if (found.some(Boolean)) rereadAgentAvailability();
            void refresh();
          },
        );
      }),
    [refresh],
  );

  const mark = (harness: Harness, state: SetupState | null, error?: string) =>
    setDoing((was) => {
      const next = { ...was };
      if (state) next[harness] = { state, error };
      else delete next[harness];
      return next;
    });

  const signIn = useCallback(async (harness: Harness) => {
    mark(harness, "signing");
    const options = await invoke<AuthOption[]>("agent_auth_options", { harness, provider: null }, LOCAL).catch(() => []);
    // OpenCode 2 lists no way in until a provider is named; "oauth" then runs
    // its own picker.
    const auth = options.find((o) => o.command)?.id ?? "oauth";
    await invoke("run_agent_login", { harness, provider: null, auth, cwd: "" }, LOCAL).catch((err) =>
      mark(harness, "failed", String(err)),
    );
  }, []);

  const rows = HARNESSES.map((harness): SetupRow => {
    const agent = agents?.find((a) => a.harness === harness);
    const signedIn = agent?.accounts.some((a) => a.state === "logged_in");
    const known: SetupState = !agent ? "checking" : !agent.installed ? "install" : signedIn ? "ready" : "signin";
    const now = doing[harness];
    // A sign-in that landed wins over "signing"; anything else this screen
    // started wins over the last read.
    const state = known === "ready" || !now ? known : now.state;
    return { harness, label: agent?.label ?? AGENT_LABELS[harness], state, error: now?.error ?? null };
  });

  const inTerminalInstall = (harness: Harness) => {
    inTerminal.current.add(harness);
    mark(harness, "install");
    void invoke("install_agent_in_terminal", { harness }, LOCAL).catch(() => {});
  };

  /// Git for Windows ahead of an agent on its Git Bash. False where it is
  /// still missing, the card then failed.
  const gitFirst = async (harness: Harness): Promise<boolean> => {
    if (!IS_WINDOWS || !ON_GIT_BASH.includes(harness)) return true;
    mark(harness, "installing");
    try {
      await invoke<boolean>("ensure_git", {}, LOCAL);
      return true;
    } catch (err) {
      // No winget to install Git with (LTSC, Server, older Windows 10): the
      // download page is the way out, not this step again and again.
      if (String(err) === "no-installer") {
        void openUrl("https://git-scm.com/downloads/win");
        mark(harness, "failed", `${needsGit(harness)}. Install it from git-scm.com.`);
      } else mark(harness, "failed", `${needsGit(harness)} to run.`);
      return false;
    }
  };

  const install = async (harness: Harness) => {
    if (!(await gitFirst(harness))) return;
    mark(harness, "installing");
    try {
      await invoke("install_agent", { harness }, LOCAL);
    } catch (err) {
      const error = String(err);
      // curl's install could not ask for the password here, or no package
      // manager Wain knows could install it; sudo can, in a terminal. The
      // row names that next step and its Open terminal button takes it there;
      // the reader turning the prompt down resets the row instead of failing it.
      if (error === "no-privilege" || error === "no-installer") return mark(harness, "failed", "Finish the install in the terminal");
      if (error === "cancelled") return mark(harness, null);
      return mark(harness, "failed", error);
    }
    rereadAgentAvailability();
    await refresh();
    await signIn(harness);
  };

  const act = (harness: Harness) => {
    const row = rows.find((r) => r.harness === harness);
    if (!row) return;
    const installed = agents?.find((a) => a.harness === harness)?.installed;
    // A failed Git install goes to Git's page and back to the card's own action,
    // which finds a Git installed by hand: run again here, it failed the same
    // way at once and the card never moved. An installed agent's failure was
    // its sign-in's.
    const gitFailed = row.state === "failed" && !!row.error?.startsWith(needsGit(harness));
    if (gitFailed) {
      mark(harness, null);
      void openUrl(GIT_PAGE);
    } else if (row.state === "signin" || row.state === "signing" || (row.state === "failed" && installed))
      void gitFirst(harness).then((ok) => (ok ? signIn(harness) : undefined));
    else if (row.state === "failed" || (row.state === "install" && inTerminal.current.has(harness))) inTerminalInstall(harness);
    else if (row.state === "install") void install(harness);
  };

  return {
    rows,
    ready: rows.filter((r) => r.state === "ready"),
    act,
  };
}

export type GithubSetup = {
  state: SetupState;
  error: string | null;
  /// Who `gh` is signed in as, where it is; the row draws it once it lands.
  user: string | null;
  /// The in-app sign-in dialog is open (off a Mac; a Mac keeps its terminal).
  signingIn: boolean;
  act: () => void;
  closeSignIn: () => void;
  signedIn: () => void;
};

/// `gh` on this machine, installed and signed in, read the way Settings reads
/// it and read again whenever the window comes back from a terminal or a
/// browser.
export function useGithubSetup(): GithubSetup {
  const [known, setKnown] = useState<SetupState>("checking");
  const [doing, setDoing] = useState<{ state: SetupState; error?: string } | null>(null);
  const [user, setUser] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  /// Reads gh again and answers what it found.
  const read = useCallback(async (): Promise<SetupState> => {
    const found = await invoke<boolean>("recheck_gh", {}, LOCAL).catch(() => false);
    if (!found) {
      setKnown("install");
      return "install";
    }
    // A failed install finished by hand in a terminal is found here.
    setDoing((d) => (d?.state === "failed" ? null : d));
    const view = await invoke<IntegrationsView>("get_integrations", {}, LOCAL).catch(() => null);
    const next = view?.github ? "ready" : "signin";
    setUser(view?.github?.userId ?? null);
    setKnown(next);
    return next;
  }, []);

  useEffect(() => {
    void read();
    return onFocusChange((focused) => focused && void read());
  }, [read]);

  const signIn = () => {
    setDoing({ state: "signing" });
    // Off a Mac the dialog holds the code here; a Mac keeps its terminal.
    if (!IS_MAC) return setSigningIn(true);
    invoke("run_gh_login", { server: null }, LOCAL).catch(() => setDoing(null));
  };

  /// The dialog closed without landing: back to the row's sign-in state.
  const closeSignIn = useCallback(() => {
    setSigningIn(false);
    setDoing(null);
  }, []);

  /// The dialog landed: read `gh` again, which clears the signing state.
  const signedIn = useCallback(() => {
    setSigningIn(false);
    void read().then(() => setDoing(null));
  }, [read]);

  /// The install in a terminal: sudo can ask for the password there, and
  /// winget shows its progress. GitHub's page where there is no terminal
  /// route, or on a Mac without Homebrew.
  const installByHand = () => {
    if (IS_MAC) return void openUrl(GH_PAGE);
    invoke("install_gh_in_terminal", {}, LOCAL).catch(() => void openUrl(GH_PAGE));
  };

  const state = known === "ready" || !doing ? known : doing.state;

  const act = () => {
    if (state === "signin" || state === "signing") signIn();
    else if (state === "failed") installByHand();
    else if (state === "install") {
      setDoing({ state: "installing" });
      invoke<boolean>("install_gh", {}, LOCAL)
        .then(async (found) => {
          const now = await read();
          if (found) {
            // A gh reinstalled over a login it kept is ready as it stands.
            if (now === "ready") setDoing(null);
            else signIn();
          } else setDoing({ state: "failed", error: "GitHub CLI installed, but Wain can't find it" });
        })
        .catch((err) => {
          const error = String(err);
          if (error === "cancelled") setDoing(null);
          else if (error === "no-brew" || error === "no-installer") {
            setDoing(null);
            void openUrl(GH_PAGE);
          } else if (error === "no-privilege") {
            setDoing({ state: "failed" });
            installByHand();
          } else setDoing({ state: "failed", error });
        });
    }
  };

  return { state, error: doing?.error ?? null, user, signingIn, act, closeSignIn, signedIn };
}

const GH_PAGE = "https://cli.github.com";
const GIT_PAGE = "https://git-scm.com/downloads/win";
