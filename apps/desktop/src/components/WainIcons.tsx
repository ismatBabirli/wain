import type { SVGProps } from "react";

// Drawn from Paper: "Wain — Design System" › Desktop › "Settings — Icons" (2CW9-1).
// Change an icon there first, then here, so the two stay one set.

type Glyph = (props: SVGProps<SVGSVGElement>) => React.JSX.Element;

/// A filled 24×24 glyph in the text colour. Cut-outs are `evenodd` holes, not
/// paint, so a hovered or picked row shows through them in either theme.
const glyph = (d: string, evenOdd = false): Glyph =>
  function Icon(props) {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden {...props}>
        <path d={d} fillRule={evenOdd ? "evenodd" : undefined} />
      </svg>
    );
  };
export const ServersIcon = glyph(
  "M5 3.5h14a2 2 0 0 1 2 2V9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2Zm2.2 2.6a1.15 1.15 0 1 0 0 2.3 1.15 1.15 0 0 0 0-2.3ZM5 13h14a2 2 0 0 1 2 2v3.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V15a2 2 0 0 1 2-2Zm2.2 2.6a1.15 1.15 0 1 0 0 2.3 1.15 1.15 0 0 0 0-2.3Z", true,
);
export const AgentsIcon = glyph(
  "M6 3.5h12a3 3 0 0 1 3 3v11a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-11a3 3 0 0 1 3-3ZM7.4 8.8 10.6 12l-3.2 3.2 1.3 1.3 4.5-4.5-4.5-4.5ZM13.2 15.2v1.8h4.4v-1.8Z", true,
);
export const VaultIcon = glyph(
  "M8 10.2V7.6a4 4 0 0 1 8 0v2.6h-2V7.6a2 2 0 0 0-4 0v2.6ZM6.5 10.2h11a2.5 2.5 0 0 1 2.5 2.5V19a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 19v-6.3a2.5 2.5 0 0 1 2.5-2.5Zm5.5 3a1.7 1.7 0 0 0-.9 3.14v2.26h1.8v-2.26a1.7 1.7 0 0 0-.9-3.14Z", true,
);
export const MicrophoneIcon = glyph(
  "M12 2.5a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0v-6a3 3 0 0 1 3-3ZM6.5 10.6a.9.9 0 0 1 .9.9 4.6 4.6 0 0 0 9.2 0 .9.9 0 0 1 1.8 0 6.4 6.4 0 0 1-5.5 6.34v1.96h2.4a.9.9 0 0 1 0 1.8H8.7a.9.9 0 0 1 0-1.8h2.4v-1.96A6.4 6.4 0 0 1 5.6 11.5a.9.9 0 0 1 .9-.9Z", true,
);
export const AppearanceIcon = glyph(
  "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 2a7 7 0 0 1 0 14Z", true,
);
export const SpacesIcon = glyph(
  "M12 2.8 21.2 7.7 12 12.6 2.8 7.7ZM4.7 10.9 12 14.8l7.3-3.9 1.9 1L12 16.8l-9.2-4.9ZM4.7 15.1 12 19l7.3-3.9 1.9 1L12 21l-9.2-4.9Z",
);
export const IntegrationsIcon = glyph(
  "M8 2.5h1.8V7H8ZM14.2 2.5H16V7h-1.8ZM5.5 8h13v3.5a6.5 6.5 0 0 1-5.6 6.44v3.56h-1.8v-3.56A6.5 6.5 0 0 1 5.5 11.5Zm7.3 2-3 3.6h2.1l-.7 2.9 3-3.6h-2.1Z", true,
);
export const KeyboardIcon = glyph(
  "M4.5 5.5h15A2.5 2.5 0 0 1 22 8v8a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 16V8a2.5 2.5 0 0 1 2.5-2.5ZM5.5 8.4v1.8h1.8V8.4ZM9 8.4v1.8h1.8V8.4ZM12.5 8.4v1.8h1.8V8.4ZM16 8.4v1.8h2.5V8.4ZM5.5 11.7v1.8H8v-1.8ZM9.7 11.7v1.8h1.8v-1.8ZM13.2 11.7v1.8H15v-1.8ZM16.7 11.7v1.8h1.8v-1.8ZM7.5 15v1.6h9V15Z", true,
);
export const BellIcon = glyph(
  "M12 2.5a6.5 6.5 0 0 1 6.5 6.5v3.6l1.7 3.1a1 1 0 0 1-.9 1.5H4.7a1 1 0 0 1-.9-1.5l1.7-3.1V9A6.5 6.5 0 0 1 12 2.5ZM9.2 18.6h5.6a2.8 2.8 0 0 1-5.6 0Z",
);
export const IslandIcon = glyph(
  "M4.5 3.5h15A2.5 2.5 0 0 1 22 6v10a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 16V6a2.5 2.5 0 0 1 2.5-2.5Zm5 2a1.5 1.5 0 0 0 0 3h5a1.5 1.5 0 0 0 0-3ZM8.5 20h7v1.8h-7Z", true,
);
export const ComposerIcon = glyph(
  "M5 3.5h14a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-6.5L7.5 21v-3.5H5a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3Zm1.5 4.3v1.8h11V7.8Zm0 3.5v1.8h7v-1.8Z", true,
);
export const CupIcon = glyph(
  "M3.5 6.5h13v6.5a5.5 5.5 0 0 1-5.5 5.5H9A5.5 5.5 0 0 1 3.5 13ZM17.5 8h.75a3.25 3.25 0 0 1 0 6.5h-1.4c.3-.6.5-1.2.6-1.8h.8a1.45 1.45 0 0 0 0-2.9h-.75ZM2.5 19.8h15v1.8h-15Z", true,
);
export const ShieldIcon = glyph(
  "M12 2.3 20 5.3v6.2c0 5.1-3.4 8.9-8 10.2-4.6-1.3-8-5.1-8-10.2V5.3Zm3.9 6.6-5.1 5.1-2.6-2.6-1.3 1.3 3.9 3.9 6.4-6.4Z", true,
);
export const ChangelogIcon = glyph(
  "M4.5 3.5h10A2.5 2.5 0 0 1 17 6v14.5H4.5A2.5 2.5 0 0 1 2 18V6a2.5 2.5 0 0 1 2.5-2.5ZM5 6.5v4.3h6.5V6.5ZM5 12.8v1.6h9v-1.6ZM5 16.1v1.6h9v-1.6ZM18.5 8.5H20A2 2 0 0 1 22 10.5v8a2 2 0 0 1-2 2h-1.5Z", true,
);
export const InfoIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm0 3.8a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6Zm-.9 4.1v7h1.8v-7Z", true,
);
export const MacIcon = glyph(
  "M5.5 4h13A1.5 1.5 0 0 1 20 5.5V15H4V5.5A1.5 1.5 0 0 1 5.5 4ZM6 6v7h12V6ZM2 16.5h20v.5a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 17Z", true,
);
export const LinuxIcon = glyph(
  "M12 2.5c-2.6 0-4.3 2.1-4.3 5 0 1.3-.5 2.3-1.3 3.5-1.1 1.7-2.1 3.6-2.1 5.6 0 3 3.5 4.9 7.7 4.9s7.7-1.9 7.7-4.9c0-2-1-3.9-2.1-5.6-.8-1.2-1.3-2.2-1.3-3.5 0-2.9-1.7-5-4.3-5Zm0 8.7c-1.9 0-3.3 2.1-3.3 4.5S10.1 20 12 20s3.3-1.9 3.3-4.3-1.4-4.5-3.3-4.5ZM10.4 5.9a.95.95 0 1 0 0 1.9.95.95 0 0 0 0-1.9Zm3.2 0a.95.95 0 1 0 0 1.9.95.95 0 0 0 0-1.9ZM10.8 8.6h2.4L12 10.1Z", true,
);
export const WindowsIcon = glyph(
  "M3 5.2 10.4 4v7.2H3ZM11.8 3.8 21 2.5v8.7h-9.2ZM3 12.8h7.4V20L3 18.8ZM11.8 12.8H21v8.7l-9.2-1.3Z",
);
export const CloudIcon = glyph(
  "M7 19.5a5 5 0 0 1-.7-9.95A6.5 6.5 0 0 1 18.6 9a4.75 4.75 0 0 1-.6 10.5Z",
);
export const BoatIcon = glyph(
  "M11.2 2.8v12H4.6Z M12.8 5.6v9.2h5.6Z M2.6 16.6h18.8l-2.3 3.6a1.6 1.6 0 0 1-1.35.75H6.25a1.6 1.6 0 0 1-1.35-.75Z",
);
export const OrganizationIcon = glyph(
  "M4 3h10.5v18H4Zm2.5 2.8v1.8h1.8V5.8Zm3.7 0v1.8H12V5.8ZM6.5 9.4v1.8h1.8V9.4Zm3.7 0v1.8H12V9.4ZM6.5 13v1.8h1.8V13Zm3.7 0v1.8H12V13ZM8 17v4h2.5v-4ZM15.8 8.5H20V21h-4.2Z", true,
);
export const RemoteIcon = glyph(
  "M12 16.2a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8ZM7.9 13.4a5.8 5.8 0 0 1 8.2 0l-1.3 1.3a4 4 0 0 0-5.6 0ZM5 10.5a9.9 9.9 0 0 1 14 0l-1.3 1.3a8.1 8.1 0 0 0-11.4 0ZM2.1 7.6a14 14 0 0 1 19.8 0l-1.3 1.3a12.2 12.2 0 0 0-17.2 0Z",
);
export const ShareIcon = glyph(
  "M18 2.8a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6ZM6 9.2a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6ZM18 15.6a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6ZM7.8 10.6l8.5-4.4.8 1.6-8.5 4.4ZM8.6 11.8l8.5 4.4-.8 1.6-8.5-4.4Z",
);
export const PhoneIcon = glyph(
  "M8 1.5h8A2.5 2.5 0 0 1 18.5 4v16a2.5 2.5 0 0 1-2.5 2.5H8A2.5 2.5 0 0 1 5.5 20V4A2.5 2.5 0 0 1 8 1.5Zm2 2.1a.8.8 0 0 0 0 1.6h4a.8.8 0 0 0 0-1.6ZM10.5 18.4v1.5h3v-1.5Z", true,
);
export const KeyIcon = glyph(
  "M15 2.5a6.5 6.5 0 1 1-2.1 12.65L11.6 16.4H9.5v2.1H7.4v2.1H3v-3.4l6.85-6.85A6.5 6.5 0 0 1 15 2.5Zm1.2 3.3a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z", true,
);
export const UserIcon = glyph(
  "M12 3a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9ZM3.5 20.5c0-4.1 3.8-6.8 8.5-6.8s8.5 2.7 8.5 6.8v.5h-17Z",
);
export const PaletteIcon = glyph(
  "M12 2.5c5.2 0 9.5 3.7 9.5 8.3 0 3-2.4 4.7-5 4.7h-1.6c-.9 0-1.4.9-1 1.7.5.9.4 2.1-.3 2.9-.4.5-1 .9-1.6.9-5.2 0-9.5-4.3-9.5-9.5S6.8 2.5 12 2.5ZM7.3 9.3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm3.1-3.7a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm4.8.4a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", true,
);
export const ZoomIcon = glyph(
  "M10.5 3a7.5 7.5 0 0 1 6 12l4.7 4.7-1.5 1.5-4.7-4.7A7.5 7.5 0 1 1 10.5 3Zm-.9 3.8v2.8H6.8v1.8h2.8v2.8h1.8v-2.8h2.8V9.6h-2.8V6.8Z", true,
);
export const SidePanelIcon = glyph(
  "M5 3.5h14A2.5 2.5 0 0 1 21.5 6v12a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 18V6A2.5 2.5 0 0 1 5 3.5Zm-.5 2v13h9v-13Z", true,
);
export const FolderIcon = glyph(
  "M4.5 4h5l2 2.5h8A2.5 2.5 0 0 1 22 9v9a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 18V6.5A2.5 2.5 0 0 1 4.5 4Z",
);
export const CompassIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm0 2.1c-1.3 1.6-2.1 4.2-2.2 6.5h4.4c-.1-2.3-.9-4.9-2.2-6.5Zm-2.2 8.3c.1 2.3.9 4.9 2.2 6.5 1.3-1.6 2.1-4.2 2.2-6.5Z", true,
);
export const IssueIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19ZM12 5a7 7 0 1 1 0 14 7 7 0 0 1 0-14Zm0 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z", true,
);
export const TagIcon = glyph(
  "M3 4.5A1.5 1.5 0 0 1 4.5 3h7.4l9.1 9.1-8.9 8.9L3 11.9Zm4.5 1.8a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", true,
);
export const ClockIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-.9 4v5.1l4.3 2.55.9-1.55-3.4-2V6.5Z", true,
);
export const CardsIcon = glyph(
  "M4 5.5A2.5 2.5 0 0 1 6.5 3h8A2.5 2.5 0 0 1 17 5.5v11a2.5 2.5 0 0 1-2.5 2.5h-8A2.5 2.5 0 0 1 4 16.5ZM18.5 6.5a2 2 0 0 1 2 2v10a2.5 2.5 0 0 1-2.5 2.5H9a2 2 0 0 1-2-2v-.5h7.5a4 4 0 0 0 4-4Z",
);
export const ChartIcon = glyph(
  "M3.5 13h4v8h-4ZM10 7.5h4V21h-4ZM16.5 3h4v18h-4Z",
);
export const BugIcon = glyph(
  "M12 6a4.5 4.5 0 0 1 4.5 4.5V15a4.5 4.5 0 0 1-9 0v-4.5A4.5 4.5 0 0 1 12 6Zm-.9 3.2v8.3h1.8V9.2ZM8.3 2.9l1.9 2.3-1.4 1.1-1.9-2.3ZM15.7 2.9l1.4 1.1-1.9 2.3-1.4-1.1ZM2.5 11.6h4v1.8h-4ZM17.5 11.6h4v1.8h-4Z", true,
);
export const DownloadIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-.9 4v6.8l-2.6-2.6-1.3 1.3L12 16.8l4.8-4.8-1.3-1.3-2.6 2.6V6.5Z", true,
);
export const FlaskIcon = glyph(
  "M8.5 2.5h7v1.8h-1.2v4.5l5.4 9.4a2.2 2.2 0 0 1-1.9 3.3H6.2a2.2 2.2 0 0 1-1.9-3.3l5.4-9.4V4.3H8.5Zm3 2.1v4.7l-1.6 2.8h4.2l-1.6-2.8V4.6Z", true,
);
export const StarIcon = glyph(
  "m12 2.5 2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8Z",
);
export const MuteIcon = glyph(
  "M2.5 9h4l5-4.5v15l-5-4.5h-4ZM14.8 9.2l1.3-1.3 2.2 2.2 2.2-2.2 1.3 1.3-2.2 2.2 2.2 2.2-1.3 1.3-2.2-2.2-2.2 2.2-1.3-1.3 2.2-2.2Z",
);
export const PointerIcon = glyph(
  "m5 3.5 14 6.4-5.8 2 4.1 6.9-2.4 1.4-4.1-6.9-4.3 4.4Z",
);
export const CameraIcon = glyph(
  "M8.5 4h7L17 6.5h2.5A2.5 2.5 0 0 1 22 9v9a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 18V9a2.5 2.5 0 0 1 2.5-2.5H7ZM12 9.5a3.75 3.75 0 1 0 0 7.5 3.75 3.75 0 0 0 0-7.5Z", true,
);
export const CommitIcon = glyph(
  "M12 7.5a4.5 4.5 0 0 1 4.36 3.6H22v1.8h-5.64a4.5 4.5 0 0 1-8.72 0H2v-1.8h5.64A4.5 4.5 0 0 1 12 7.5Zm0 2.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z", true,
);
export const PullRequestIcon = glyph(
  "M6 2.5a3 3 0 0 1 .9 5.86v7.28a3 3 0 1 1-1.8 0V8.36A3 3 0 0 1 6 2.5ZM18 15.5a3 3 0 1 1-.9.14V9.5a1.5 1.5 0 0 0-1.5-1.5h-1.8v2.5L9.5 7l4.3-3.5v2.7h1.8a3.3 3.3 0 0 1 3.3 3.3v6.14A3 3 0 0 1 18 15.5Z",
);
export const PlayIcon = glyph(
  "M7 4.2a1 1 0 0 1 1.5-.86l11 7.8a1 1 0 0 1 0 1.72l-11 7.8A1 1 0 0 1 7 19.8Z",
);
export const SparkleIcon = glyph(
  "M10.5 2c.6 4.6 2.6 6.6 7.2 7.2-4.6.6-6.6 2.6-7.2 7.2-.6-4.6-2.6-6.6-7.2-7.2C7.9 8.6 9.9 6.6 10.5 2ZM18.5 14.5c.3 2.2 1.3 3.2 3.5 3.5-2.2.3-3.2 1.3-3.5 3.5-.3-2.2-1.3-3.2-3.5-3.5 2.2-.3 3.2-1.3 3.5-3.5Z",
);
export const CheckIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm4.2 6.1-5.6 5.6-2.8-2.8-1.3 1.3 4.1 4.1 6.9-6.9Z", true,
);
export const BoltIcon = glyph(
  "M13.5 2 4.5 13.5h6L9.5 22l9-11.5h-6Z",
);
export const TargetIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm0 2.7a6.8 6.8 0 1 1 0 13.6 6.8 6.8 0 0 1 0-13.6Zm0 2.6a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4Zm0 2.5a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4Z", true,
);
export const FeedbackIcon = glyph(
  "M12 3c5.2 0 9.5 3.6 9.5 8s-4.3 8-9.5 8c-1 0-2-.1-2.9-.4L4 21l1.2-4.1C3.5 15.4 2.5 13.3 2.5 11c0-4.4 4.3-8 9.5-8Zm-4 6.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Zm4 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Zm4 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z", true,
);
export const QuestionIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 1 0 19 9.5 9.5 0 0 1 0-19Zm0 4.2c-2 0-3.5 1.2-3.6 3h2c.1-.7.7-1.2 1.6-1.2.9 0 1.6.6 1.6 1.4 0 .7-.4 1.1-1.2 1.6-.9.5-1.4 1.2-1.4 2.3v.4h2v-.3c0-.6.3-.9 1-1.3 1-.6 1.7-1.4 1.7-2.7 0-1.9-1.6-3.2-3.7-3.2Zm0 9a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z", true,
);
export const WarningIcon = glyph(
  "M10.3 3.4a2 2 0 0 1 3.4 0l8.1 14.1a2 2 0 0 1-1.7 3H3.9a2 2 0 0 1-1.7-3ZM11 9v5.2h2V9Zm1 6.7a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z", true,
);
/// Tailscale's mark in ink: its faint dots at a third, the rest full.
export const TerminalIcon = glyph(
  "M5 3.5h14a3 3 0 0 1 3 3V8H2V6.5a3 3 0 0 1 3-3ZM2 9.6h20v7.9a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Zm4.3 2.6 2.4 2.4-2.4 2.4 1.2 1.2 3.6-3.6-3.6-3.6Zm5.9 4.3v1.7h5.4v-1.7Z", true,
);
export const DrawerIcon = glyph(
  "M5 3.5h14A2.5 2.5 0 0 1 21.5 6v12a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 18V6A2.5 2.5 0 0 1 5 3.5Zm-.5 11v4h15v-4Z", true,
);
export const FontIcon = glyph("M4 4h16v4h-2V6.2h-5v11.6h2.2V20H8.8v-2.2H11V6.2H6V8H4Z");
export const FontSizeIcon = glyph(
  "M7.6 4h2.3l5.3 15.5h-2.1l-1.4-4.2H5.8l-1.4 4.2H2.3Zm1.15 3.3L6.4 13.5h4.7ZM17.8 9.5h1.9l3.3 10h-1.9l-.8-2.4h-3.1l-.8 2.4h-1.9Zm.95 2.8-1 3h2Z", true,
);
export const CursorIcon = glyph("M5 4h7v16H5ZM14 18.2h5V20h-5Z");
export const ScrollbackIcon = glyph("M4 4.5h16v1.8H4ZM4 9.2h16V11H4ZM4 13.9h16v1.8H4ZM4 18.6h10v1.8H4Z");
export const CopyIcon = glyph(
  "M9.5 3h9A2.5 2.5 0 0 1 21 5.5v9a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 7 14.5v-9A2.5 2.5 0 0 1 9.5 3ZM3 8h1.8v10.5c0 .4.3.7.7.7H16V21H5.5A2.5 2.5 0 0 1 3 18.5Z",
);
export const CloseIcon = glyph(
  "M12 2.5a9.5 9.5 0 1 1 0 19 9.5 9.5 0 0 1 0-19ZM8.6 7.3 7.3 8.6l3.4 3.4-3.4 3.4 1.3 1.3 3.4-3.4 3.4 3.4 1.3-1.3-3.4-3.4 3.4-3.4-1.3-1.3-3.4 3.4Z", true,
);
export const PasteIcon = glyph(
  "M9 2.5h6a1 1 0 0 1 1 1V5h1.5A2.5 2.5 0 0 1 20 7.5V19a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 19V7.5A2.5 2.5 0 0 1 6.5 5H8V3.5a1 1 0 0 1 1-1Zm.8 1.8v2h4.4v-2ZM7.5 10.5v1.8h9v-1.8Zm0 3.6v1.8h9v-1.8Zm0 3.6v1.6h5.5v-1.6Z", true,
);
export const HideIcon = glyph(
  "m3.6 2.3 18.1 18.1-1.3 1.3-3.3-3.3A10.4 10.4 0 0 1 12 19.5c-4.6 0-8.3-3-10-7.5a11.8 11.8 0 0 1 3.7-5L2.3 3.6Zm5 7.6a3.5 3.5 0 0 0 4.9 4.9ZM12 4.5c4.6 0 8.3 3 10 7.5a11.8 11.8 0 0 1-2.7 4.1l-3.8-3.8a3.5 3.5 0 0 0-3.8-3.8L9.1 5A10.6 10.6 0 0 1 12 4.5Z", true,
);
export function TailscaleIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden {...props}>
      <path
        opacity={0.3}
        d="M5 2.9a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Zm7 0a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Zm7 0a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2ZM5 16.9a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Zm14 0a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Z"
      />
      <path d="M5 9.9a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Zm7 0a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Zm7 0a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2ZM12 16.9a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Z" />
    </svg>
  );
}

export const ICON_CATEGORIES = ["Sidebar", "Servers", "Rows"] as const;

/// Every icon in the board's order, for the icon page (demo/icons.html).
export const WAIN_ICONS: { name: string; category: (typeof ICON_CATEGORIES)[number]; Icon: Glyph }[] = [
  { name: "servers", category: "Sidebar", Icon: ServersIcon },
  { name: "agents", category: "Sidebar", Icon: AgentsIcon },
  { name: "vault", category: "Sidebar", Icon: VaultIcon },
  { name: "microphone", category: "Sidebar", Icon: MicrophoneIcon },
  { name: "appearance", category: "Sidebar", Icon: AppearanceIcon },
  { name: "spaces", category: "Sidebar", Icon: SpacesIcon },
  { name: "integrations", category: "Sidebar", Icon: IntegrationsIcon },
  { name: "keyboard", category: "Sidebar", Icon: KeyboardIcon },
  { name: "bell", category: "Sidebar", Icon: BellIcon },
  { name: "island", category: "Sidebar", Icon: IslandIcon },
  { name: "composer", category: "Sidebar", Icon: ComposerIcon },
  { name: "terminal", category: "Sidebar", Icon: TerminalIcon },
  { name: "cup", category: "Sidebar", Icon: CupIcon },
  { name: "shield", category: "Sidebar", Icon: ShieldIcon },
  { name: "changelog", category: "Sidebar", Icon: ChangelogIcon },
  { name: "info", category: "Sidebar", Icon: InfoIcon },
  { name: "mac", category: "Servers", Icon: MacIcon },
  { name: "linux", category: "Servers", Icon: LinuxIcon },
  { name: "windows", category: "Servers", Icon: WindowsIcon },
  { name: "cloud", category: "Servers", Icon: CloudIcon },
  { name: "boat", category: "Servers", Icon: BoatIcon },
  { name: "organization", category: "Servers", Icon: OrganizationIcon },
  { name: "remote", category: "Servers", Icon: RemoteIcon },
  { name: "share", category: "Servers", Icon: ShareIcon },
  { name: "phone", category: "Servers", Icon: PhoneIcon },
  { name: "key", category: "Rows", Icon: KeyIcon },
  { name: "user", category: "Rows", Icon: UserIcon },
  { name: "palette", category: "Rows", Icon: PaletteIcon },
  { name: "zoom", category: "Rows", Icon: ZoomIcon },
  { name: "side-panel", category: "Rows", Icon: SidePanelIcon },
  { name: "folder", category: "Rows", Icon: FolderIcon },
  { name: "compass", category: "Rows", Icon: CompassIcon },
  { name: "issue", category: "Rows", Icon: IssueIcon },
  { name: "tag", category: "Rows", Icon: TagIcon },
  { name: "clock", category: "Rows", Icon: ClockIcon },
  { name: "cards", category: "Rows", Icon: CardsIcon },
  { name: "chart", category: "Rows", Icon: ChartIcon },
  { name: "bug", category: "Rows", Icon: BugIcon },
  { name: "download", category: "Rows", Icon: DownloadIcon },
  { name: "flask", category: "Rows", Icon: FlaskIcon },
  { name: "star", category: "Rows", Icon: StarIcon },
  { name: "mute", category: "Rows", Icon: MuteIcon },
  { name: "pointer", category: "Rows", Icon: PointerIcon },
  { name: "camera", category: "Rows", Icon: CameraIcon },
  { name: "commit", category: "Rows", Icon: CommitIcon },
  { name: "pull-request", category: "Rows", Icon: PullRequestIcon },
  { name: "play", category: "Rows", Icon: PlayIcon },
  { name: "sparkle", category: "Rows", Icon: SparkleIcon },
  { name: "check", category: "Rows", Icon: CheckIcon },
  { name: "bolt", category: "Rows", Icon: BoltIcon },
  { name: "target", category: "Rows", Icon: TargetIcon },
  { name: "feedback", category: "Rows", Icon: FeedbackIcon },
  { name: "question", category: "Rows", Icon: QuestionIcon },
  { name: "warning", category: "Rows", Icon: WarningIcon },
  { name: "drawer", category: "Rows", Icon: DrawerIcon },
  { name: "font", category: "Rows", Icon: FontIcon },
  { name: "font-size", category: "Rows", Icon: FontSizeIcon },
  { name: "cursor", category: "Rows", Icon: CursorIcon },
  { name: "scrollback", category: "Rows", Icon: ScrollbackIcon },
  { name: "copy", category: "Rows", Icon: CopyIcon },
  { name: "close", category: "Rows", Icon: CloseIcon },
  { name: "paste", category: "Rows", Icon: PasteIcon },
  { name: "hide", category: "Rows", Icon: HideIcon },
  { name: "tailscale", category: "Servers", Icon: TailscaleIcon },
];
