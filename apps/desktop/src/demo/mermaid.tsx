import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { setMode, setTheme } from "@/hooks/useTheme";
import { THEMES } from "@/lib/theme";
import "streamdown/styles.css";
import "../App.css";

/// A ```mermaid fence in markdown, drawn through the real `Markdown` at the PR
/// panel's width and at a chat's: a diagram in every palette and both modes,
/// the plain code block a broken one falls back to, and a fence streaming in.
/// Paste any PR body into the box to see it drawn the same way.

const SAMPLE = `Opening a pull request in the panel reads its body once, then draws it.

\`\`\`mermaid
sequenceDiagram
  participant R as Reader
  participant P as PR panel
  participant S as wain-serve
  participant G as gh
  R->>P: opens the PR tab
  P->>S: pr_detail(branch)
  S->>G: gh api graphql
  G-->>S: body, labels, reviewers
  S-->>P: PrDetail
  P-->>R: body drawn as markdown
  Note over P,R: a mermaid fence becomes a diagram
\`\`\`

A flowchart next:

\`\`\`mermaid
flowchart LR
  fence["mermaid fence"] --> near{"near the screen?"}
  near -- no --> code["code block"]
  near -- yes --> parse{"parses?"}
  parse -- yes --> svg["diagram"]
  parse -- no --> code
\`\`\`

And one mermaid cannot read, which stays code:

\`\`\`mermaid
sequenceDiagram
  A->> : a message with no one to send it to
\`\`\`
`;

const STREAMED = "Streaming in:\n\n```mermaid\npie title Where a turn's time goes\n  \"model\" : 62\n  \"tools\" : 30\n  \"waiting on you\" : 8\n```\n";

function Streamed() {
  const [shown, setShown] = useState(STREAMED);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!running) return;
    if (shown.length >= STREAMED.length) {
      setRunning(false);
      return;
    }
    const t = setTimeout(() => setShown(STREAMED.slice(0, shown.length + 3)), 30);
    return () => clearTimeout(t);
  }, [running, shown]);

  return (
    <div className="flex flex-col gap-2">
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        onClick={() => {
          setShown("");
          setRunning(true);
        }}
      >
        Stream it
      </Button>
      <Markdown streaming={running}>{shown}</Markdown>
    </div>
  );
}

function Demo() {
  const [text, setText] = useState(SAMPLE);

  return (
    <main className="flex flex-col gap-6 p-8 pb-24 text-foreground">
      <h1 className="text-lg font-medium">Mermaid diagrams in markdown</h1>
      <textarea
        aria-label="Markdown"
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="h-40 w-full max-w-5xl rounded-md border border-border bg-background p-3 font-mono text-xs"
      />
      <div className="flex flex-wrap items-start gap-6">
        <section className="flex w-[420px] flex-col gap-2">
          <h2 className="text-ui text-muted-foreground">PR panel, 420px</h2>
          <div data-testid="pr-width" className="rounded-xl border border-border bg-background p-4 text-chat">
            <Markdown>{text}</Markdown>
          </div>
        </section>
        <section className="flex w-[720px] flex-col gap-2">
          <h2 className="text-ui text-muted-foreground">Chat, 720px</h2>
          <div data-testid="chat-width" className="rounded-xl border border-border bg-background p-4">
            <Markdown>{text}</Markdown>
          </div>
          <div className="rounded-xl border border-border bg-background p-4">
            <Streamed />
          </div>
        </section>
      </div>
    </main>
  );
}

// `?mode=dark&theme=default` opens on that pick, for a screenshot taken without a click.
const query = new URLSearchParams(location.search);
const mode = query.get("mode");
if (mode === "light" || mode === "dark") setMode(mode);
const theme = THEMES.find((t) => t.id === query.get("theme"));
if (theme) setTheme(theme.id);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      <Demo />
      <DemoThemeBar />
    </TooltipProvider>
  </React.StrictMode>,
);
