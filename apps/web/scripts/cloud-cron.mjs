// Runs one Wain Cloud job against the site in this container, for Coolify's
// scheduled tasks:
//
//   node scripts/cloud-cron.mjs sweep   every 10 minutes
//   node scripts/cloud-cron.mjs wake    every minute
//
// sweep pauses machines that went silent, saves a day-idle task's machine to
// a snapshot and deletes it, closes billing months and runs the 30-day clock
// for orgs with no plan or credit; wake restarts machines paused for no
// credit once their org can pay, and emails spend warnings. Both are routes
// guarded by CRON_SECRET, so
// the job is a plain POST and the site does the work. Exits non-zero on any
// answer but 204, which Coolify shows as a failed run.

const job = process.argv[2];
if (job !== "sweep" && job !== "wake") {
  console.error("usage: node scripts/cloud-cron.mjs sweep|wake");
  process.exit(2);
}
const secret = process.env.CRON_SECRET;
if (!secret) {
  console.error("CRON_SECRET is not set");
  process.exit(2);
}

const url = `http://127.0.0.1:${process.env.PORT || 3000}/api/cloud/${job}`;
// Under the gap to the job's next run, so two runs never pile up.
const timeout = job === "wake" ? 50_000 : 540_000;
const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(timeout) });
if (res.status !== 204) {
  console.error(`${job}: ${res.status} ${await res.text()}`);
  process.exit(1);
}
