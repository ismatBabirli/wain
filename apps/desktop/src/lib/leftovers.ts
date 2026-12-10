/// One dev server left running by an ended chat, as the hosting machine
/// reports it: `verified` when a cleanup record ties it to that chat by
/// identity, a candidate when only its working directory matches.
export type LeftoverServer = {
  pid: number;
  port: number;
  process: string;
  cwd: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  /// Kernel birth stamp, echoed back on stop so it lands on the displayed
  /// process, not on a replacement holding the same pid and port. Text,
  /// because a Windows FILETIME overflows JS's exact-integer range.
  born: string | null;
  verified: boolean;
  /// Cleanup already ran on that machine and could not verify the exit.
  pending: boolean;
};

/// The row's evidence line: who it may belong to and how sure that is. A
/// candidate is left running until the reader stops it here, so the line
/// says what matches, never that it belongs.
export function leftoverLine(server: LeftoverServer): string {
  const from = server.sessionTitle ? `“${server.sessionTitle}”` : "an ended chat";
  const parts = [
    server.verified
      ? `From ${from} · verified leftover${server.pending ? " · cleanup pending" : ""}`
      : `May belong to ${from} · working directory matches`,
  ];
  if (server.cwd) parts.push(server.cwd);
  return parts.join(" · ");
}
