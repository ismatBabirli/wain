import type { SVGProps } from "react";

import { CloudIcon, LinuxIcon, MacIcon, ServersIcon, WindowsIcon } from "@/components/WainIcons";
import type { ServerKind } from "@/types/events";

const BY_KIND: Record<ServerKind, typeof ServersIcon> = {
  mac: MacIcon,
  linux: LinuxIcon,
  windows: WindowsIcon,
  // A Boat sandbox is a Linux box.
  boat: LinuxIcon,
  cloud: CloudIcon,
  server: ServersIcon,
};

/// A server's type icon: its kind's, or the rack for one never seen.
export function KindIcon({ kind, ...props }: SVGProps<SVGSVGElement> & { kind: ServerKind | undefined }) {
  const Icon = BY_KIND[kind ?? "server"] ?? ServersIcon;
  return <Icon {...props} />;
}
