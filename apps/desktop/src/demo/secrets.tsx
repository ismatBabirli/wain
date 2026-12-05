import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useEffect, useRef, useState, type ReactNode } from "react";
import ReactDOM from "react-dom/client";

import EventRow from "@/components/chat/EventRow";
import PermissionRequest from "@/components/chat/PermissionRequest";
import SecretRequest, { SecretGroupRequest } from "@/components/chat/SecretRequest";
import SecretsSettings, { SecretDialog } from "@/components/settings/SecretsSettings";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { SecretPartiesContext, type SecretParties } from "@/hooks/useSecretParties";
import type { SecretRequestedPayload } from "@/lib/transcript";
import type { AgentEvent, ServerInfo, SecretTask } from "@/types/events";
import "../App.css";

/// Every state of a secret card, the lines a closed one leaves, and Settings →
/// Vault, through the real components. The server is faked in the page:
/// answering a card waits as the round trip would and changes nothing else.

const TASK = "01a21700-demo-task-log-gh-in";
const BOT_CHAT = "01a21700-demo-bot-chat";
const REMOTE_TASK = "01a21700-demo-remote-task";
const SHARING = "01a21700-demo-sharing";
const BOT = { id: "01a213f2-8a97-775f-b633-8793b2e29311", title: "Wain Bot", avatar: { shape: "round", hue: 210 } };

const parties: SecretParties = {
  botOf: () => BOT,
  open: (party) => console.info("open", party.title),
  browserOf: (sessionId) => sessionId,
  showBrowser: (sessionId) => console.info("browser", sessionId),
  showChat: (sessionId) => console.info("chat", sessionId),
  showTerminal: (sessionId, id) => console.info("terminal", sessionId, id),
};

const SERVERS: ServerInfo[] = [
  { id: "remotebox", name: "remotebox", status: "connected" } as ServerInfo,
];
const SAVED: Record<string, { name: string; modified: string; always?: boolean }[]> = {
  local: [
    { name: "GITHUB_TOKEN", modified: "2026-11-20T09:12:00Z", always: true },
    { name: "NPM_TOKEN", modified: "2026-11-02T16:40:00Z" },
    { name: "OPENAI_API_KEY", modified: "2026-10-28T11:05:00Z" },
  ],
  remotebox: [{ name: "CLOUDFLARE_API_TOKEN", modified: "2026-11-24T18:30:00Z" }],
};

mockIPC(async (cmd, args) => {
  const call =
    cmd === "server_invoke"
      ? (args as { server: string; cmd: string; args: Record<string, unknown> })
      : { server: "local", cmd, args: args as Record<string, unknown> };
  switch (call.cmd) {
    case "list_servers":
      return SERVERS;
    case "local_server":
      return null;
    case "list_secrets":
      return SAVED[call.server] ?? [];
    case "answer_secret_requests":
      // The Sharing card's answer never lands, so it stays mid-send for a still.
      if (call.args.sessionId === SHARING) return new Promise(() => {});
      await new Promise((r) => setTimeout(r, 600));
      return null;
    case "answer_secret_request":
    case "save_secret":
    case "delete_secret":
    case "set_secret_always":
      await new Promise((r) => setTimeout(r, 600));
      return null;
    default:
      return null;
  }
});

let seq = 0;
const event = (sessionId: string, payload: unknown): AgentEvent =>
  ({
    id: `e${seq}`,
    sessionId,
    harness: "claude_code",
    seq: seq++,
    ts: new Date().toISOString(),
    turnId: null,
    subagent: null,
    payload,
  }) as AgentEvent;

const remote = { sessionId: REMOTE_TASK, title: "Deploy the worker", machine: "remotebox", machineId: "remotebox", requestId: "r1" };
const answered = (sessionId: string, outcome: string, extra: Record<string, unknown> = {}) =>
  event(sessionId, { type: "secret_answered", requestId: `a${seq}`, name: "GITHUB_TOKEN", outcome, ...extra });

const ROWS: { label: string; event: AgentEvent }[] = [
  { label: "Pasted", event: answered(TASK, "saved") },
  { label: "Declined", event: answered(TASK, "declined") },
  { label: "Used a saved one", event: answered(TASK, "used", { kept: true }) },
  { label: "Used without asking", event: answered(TASK, "used", { kept: true, always: true, auto: true }) },
  { label: "Bot's chat: sent to a task elsewhere", event: answered(BOT_CHAT, "used", { kept: true, task: remote }) },
  { label: "Bot's chat: declined for a task", event: answered(BOT_CHAT, "declined", { task: remote }) },
  {
    label: "The task's own chat, on its machine",
    event: event(REMOTE_TASK, { type: "secret_requested", requestId: "r1", name: "GITHUB_TOKEN", reason: "Sign gh in", bot: true }),
  },
];

/// "Payment keys": three names one `wain secret request` asked together.
/// STRIPE_SECRET_KEY is saved, beside a test key, so its row opens on Use saved.
function paymentKeys(group: string, task?: SecretTask): SecretRequestedPayload[] {
  return ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "REVENUECAT_API_KEY"].map((name) => ({
    type: "secret_requested" as const,
    requestId: `${group}-${name}`,
    name,
    label: "Payment keys",
    reason: "To test the paywall against Stripe's test mode.",
    group,
    ...(task ? { task: { ...task, requestId: `${group}-${name}` } } : {}),
    ...(name === "STRIPE_SECRET_KEY" ? { savedNames: ["STRIPE_SECRET_KEY", "STRIPE_TEST_SECRET_KEY"], closest: "STRIPE_SECRET_KEY" } : {}),
  }));
}

type Step = { fill: string } | { press: string };

/// A card driven on load the way a reader would: `fill` pastes a made-up value
/// into the row of that name, `press` clicks the button so named.
function Driven({ steps, children }: { steps: Step[]; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A timer, not a frame: the session browser's page is hidden and paints none.
    const frame = () => new Promise((r) => setTimeout(r, 50));
    // StrictMode runs this twice; a second pass would press every switch back off.
    let live = true;
    void (async () => {
      await frame();
      for (const step of steps) {
        const root = ref.current;
        if (!root || !live) return;
        if ("fill" in step) {
          const input = root.querySelector<HTMLInputElement>(`input[name$="-${step.fill}"]`);
          if (!input) continue;
          // React reads the native setter's value, not a plain assignment.
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "demo-value-not-a-secret");
          input.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
          const button = [...root.querySelectorAll("button")].find(
            (b) => b.getAttribute("aria-label") === step.press || b.textContent?.trim() === step.press,
          );
          button?.click();
        }
        await frame();
      }
    })();
    return () => {
      live = false;
    };
  }, [steps]);
  return <div ref={ref}>{children}</div>;
}

const FILLED: Step[] = [{ fill: "STRIPE_WEBHOOK_SECRET" }, { press: "Save STRIPE_WEBHOOK_SECRET to Vault" }];
const DECLINED: Step[] = [...FILLED, { press: "Decline REVENUECAT_API_KEY" }];
const SHARED: Step[] = [...DECLINED, { press: "Share" }];
const PICKING: Step[] = [{ press: "Pick another saved secret for STRIPE_SECRET_KEY" }];
/// `?pick` opens it on load: the dialog covers the page, so not by default.
const PICK = new URLSearchParams(location.search).has("pick");
const devServer = { sessionId: "01a21700-demo-stripe-task", title: "Add the Stripe paywall", machine: "Dev server", machineId: "dev", requestId: "" };

/// A card already switched to its paste field, as clicking Paste a new one leaves it.
function Pasting({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const button = [...(ref.current?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Paste a new one");
    button?.click();
  }, []);
  return <div ref={ref}>{children}</div>;
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 px-6">
      <div className="border-t border-border pt-4">
        <h2 className="text-ui font-medium">{title}</h2>
        {note && <p className="text-ui text-muted-foreground">{note}</p>}
      </div>
      {children}
    </section>
  );
}

/// Settings' two dialogs, the real one each time; `?dialog=add` or
/// `?dialog=replace` opens one on load for a screenshot.
function Dialogs() {
  const [open, setOpen] = useState(() => new URLSearchParams(location.search).get("dialog"));
  const saved = SAVED.local;
  return (
    <div className="flex gap-2">
      <Button variant="secondary" size="sm" onClick={() => setOpen("add")}>
        Add secret
      </Button>
      <Button variant="secondary" size="sm" onClick={() => setOpen("replace")}>
        Replace NPM_TOKEN
      </Button>
      {open === "add" && <SecretDialog server="local" saved={saved} onClose={() => setOpen(null)} />}
      {open === "replace" && (
        <SecretDialog server="local" secret={saved[1]} saved={saved} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

function Demo() {
  const base = { requestId: "q", url: "https://github.com/settings/tokens" };
  return (
    <TooltipProvider>
      <SecretPartiesContext value={parties}>
        <div className="mx-auto flex max-w-3xl flex-col gap-8 px-0 py-10 pb-28">
          <div className="flex flex-col gap-1 px-6">
            <h1 className="text-lg font-medium">Secrets</h1>
            <p className="text-ui text-muted-foreground">
              The real card, lines and Settings page. Answering waits as the server would and changes nothing else.
            </p>
          </div>

          <Section title="Beside a permission card" note="The real PermissionRequest first, then a first ask, as they would stack in a chat.">
            <div className="flex flex-col gap-4">
              <PermissionRequest
                description="Install wrangler in apps/upload-worker"
                argument="pnpm add -D wrangler"
                options={[
                  { id: "once", label: "Allow once", kind: "once", behavior: "allow" },
                  { id: "rule", label: "Always allow pnpm add", kind: "always_rule", behavior: "allow" },
                  { id: "deny", label: "Deny", kind: "deny", behavior: "deny" },
                ]}
                onRespond={() => {}}
              />
              <SecretRequest sessionId={TASK} {...base} name="CLOUDFLARE_API_TOKEN" reason="Deploy with wrangler" url="https://dash.cloudflare.com/profile/api-tokens" autoFocus={false} />
            </div>
          </Section>

          <Section title="First ask" note="Nothing saved on the machine. Asked in its own chat, so no name row: × sits beside the title.">
            <SecretRequest sessionId={TASK} {...base} name="GITHUB_TOKEN" reason="Sign gh in" autoFocus={false} />
          </Section>

          <Section title="Saved" note="GITHUB_TOKEN is saved, so one click; the arrow picks another saved one.">
            <SecretRequest
              sessionId={TASK}
              {...base}
              name="GITHUB_TOKEN"
              reason="Sign gh in"
              savedNames={["GITHUB_TOKEN", "NPM_TOKEN", "OPENAI_API_KEY"]}
              closest="GITHUB_TOKEN"
              autoFocus={false}
            />
          </Section>

          <Section title="Paste a new one" note="After Paste a new one: the field, and Use saved to go back.">
            <Pasting>
              <SecretRequest
                sessionId={TASK}
                {...base}
                name="GITHUB_TOKEN"
                reason="Sign gh in"
                savedNames={["GITHUB_TOKEN", "NPM_TOKEN", "OPENAI_API_KEY"]}
                closest="GITHUB_TOKEN"
                autoFocus={false}
              />
            </Pasting>
          </Section>

          <Section title="Eight saved" note="More than six saved, so the ⌄ dialog opens with a search.">
            <SecretRequest
              sessionId={TASK}
              {...base}
              name="GITHUB_TOKEN"
              reason="Sign gh in"
              savedNames={["AWS_ACCESS_KEY_ID", "CLOUDFLARE_API_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "OPENAI_API_KEY", "SENTRY_AUTH_TOKEN", "STRIPE_SECRET_KEY"]}
              closest="GITHUB_TOKEN"
              autoFocus={false}
            />
          </Section>

          <Section title="Name mismatch" note="The agent asked for GH_TOKEN; GITHUB_TOKEN is the nearest saved. The agent gets it as GH_TOKEN.">
            <SecretRequest
              sessionId={TASK}
              {...base}
              name="GH_TOKEN"
              reason="Sign gh in"
              savedNames={["GITHUB_TOKEN", "NPM_TOKEN", "OPENAI_API_KEY"]}
              closest="GITHUB_TOKEN"
              autoFocus={false}
            />
          </Section>

          <Section title="Bot's card for a task on another machine" note="In the bot's chat, asked by one of its tasks, so the task is named above the title; the value goes to remotebox.">
            <SecretRequest
              sessionId={BOT_CHAT}
              requestId="q"
              name="CLOUDFLARE_API_TOKEN"
              reason="Deploy with wrangler"
              url="https://dash.cloudflare.com/profile/api-tokens"
              task={remote}
              autoFocus={false}
            />
          </Section>

          <Section title="Several in one card" note="wain secret request STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET REVENUECAT_API_KEY --label 'Payment keys': a row each, one Share. STRIPE_SECRET_KEY is saved, so its row opens on Use saved.">
            <SecretGroupRequest sessionId={TASK} asks={paymentKeys("g1")} autoFocus={false} />
          </Section>

          <Section title="Several: one filled, Share waiting" note="The webhook secret is pasted and saved to the Vault; REVENUECAT_API_KEY is still empty, so Share waits.">
            <Driven steps={FILLED}>
              <SecretGroupRequest sessionId={TASK} asks={paymentKeys("g2")} autoFocus={false} />
            </Driven>
          </Section>

          <Section title="Several: one row declined" note="REVENUECAT_API_KEY folds to its struck-out name with Undo, and goes out with Share. The rest are ready.">
            <Driven steps={DECLINED}>
              <SecretGroupRequest sessionId={TASK} asks={paymentKeys("g3")} autoFocus={false} />
            </Driven>
          </Section>

          <Section title="Several: sharing" note="Share reads Sharing… and the rest of the card dims until the answer lands.">
            <Driven steps={SHARED}>
              <SecretGroupRequest sessionId={SHARING} asks={paymentKeys("g4")} autoFocus={false} />
            </Driven>
          </Section>

          <Section title="Several: answered" note="The card goes; a line per secret takes its place, the declined one included.">
            <div className="flex flex-col gap-1">
              {[
                answered(BOT_CHAT, "used", { name: "STRIPE_SECRET_KEY", kept: true, task: devServer }),
                answered(BOT_CHAT, "saved", { name: "STRIPE_WEBHOOK_SECRET", kept: true, task: devServer }),
                answered(BOT_CHAT, "declined", { name: "REVENUECAT_API_KEY", task: devServer }),
              ].map((e) => (
                <EventRow key={e.id} event={e} resultByCallId={new Map()} />
              ))}
            </div>
          </Section>

          <Section title="Several, for a task on another machine" note="In the bot's chat, asked by its task on Dev server: the task and its machine above the title, and the values go there.">
            <SecretGroupRequest sessionId={BOT_CHAT} asks={paymentKeys("g5", devServer)} autoFocus={false} />
          </Section>

          <Section title="Several: pick another saved secret" note="The ⌄ beside Use saved opens the saved secrets on this machine; ?pick opens it on load.">
            <Driven steps={PICK ? PICKING : []}>
              <SecretGroupRequest sessionId={TASK} asks={paymentKeys("g6")} autoFocus={false} />
            </Driven>
          </Section>

          <Section title="Lines a closed card leaves" note="Same size as Started a new task; chips open their chat.">
            <div className="flex flex-col gap-4">
              {ROWS.map((r) => (
                <div key={r.event.id} className="flex flex-col gap-1">
                  <span className="text-[11px] tracking-wide text-muted-foreground/70 uppercase">{r.label}</span>
                  <EventRow event={r.event} resultByCallId={new Map()} />
                </div>
              ))}
            </div>
          </Section>

          <Section title="Settings → Vault" note="The machine picker at the top; the bot button lets agents use it without asking; ⋯ holds Replace and Delete, Replace and Add secret open the dialogs below.">
            <div className="max-w-xl rounded-xl border border-border p-6">
              <SecretsSettings />
            </div>
          </Section>
          <Section title="Add and replace dialogs" note="Add takes a name; Replace keeps it fixed. A name already saved says it will be replaced.">
            <Dialogs />
          </Section>
        </div>
        <DemoThemeBar />
      </SecretPartiesContext>
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
