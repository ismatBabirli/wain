// The in-app `gh` sign-in dialog (#530) and the setup rows, each state
// mounted as it ships. `?state=waiting|code|failure` opens the dialog in
// that state (the code state takes keyboard focus, selected, as it does on
// arrival); `?state=rows` draws the setup failed rows as horizontal
// checklist rows with their next steps and manual links, then the GitHub
// row's sign-in sentence and its signed-in name.

import React from "react";
import ReactDOM from "react-dom/client";

import AgentIcon from "@/components/AgentIcon";
import GitHubIcon from "@/components/GitHubIcon";
import { FailedSetupRow, SetupCard } from "@/components/onboarding/Onboarding";
import { GhSignInDialog, type GhPhase } from "@/components/onboarding/GhSignIn";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import "../App.css";

const query = new URLSearchParams(location.search);
const state = query.get("state") ?? "code";
const dialog: GhPhase = state === "waiting" || state === "failure" ? state : "code";

function Rows() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-black px-10 py-16 text-white">
      <div className="flex w-full max-w-[1040px] flex-col gap-[2px]">
        <FailedSetupRow
          icon={<AgentIcon harness="claude_code" className="size-5 text-white/90" />}
          label="Claude Code"
          error="Finish the install in the terminal"
          onAct={() => {}}
        />
        <FailedSetupRow
          icon={<AgentIcon harness="claude_code" className="size-5 text-white/90" />}
          label="Claude Code"
          error="Claude Code needs Git for Windows to run."
          onAct={() => {}}
        />
        <FailedSetupRow
          icon={<AgentIcon harness="claude_code" className="size-5 text-white/90" />}
          label="Claude Code"
          error="Claude Code needs Git for Windows. Install it from git-scm.com."
          onAct={() => {}}
        />
        <FailedSetupRow
          icon={<AgentIcon harness="pi" className="size-5 text-white/90" />}
          label="pi"
          error="pi needs Node.js 22.19 or newer. Install it from nodejs.org."
          onAct={() => {}}
        />
        <SetupCard
          wide
          icon={<GitHubIcon className="size-8 text-white/90" />}
          label="GitHub CLI"
          state="signin"
          error={null}
          detail="Sign in to use pull requests and checks."
          actionLabel="Sign in"
          onAct={() => {}}
        />
        <SetupCard
          wide
          icon={<GitHubIcon className="size-8 text-white/90" />}
          label="GitHub CLI"
          state="ready"
          error={null}
          detail="Signed in as @demo-user"
          onAct={() => {}}
        />
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      {state === "rows" ? (
        <Rows />
      ) : (
        <>
          <div className="min-h-screen bg-black" />
          <GhSignInDialog
            open
            phase={dialog}
            code="9497-68A4"
            error="Failed to log in to github.com: timed out waiting for the browser flow to finish"
            onCancel={() => {}}
            onRetry={() => {}}
            onOpen={() => {}}
          />
        </>
      )}
      <DemoThemeBar />
    </TooltipProvider>
  </React.StrictMode>,
);
