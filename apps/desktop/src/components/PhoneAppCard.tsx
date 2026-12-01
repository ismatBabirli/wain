import { DevicePhoneMobileIcon } from "@heroicons/react/16/solid";

import AppStoreQr from "@/components/AppStoreQr";
import { RailPop, useRailSlot } from "@/components/RailPop";
import { Button } from "@/components/ui/button";
import { openAppStore } from "@/lib/appStore";
import { cn } from "@/lib/utils";

/// Wain on the iPhone, said once to a reader who ran Wain before the app was
/// out (#157), in What's New's corner and frame. The App Store link leaves it
/// up, since the next thing after installing is pairing; Dismiss and Pair a
/// phone end it.
export default function PhoneAppCard({ onDismiss, onPair }: { onDismiss: () => void; onPair: () => void }) {
  const slot = useRailSlot();
  const card = (
    <div
      role="region"
      aria-label="Wain is on the iPhone"
      className={cn(
        "flex w-72 flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-(--shadow-ring) backdrop-blur-xl",
        !slot && "fixed bottom-3 left-3 z-50 animate-in fade-in slide-in-from-bottom-2",
      )}
    >
      <div className="flex flex-col gap-1.5 px-3 pt-2.5">
        <span className="flex items-center gap-1.5 text-ui font-medium text-foreground">
          <DevicePhoneMobileIcon className="size-3.5 text-accent-add" aria-hidden />
          Wain is on the iPhone
        </span>
        <p className="text-ui text-muted-foreground">
          Every task on every machine, with questions to answer and permissions to allow.
        </p>
      </div>
      <div className="flex items-center gap-3 px-3 pt-3">
        <AppStoreQr size={72} className="rounded-md ring-1 ring-border" />
        <p className="text-ui text-muted-foreground">
          Scan with the iPhone's Camera to get it, or open the{" "}
          <button type="button" className="text-foreground underline underline-offset-2" onClick={openAppStore}>
            App&nbsp;Store
          </button>
          .
        </p>
      </div>
      <div className="grid grid-cols-2 gap-1.5 p-2.5">
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
        <Button size="sm" onClick={onPair}>
          Pair a phone
        </Button>
      </div>
    </div>
  );

  if (!slot) return card;
  return (
    <RailPop
      slot={slot}
      label="Wain is on the iPhone"
      trigger={
        <Button variant="ghost" size="icon-sm" aria-label="Wain is on the iPhone" className="text-accent-add">
          <DevicePhoneMobileIcon className="size-4" />
        </Button>
      }
    >
      {card}
    </RailPop>
  );
}
