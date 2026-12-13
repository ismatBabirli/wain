import { useEffect, useId, useState } from "react";

import SettingRow from "@/components/settings/SettingRow";
import { SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { Switch } from "@/components/ui/switch";
import { invoke } from "@/lib/transport";

/// Settings → Agents → Chats: automatic idle compaction (#515), on by
/// default. The server reads the same stored switch on whichever machine
/// runs the chat, so this flips it there and nowhere else. Drawn from what
/// Rust answers after each write, never optimistically, like the Privacy
/// switches; disabled until the first read lands.
export default function IdleCompactionSettings() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  // A server from before the switch answers `unknown command`: there is no
  // switch to draw there, rather than a dead one.
  const [unsupported, setUnsupported] = useState(false);
  const id = useId();

  useEffect(() => {
    invoke<boolean>("idle_compaction_enabled")
      .then(setEnabled)
      .catch((e) => {
        if (String(e).includes("unknown command")) setUnsupported(true);
        else console.error("[idle compaction read]", e);
      });
  }, []);
  if (unsupported) return null;

  const save = async (on: boolean) => {
    try {
      setEnabled(await invoke<boolean>("set_idle_compaction", { enabled: on }));
    } catch (e) {
      console.error("[idle compaction write]", e);
    }
  };

  return (
    <SettingsSection title="Chats">
      <SettingsCard>
        <SettingRow
          id={id}
          label="Automatic idle compaction"
          description="Shortens long idle chats to lower the cost of your next message."
        >
          <Switch id={id} disabled={enabled === null} checked={enabled ?? false} onCheckedChange={(on) => void save(on)} />
        </SettingRow>
      </SettingsCard>
    </SettingsSection>
  );
}
