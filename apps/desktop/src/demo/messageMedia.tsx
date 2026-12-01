import React from "react";
import ReactDOM from "react-dom/client";

import AssistantMessage from "@/components/chat/AssistantMessage";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import "streamdown/styles.css";
import "../App.css";

/// The real `AssistantMessage`, for one viewer paging through every picture
/// and recording in an agent's message: screenshots under separate paragraphs,
/// a row of phone shots, a web image and a recording. A recording's full-screen
/// button opens the same viewer; in a message holding only a recording it goes
/// full screen on its own. Each message keeps a viewer of its own.
///
/// The recording is the bots video's VP9 clip, since the session browser plays
/// no H.264 and WebKitGTK plays none at all.

const svg = (w: number, h: number, fill: string, label: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
  `<rect width="${w}" height="${h}" fill="${fill}"/>` +
  `<text x="50%" y="50%" fill="#fff" font-family="sans-serif" font-size="${Math.round(w / 9)}" text-anchor="middle" dominant-baseline="middle">${label}</text></svg>`;

/// Keyed on the file name each path ends in, so the viewer shows which one is open.
const PICTURES: Record<string, string> = {
  before: svg(1440, 900, "#7f1d1d", "1 · before"),
  after: svg(1440, 900, "#14532d", "2 · after"),
  "phone-light": svg(390, 844, "#1e3a8a", "3 · light"),
  "phone-dark": svg(390, 844, "#111827", "4 · dark"),
  settings: svg(1200, 800, "#4c1d95", "settings"),
};

const RECORDING = "/demo/bots-video/changelog.mp4";

// `fileSrc` hands every local path to Tauri's `convertFileSrc`, which asks this.
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  convertFileSrc: (path: string) => {
    if (path.endsWith(".mp4")) return RECORDING;
    const name = path.split("/").pop()!.replace(/\.\w+$/, "");
    // Percent-encoded, since `btoa` writes the labels' "·" as one Latin-1 byte
    // and the browser refuses an SVG that is not UTF-8.
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(PICTURES[name] ?? PICTURES.settings)}`;
  },
  invoke: async (cmd: string) => {
    throw new Error(`demo: nothing stubbed for ${cmd}`);
  },
};

const REC = "/home/demo/.wain/browser/recordings/s1";

const MANY = `I checked the sign-in page at both widths.

The page before the fix, with the button clipped:

${REC}/before.png

After the fix, on a desktop window:

${REC}/after.png

The phone shots side by side:

![phone light](/home/demo/shots/phone-light.png) ![phone dark](/home/demo/shots/phone-dark.png)

The whole flow, recorded:

${REC}/flow.mp4

And the homepage it lands on:

![homepage](${location.origin}/demo/bots-video/homepage.jpg)
`;

const ONE = `The next turn, one picture of its own:

![settings](/home/demo/shots/settings.png)`;

const ALONE = `Only a recording here, so full screen is the player's own:

/home/demo/.wain/browser/recordings/s2/alone.mp4`;

function Message({ label, text }: { label: string; text: string }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-ui text-muted-foreground">{label}</h2>
      <div className="rounded-xl border border-border bg-background p-4">
        <AssistantMessage text={text} />
      </div>
    </section>
  );
}

function Demo() {
  return (
    <main className="flex max-w-3xl flex-col gap-6 p-8 pb-24 text-foreground">
      <h1 className="text-lg font-medium">One viewer for a message's pictures and recordings</h1>
      <Message label="Six items: two screenshots, a row of two, a recording, a web image" text={MANY} />
      <Message label="A second message: its own viewer" text={ONE} />
      <Message label="A recording alone" text={ALONE} />
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      <Demo />
      <DemoThemeBar />
    </TooltipProvider>
  </React.StrictMode>,
);
