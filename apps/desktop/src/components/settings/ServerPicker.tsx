import { Check, ChevronDown } from "lucide-react";

import { KindIcon } from "@/components/settings/ServerIcons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { serverName, useLocalServer, useServers } from "@/lib/servers";
import { LOCAL, type ServerId } from "@/lib/transport";

/// Which machine a Settings page is about, in its title row: each server's
/// type icon and name. Drawn only once a remote server exists.
export default function ServerPicker({
  value,
  options,
  onPick,
  label = "Server",
}: {
  value: ServerId;
  options: ServerId[];
  onPick: (server: ServerId) => void;
  /// What the picker chooses, for screen readers: "Accounts on", "Transcribe on".
  label?: string;
}) {
  const local = useLocalServer();
  const servers = useServers();
  const kindOf = (id: ServerId) => (id === LOCAL ? (local?.kind ?? "mac") : servers.find((s) => s.id === id)?.kind);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" aria-label={`${label} ${serverName(value)}`} className="pr-2 [&_svg]:size-3.5">
          <KindIcon kind={kindOf(value)} />
          {serverName(value)}
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {options.map((id) => (
          <DropdownMenuItem key={id} onSelect={() => onPick(id)}>
            <KindIcon kind={kindOf(id)} className="size-3.5" />
            {serverName(id)}
            {id === value && <Check className="ml-auto size-3.5" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
