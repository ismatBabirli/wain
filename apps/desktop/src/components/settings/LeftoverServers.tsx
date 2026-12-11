import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, RotateCw, Server } from "lucide-react";

import { CancelOrConfirm } from "@/components/settings/InRowConfirm";
import { CardRow, IconTile, RowIconButton, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import ServerPicker from "@/components/settings/ServerPicker";
import { Button } from "@/components/ui/button";
import { leftoverLine, type LeftoverServer } from "@/lib/leftovers";
import { invoke, LOCAL, type ServerId } from "@/lib/transport";

/// Dev servers an ended chat left on the picked machine. Ending a chat stops
/// what it owns; what could not be verified stays listed here, and anything
/// read off a working directory alone is a candidate the reader chooses on.
/// The list is read on the machine that hosts the processes, so a machine
/// that cannot be reached reads as pending there, never as empty.
export default function LeftoverServers({ machines }: { machines: ServerId[] }) {
  const options = machines.includes(LOCAL) ? machines : [LOCAL, ...machines];
  const [picked, setPicked] = useState<ServerId>(LOCAL);
  const server = options.includes(picked) ? picked : LOCAL;
  const [rows, setRows] = useState<LeftoverServer[] | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  // A server from before this card existed answers "unknown command": it is
  // connected and has no pending cleanup, so it must not read as unreachable.
  const [outdated, setOutdated] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Closed by default: automatic cleanup is the path, and this card is the
  // fallback for what it could not finish. The running count stays in the
  // heading either way, so a leftover is never hidden, only folded away.
  const [open, setOpen] = useState(false);

  // A slow answer from the previous machine must never land on the next
  // one's rows — and a stop confirmed against one machine's row must never
  // fire on another's. Every read and stop carries the machine it was asked
  // of and applies only while that machine is still the picked one.
  const serverRef = useRef(server);
  serverRef.current = server;
  const readSeq = useRef(0);

  const read = useCallback(() => {
    const target = server;
    const seq = ++readSeq.current;
    setRows(null);
    setUnreachable(false);
    setOutdated(false);
    invoke<LeftoverServer[]>("list_leftover_servers", {}, target)
      .then((found) => {
        if (readSeq.current === seq && serverRef.current === target) {
          setRows(found);
        }
      })
      .catch((e) => {
        if (readSeq.current !== seq || serverRef.current !== target) return;
        if (String(e).includes("unknown command")) {
          setRows([]);
          setOutdated(true);
        } else {
          setUnreachable(true);
        }
      });
  }, [server]);

  useEffect(() => {
    setConfirming(null);
    setNotice(null);
    read();
  }, [read]);

  const stop = (row: LeftoverServer) => {
    const key = `${row.pid}:${row.port}`;
    const target = serverRef.current;
    setConfirming(null);
    setBusy(key);
    invoke<boolean>(
      "stop_leftover_server",
      { pid: row.pid, port: row.port, process: row.process, cwd: row.cwd, born: row.born },
      target,
    )
      .then((stopped) => {
        if (serverRef.current !== target) return;
        if (!stopped) {
          setNotice(`:${row.port} is still running. It stays listed here, and cleanup keeps retrying on that machine.`);
        }
        read();
      })
      .catch((e) => {
        if (serverRef.current !== target) return;
        if (String(e).includes("changed") || String(e).includes("inconclusive")) {
          setNotice("That process changed since it was listed. Refresh and review it again.");
          read();
        } else {
          setUnreachable(true);
        }
      })
      .finally(() => setBusy(null));
  };

  return (
    <SettingsSection
      title="Leftover dev servers"
      detail={rows ? (rows.length === 1 ? "1 running" : `${rows.length} running`) : undefined}
      action={
        <>
          <ServerPicker value={server} options={options} onPick={setPicked} label="Leftover servers on" />
          <RowIconButton label="Refresh leftover servers" onClick={read}>
            <RotateCw />
          </RowIconButton>
          <RowIconButton label={open ? "Collapse leftover servers" : "Expand leftover servers"} onClick={() => setOpen((v) => !v)}>
            <ChevronDown className={open ? undefined : "-rotate-90"} />
          </RowIconButton>
        </>
      }
    >
      {open && (
      <SettingsCard>
        {unreachable ? (
          <CardRow
            icon={<IconTile dim><Server /></IconTile>}
            title="That machine isn't reachable"
            detail="Its cleanup stays pending there until it reconnects."
            dim
          />
        ) : outdated ? (
          <CardRow
            icon={<IconTile dim><Server /></IconTile>}
            title="This server needs an update"
            detail="It predates leftover cleanup, so it has no list to show."
            dim
          />
        ) : rows === null ? (
          <CardRow icon={<IconTile dim><Server /></IconTile>} title="Looking…" dim />
        ) : rows.length === 0 ? (
          <CardRow
            icon={<IconTile dim><Server /></IconTile>}
            title="None found"
            detail="Dev servers left behind by ended chats show here, on the machine that ran them."
            dim
          />
        ) : (
          rows.map((row) => {
            const key = `${row.pid}:${row.port}`;
            return (
              <CardRow
                key={key}
                icon={<IconTile dim><Server /></IconTile>}
                title={`${row.process || "server"} · :${row.port}`}
                detail={leftoverLine(row)}
              >
                {confirming === key ? (
                  <CancelOrConfirm verb="Stop" busy={busy === key} onConfirm={() => stop(row)} onCancel={() => setConfirming(null)} />
                ) : (
                  <Button variant="outline" size="sm" disabled={busy === key} onClick={() => setConfirming(key)}>
                    {row.pending ? "Retry stop" : "Stop"}
                  </Button>
                )}
              </CardRow>
            );
          })
        )}
        {notice && rows && rows.length > 0 && (
          <CardRow title={notice} dim />
        )}
      </SettingsCard>
      )}
    </SettingsSection>
  );
}
