import { APP_STORE_QR } from "@/lib/appStore";
import { cn } from "@/lib/utils";

/// The App Store link as a scannable code, dark on white whatever the theme,
/// with the four-module quiet zone the spec asks for, since a scanner reads
/// dark on light and needs that margin to find the code.
export default function AppStoreQr({ size, className }: { size: number; className?: string }) {
  const n = APP_STORE_QR.length + 8;
  let d = "";
  APP_STORE_QR.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) if (row[x] === "1") d += `M${x + 4} ${y + 4}h1v1h-1z`;
  });
  return (
    <svg
      role="img"
      aria-label="QR code for Wain on the App Store"
      width={size}
      height={size}
      viewBox={`0 0 ${n} ${n}`}
      shapeRendering="crispEdges"
      className={cn("shrink-0", className)}
    >
      <rect width={n} height={n} fill="#FFFFFF" />
      <path d={d} fill="#000000" />
    </svg>
  );
}
