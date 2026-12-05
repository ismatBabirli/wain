import { useSyncExternalStore } from "react";

import { trackTerminal } from "@/lib/analytics";
import { channel } from "@/lib/channel";
import { disposeScreen } from "@/lib/terminalScreen";
import { endTerminal, keepTerminal, terminal } from "@/lib/terminals";
import { terminalSettings } from "@/lib/terminalUi";

/// The one question a terminal asks at a time: closing a running one, or a
/// paste of several lines. `TerminalQuestions` draws it.
export type Question =
  | { kind: "close"; id: string; command: string; then?: () => void }
  | { kind: "paste"; text: string; answer: (ok: boolean) => void };

let question: Question | null = null;
const changed = channel<void>();

function ask(next: Question | null) {
  question = next;
  changed.emit();
}

export const useQuestion = () => useSyncExternalStore(changed.subscribe, () => question);

export function answer() {
  ask(null);
}

/// Resolves to whether to paste `text`, asked first since each line runs as
/// its own command.
export function askPaste(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (question?.kind === "paste") question.answer(false);
    ask({
      kind: "paste",
      text,
      answer: (ok) => {
        ask(null);
        resolve(ok);
      },
    });
  });
}

/// Closes a terminal's tab. One still running something asks Keep running
/// or End it, unless Settings turned the question off; a finished one ends.
/// `then` runs once the tab really goes, so a dismissed question leaves the
/// reader where they were.
export function closeTerminal(id: string, then?: () => void) {
  const t = terminal(id);
  if (!t) {
    then?.();
    return disposeScreen(id);
  }
  if (t.command && !t.ended && terminalSettings().askOnClose) {
    ask({ kind: "close", id, command: t.command.text, then });
    return;
  }
  then?.();
  void end(id);
}

function closed() {
  const then = question?.kind === "close" ? question.then : undefined;
  ask(null);
  then?.();
}

/// Keep running: the tab goes, the terminal moves to + → Running terminals.
export async function keep(id: string) {
  closed();
  disposeScreen(id);
  trackTerminal({ action: "kept" });
  await keepTerminal(id, true).catch(() => {});
}

export async function end(id: string) {
  closed();
  disposeScreen(id);
  await endTerminal(id).catch(() => {});
}
