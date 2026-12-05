import { createContext, useContext } from "react";

import type { Party } from "@/components/chat/PartyChip";

/// Who secret cards and lines name, which the transcript cannot know alone: a
/// bot's chat is the bot, a task is itself, and a task on another machine
/// reports to a bot whose chat lives elsewhere. `App` answers from the index
/// and the bot list; a demo answers with fakes.
export type SecretParties = {
  /// The bot `sessionId` reports to, at any depth, where there is one.
  botOf: (sessionId: string) => Party | null;
  /// Opens a party's chat, as a task row or a bot's line does.
  open: (party: Party, alone: boolean) => void;
  /// The session whose browser `sessionId` browses in: a bot chat's pages
  /// live on its oldest session.
  browserOf: (sessionId: string) => string;
  /// Opens a session on its Browser view, as a login card's Log in does; a
  /// bot's task opens in its row.
  showBrowser: (sessionId: string) => void;
  /// Back to a session's chat, where a login card's Done in the app's own
  /// browser returns the reader to the card (#210).
  showChat: (sessionId: string) => void;
  /// Opens a session on one of its terminals, as a Cloud sign-in card's Sign
  /// in does for a bot's task (#257).
  showTerminal: (sessionId: string, terminalId: string) => void;
};

export const SecretPartiesContext = createContext<SecretParties>({
  botOf: () => null,
  open: () => {},
  browserOf: (sessionId) => sessionId,
  showBrowser: () => {},
  showChat: () => {},
  showTerminal: () => {},
});

export function useSecretParties(): SecretParties {
  return useContext(SecretPartiesContext);
}
