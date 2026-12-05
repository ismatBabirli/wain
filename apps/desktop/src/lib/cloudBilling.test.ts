import { describe, expect, it } from "vitest";

import {
  billingAlert,
  billingUrl,
  headerButtons,
  hours,
  meter,
  monthName,
  planDetail,
  planInfo,
  planStrip,
  planTitle,
  spendersLine,
  tryState,
  usageBars,
  usageEnds,
  usageTitle,
  type BillingSummary,
  type BillingUsage,
} from "@/lib/cloudBilling";

const NOW = new Date("2026-12-04T15:00:00Z");

const usage: BillingUsage = {
  from: "2026-12-01T00:00:00.000Z",
  to: "2027-01-01T00:00:00.000Z",
  days: [250, 410, 180, 270, ...Array(27).fill(0)],
  totalCents: 1380,
  sizes: [
    { size: "4cpu-8gb", seconds: 96 * 3600, cents: 960 },
    { size: "8cpu-16gb", seconds: 21 * 3600, cents: 420 },
  ],
  spenders: [
    { key: "a", kind: "task", title: "Fix the login redirect loop", by: "Senior Engineer", size: "8cpu-16gb", seconds: 14 * 3600, cents: 280 },
    { key: "b", kind: "task", title: "Redo the settings cards", by: "Ismat", size: "4cpu-8gb", seconds: 22 * 3600, cents: 220 },
  ],
};

/// Plorigo on Plus, as the light board draws it.
const plus: BillingSummary = {
  organization: { id: "org1", name: "Plorigo" },
  plan: { id: "plus", name: "Plus", priceCents: 2000 },
  period: { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" },
  renewsAt: "2027-01-01T00:00:00.000Z",
  endsAt: null,
  nextPlan: null,
  includedCents: 2000,
  includedUsedCents: 1380,
  creditCents: 2500,
  leftCents: 3120,
  left: "$31.20 left · about 312 hours at 4 vCPU",
  trial: { open: false, on: false, cents: 500 },
  warning: null,
  deletesAt: null,
  lapsedAt: null,
  ended: null,
  usage,
  manage: true,
};

/// Free since 1 Jan, nothing left, deleted on 31 Jan.
const lapsing: BillingSummary = {
  ...plus,
  plan: { id: "free", name: "Free", priceCents: 0 },
  period: { start: "2027-01-01T00:00:00.000Z", end: "2027-02-01T00:00:00.000Z" },
  renewsAt: null,
  includedCents: 0,
  includedUsedCents: 0,
  creditCents: 0,
  leftCents: 0,
  left: "$0.00 left · about 0 hours at 4 vCPU",
  deletesAt: "2027-01-31T00:00:00.000Z",
  ended: { plan: "Plus", at: "2027-01-01T00:00:00.000Z" },
  usage: null,
};

describe("the plan row", () => {
  it("names the plan and its price, and when it renews", () => {
    expect(planTitle(plus)).toBe("Plus · $20 a month, plus tax");
    expect(planDetail(plus, NOW)).toBe("Renews 1 Jan");
    expect(planDetail(plus, new Date("2026-03-01T00:00:00Z"))).toBe("Renews 1 Jan 2027");
    expect(headerButtons(plus, NOW)).toBe(true);
    expect(billingUrl("https://wainhq.com/", "plorigo")).toBe("https://wainhq.com/app/plorigo/billing");
  });

  it("says a cancelled plan ends, and a changed one moves", () => {
    const at = new Date("2026-12-20T00:00:00Z");
    expect(planDetail({ ...plus, renewsAt: null, endsAt: "2027-01-01T00:00:00.000Z" }, new Date("2027-01-01"))).toBe(
      "Plus ends 1 Jan. Plorigo moves to Free and keeps its credit.",
    );
    expect(planDetail({ ...plus, nextPlan: "pro" }, at)).toBe("Moves to Pro on 1 Jan");
  });

  it("offers the trial to a manager on Free with nothing, and only there", () => {
    const free: BillingSummary = { ...lapsing, deletesAt: null, ended: null, trial: { open: true, on: false, cents: 500 } };
    expect(tryState(free)).toBe(true);
    expect(planTitle(free)).toBe("Free");
    expect(planDetail(free, NOW)).toBe("A $1 card check, refunded at once.");
    expect(headerButtons(free, NOW)).toBe(false);
    expect(tryState({ ...free, manage: false })).toBe(false);
    expect(tryState({ ...free, creditCents: 500, leftCents: 500 })).toBe(false);
  });

  it("says the trial is on, and fills its bar against the trial", () => {
    const trial: BillingSummary = {
      ...lapsing,
      deletesAt: null,
      ended: null,
      trial: { open: false, on: true, cents: 500 },
      creditCents: 90,
      leftCents: 90,
      left: "$0.90 left · about 9 hours at 4 vCPU",
      warning: { kind: "low", text: "Chatale AI has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU." },
    };
    expect(planDetail(trial, NOW)).toBe("On the $5 trial");
    expect(meter(trial)).toEqual({
      amount: "$0.90 left",
      hours: "· about 9 hours at 4 vCPU",
      used: 0.82,
      tone: "warn",
      start: "$4.10 of $5.00 used",
      end: null,
    });
    expect(planStrip(trial, NOW)).toEqual({ tone: "warn", text: trial.warning!.text, buttons: false });
  });
});

describe("the balance", () => {
  it("fills against the plan's included time, credit at the end", () => {
    expect(meter(plus)).toEqual({
      amount: "$31.20 left",
      hours: "· about 312 hours at 4 vCPU",
      used: 0.69,
      tone: "normal",
      start: "$13.80 of $20.00 used",
      end: "$25.00 credit",
    });
  });

  it("drops the hours and the credit at $0, and turns red", () => {
    const out: BillingSummary = {
      ...plus,
      includedUsedCents: 2000,
      creditCents: 0,
      leftCents: 0,
      left: "$0.00 left · about 0 hours at 4 vCPU",
      warning: { kind: "out", text: "Plorigo is out of Cloud time. Its Cloud machines are paused." },
    };
    expect(meter(out)).toMatchObject({ amount: "$0.00 left", hours: null, used: 1, tone: "out", end: null });
    expect(planStrip(out, NOW)).toEqual({ tone: "out", text: "Plorigo is out of Cloud time. Its Cloud machines are paused.", buttons: false });
  });

  it("draws no bar for credit alone", () => {
    expect(meter(lapsing)).toMatchObject({ used: null, start: "No credit", end: null });
    expect(meter({ ...lapsing, creditCents: 2500, leftCents: 2500 })).toMatchObject({ used: null, start: "$25.00 credit" });
  });

  it("says credit took over, and tells a member who to ask", () => {
    const credit = "Plus's $20 is used up. Cloud is now spending Plorigo's credit: $25.00 left.";
    expect(planInfo({ ...plus, warning: { kind: "credit", text: credit } }, NOW)).toEqual([{ text: credit, muted: false }]);
    expect(planInfo({ ...plus, manage: false }, NOW)).toEqual([{ text: "Ask an admin of Plorigo to change the plan.", muted: true }]);
    expect(headerButtons({ ...plus, manage: false }, NOW)).toBe(false);
  });
});

describe("the 30-day clock", () => {
  it("strips the card from 7 days out, with the buttons for a manager", () => {
    const at = new Date("2027-01-24T09:00:00Z");
    expect(planDetail(lapsing, at)).toBe("Plus ended 1 Jan");
    expect(planStrip(lapsing, at)).toEqual({
      tone: "warn",
      text: "Plorigo has had no Cloud plan or credit since 1 Jan. Its saved Cloud tasks and bots on Cloud will be deleted on 31 Jan. Add credit or pick a plan before then to keep them.",
      buttons: true,
    });
    expect(headerButtons(lapsing, at)).toBe(false);
    expect(planStrip(lapsing, new Date("2027-01-20T00:00:00Z"))).toBeNull();
  });

  it("tells a member to ask, and adds no second line saying so", () => {
    const at = new Date("2027-01-24T09:00:00Z");
    const member = { ...lapsing, manage: false };
    expect(planStrip(member, at)?.text).toBe(
      "Plorigo has had no Cloud plan or credit since 1 Jan. Its saved Cloud tasks and bots on Cloud will be deleted on 31 Jan. Ask an admin of Plorigo to add credit or pick a plan.",
    );
    expect(planStrip(member, at)?.buttons).toBe(false);
    expect(planInfo(member, at)).toEqual([]);
  });

  it("says tomorrow on the last day", () => {
    expect(planStrip(lapsing, new Date("2027-01-30T10:00:00Z"))?.text).toBe(
      "Tomorrow, 31 Jan, Plorigo's saved Cloud tasks and bots on Cloud will be deleted. Add credit or pick a plan before then to keep them.",
    );
  });

  it("says what was deleted, once it was", () => {
    const gone = { ...lapsing, deletesAt: null, lapsedAt: "2027-01-31T00:00:00.000Z" };
    const at = new Date("2027-02-03T00:00:00Z");
    expect(planStrip(gone, at)).toBeNull();
    expect(headerButtons(gone, at)).toBe(true);
    expect(planInfo(gone, at)).toEqual([
      {
        text: "Plorigo's saved Cloud tasks, bots on Cloud and project setups were deleted on 31 Jan, after 30 days with no plan or credit.",
        muted: false,
      },
    ]);
  });
});

describe("usage", () => {
  it("names the month, its ends and its total", () => {
    expect(monthName(usage)).toBe("December");
    expect(monthName({ ...usage, from: "2026-12-14T00:00:00.000Z", to: "2027-01-14T00:00:00.000Z" })).toBe("This month");
    expect(usageTitle(usage)).toBe("December: $13.80");
    expect(usageEnds(usage, NOW)).toEqual(["1 Dec", "31 Dec"]);
    expect(spendersLine(usage)).toBe("December: $13.80 across 2 tasks");
  });

  it("draws a bar per day, today's lighter and the rest stubs", () => {
    const bars = usageBars(usage, NOW);
    expect(bars).toHaveLength(31);
    expect(bars.slice(0, 4)).toEqual([
      { share: 250 / 410, state: "spent" },
      { share: 1, state: "spent" },
      { share: 180 / 410, state: "spent" },
      { share: 270 / 410, state: "today" },
    ]);
    expect(bars.slice(4).every((b) => b.state === "none")).toBe(true);
  });

  it("counts hours, minutes under one, and names a size past the default", () => {
    expect(hours(96 * 3600)).toBe("96 h");
    expect(hours(14 * 3600, "8cpu-16gb")).toBe("14 h (8 vCPU)");
    expect(hours(9 * 3600, "4cpu-8gb")).toBe("9 h");
    expect(hours(1500)).toBe("25 min");
    expect(hours(10)).toBe("1 min");
  });
});

describe("alerts", () => {
  const low: BillingSummary = { ...plus, warning: { kind: "low", text: "Plorigo has used 80% of its Cloud time this month: $4.00 left, about 40 hours at 4 vCPU." } };
  const out: BillingSummary = { ...plus, warning: { kind: "out", text: "Plorigo is out of Cloud time. Its Cloud machines are paused." } };
  const none = { machine: false, paused: false };

  it("tells a manager at 80%, and nobody else", () => {
    expect(billingAlert(low, none, NOW)).toEqual({ key: "low:org1:2026-12-01T00:00:00.000Z", also: [], title: "Plorigo", body: low.warning!.text });
    expect(billingAlert({ ...low, manage: false }, { machine: true, paused: false }, NOW)).toBeNull();
  });

  it("tells a member at $0 only where it paused their machine, and spends the 80% one", () => {
    expect(billingAlert({ ...out, manage: false }, { machine: true, paused: false }, NOW)).toBeNull();
    expect(billingAlert({ ...out, manage: false }, { machine: true, paused: true }, NOW)).toMatchObject({
      key: "out:org1:2026-12-01T00:00:00.000Z",
      also: ["low:org1:2026-12-01T00:00:00.000Z"],
      body: "Plorigo is out of Cloud time. Its Cloud machines are paused.",
    });
  });

  it("warns 7 days and 1 day before deletion, to anyone with a machine there", () => {
    const week = billingAlert({ ...lapsing, manage: false }, { machine: true, paused: false }, new Date("2027-01-24T09:00:00Z"));
    expect(week).toEqual({
      key: "lapse7:org1:2027-01-31T00:00:00.000Z",
      also: ["lapse7:org1:2027-01-31T00:00:00.000Z"],
      title: "Plorigo",
      body: "Plorigo has had no Cloud plan or credit since 1 Jan. Its saved Cloud tasks and bots on Cloud will be deleted on 31 Jan.",
    });
    expect(billingAlert(lapsing, none, new Date("2027-01-30T10:00:00Z"))).toMatchObject({
      key: "lapse1:org1:2027-01-31T00:00:00.000Z",
      body: "Tomorrow, 31 Jan, Plorigo's saved Cloud tasks and bots on Cloud will be deleted.",
    });
    expect(billingAlert({ ...lapsing, manage: false }, none, new Date("2027-01-24T09:00:00Z"))).toBeNull();
  });
});
