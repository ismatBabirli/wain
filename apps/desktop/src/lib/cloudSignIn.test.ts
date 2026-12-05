import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => null, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: async () => {} }));

// What the Cloud machine answers, per command.
const answers: Record<string, unknown> = {};
vi.mock("@/lib/transport", async (original) => ({
  ...(await original<typeof import("@/lib/transport")>()),
  invoke: async (cmd: string) => {
    const a = answers[cmd];
    if (a instanceof Error) throw a;
    return a;
  },
}));

const cloud = await import("./cloud");
const MACHINE = "cloud-m";

const terminal = { id: "t-1", sessionId: "s1", private: true } as never;
const status = (way: "key" | "machine" | null, signingIn: boolean, needed: boolean) => [
  { harness: "claude_code", way, signingIn, needed },
  { harness: "codex", way: null, signingIn: false, needed: true },
];

/// A held Cloud task whose agent needs a sign-in, its machine placed.
function held(sessionId = "s1") {
  cloud.beginStart({
    sessionId,
    repo: "plorigo/wain",
    size: "8cpu-16gb",
    org: { id: "o1", name: "Plorigo" },
    harness: "claude_code",
    projectPath: "/p",
    eventId: `p-${sessionId}`,
    message: "hi",
    attachments: [],
    baseRef: null,
    placed: null,
  } as never);
  cloud.notePlaced(sessionId, { machine: MACHINE, path: "/home/wain/p", projects: [] } as never);
  cloud.askSignIn(sessionId);
}

async function signingIn(sessionId = "s1") {
  held(sessionId);
  answers.cloud_agent_sign_in = { terminal, url: null };
  await cloud.startSignIn(sessionId, () => {});
  expect(cloud.startOf(sessionId)?.signIn).toBe("signing_in");
}

describe("a Cloud task's sign-in (#257)", () => {
  beforeEach(() => {
    for (const k of Object.keys(answers)) delete answers[k];
    cloud.endStart("s1");
  });

  it("sends the prompt where the machine says the agent is signed in already", async () => {
    held();
    answers.cloud_agent_sign_in = { terminal: null, url: null };
    const sent: string[] = [];
    await cloud.startSignIn("s1", (id) => sent.push(id));
    expect(sent).toEqual(["s1"]);
  });

  it("sends the prompt on a reconnect that finds the agent signed in", async () => {
    await signingIn();
    answers.cloud_agent_sign_ins = status("machine", false, false);
    const sent: string[] = [];
    await cloud.recheckSignIns(MACHINE, (id) => sent.push(id));
    expect(sent).toEqual(["s1"]);
  });

  it("puts the card back where the login ended unheard without signing in", async () => {
    await signingIn();
    answers.cloud_agent_sign_ins = status(null, false, true);
    const sent: string[] = [];
    await cloud.recheckSignIns(MACHINE, (id) => sent.push(id));
    expect(sent).toEqual([]);
    expect(cloud.startOf("s1")?.signIn).toBe("needed");
  });

  it("leaves a login still running, another machine's reconnect, and an unreadable status alone", async () => {
    await signingIn();
    const sent: string[] = [];
    answers.cloud_agent_sign_ins = status(null, true, true);
    await cloud.recheckSignIns(MACHINE, (id) => sent.push(id));
    answers.cloud_agent_sign_ins = status("machine", false, false);
    await cloud.recheckSignIns("other", (id) => sent.push(id));
    answers.cloud_agent_sign_ins = new Error("offline");
    await cloud.recheckSignIns(MACHINE, (id) => sent.push(id));
    expect(sent).toEqual([]);
    expect(cloud.startOf("s1")?.signIn).toBe("signing_in");
  });
});
