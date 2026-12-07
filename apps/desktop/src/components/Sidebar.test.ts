import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// No DOM in this suite, so a real browser computes the accessible name. CHROMIUM_PATH picks it,
// else Playwright's own Chromium, else an installed Chrome, else the test is skipped.
const path = [process.env.CHROMIUM_PATH, chromium.executablePath()].find((p) => p && existsSync(p));
const browser = await chromium.launch(path ? { executablePath: path } : { channel: "chrome" }).catch(() => null);

// The accelerator as `aria-keyshortcuts` spells it, which the demo's platform decides.
const ACCEL = "(Meta|Control)";
// The demo's three tasks.
const TASKS = ["Settings: search box for shortcuts", "Fix the flaky worktree test", "Homepage: bots hero"];
const TASK = TASKS[0];

describe.skipIf(!browser)("the sidebar's accessible names", () => {
  let vite: ViteDevServer;

  beforeAll(async () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    vite = await createServer({ root, logLevel: "silent", server: { port: 0, strictPort: false, hmr: false } });
    await vite.listen();
  });

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  // The demo mounts the whole app with shortcut hints on, the case whose caps joined the name.
  async function open(): Promise<Page> {
    const page = await browser!.newPage();
    await page.goto(`${vite.resolvedUrls!.local[0]}demo/shortcut-hints.html`);
    await page.getByRole("button", { name: "New task", exact: true }).waitFor({ timeout: 30_000 });
    return page;
  }

  it("names the strip's buttons without their shortcut, which rides aria-keyshortcuts (#247, #273)", async () => {
    // Names Sidebar.tsx by path so scripts/test-affected.mjs runs this test when it changes.
    expect(existsSync(new URL("../components/Sidebar.tsx", import.meta.url))).toBe(true);
    const page = await open();
    const strip = [["New task", "N"], ["Issues", "I"], ["Pull requests", "P"]];
    for (const [name] of strip) expect(await page.getByRole("button", { name, exact: true }).count(), name).toBe(1);
    for (const [name, key] of strip) {
      const keys = await page.getByRole("button", { name, exact: true }).getAttribute("aria-keyshortcuts");
      expect(keys ?? "", name).toMatch(new RegExp(`^${ACCEL}\\+${key}$`));
    }
    await page.close();
  }, 60_000);

  it("keeps a row's jump digit out of its name (#273)", async () => {
    const page = await open();
    await page.keyboard.down("Alt");
    // The digits come up once the modifier has been held a moment.
    await page.locator("aside kbd", { hasText: /^1$/ }).first().waitFor({ timeout: 5_000 });
    for (const title of TASKS) {
      expect(await page.getByRole("button", { name: title }).count(), title).toBe(1);
      // On the old line the digit took the time's place: "Homepage: bots hero 3 More Settle".
      // The titles hold nothing a RegExp reads as syntax.
      expect(await page.getByRole("button", { name: new RegExp(`^${title} \\d`) }).count(), title).toBe(0);
    }
    await page.keyboard.up("Alt");
    await page.close();
  }, 60_000);

  it("names the Fork items without their digits, which ride aria-keyshortcuts (#273)", async () => {
    const page = await open();
    await page.getByRole("button", { name: TASK }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Fork", exact: true }).hover();
    for (const [name, key] of [["Fork in new worktree", "1"], ["Fork here", "2"]]) {
      const item = page.getByRole("menuitem", { name, exact: true });
      await item.waitFor({ timeout: 5_000 });
      expect(await item.getAttribute("aria-keyshortcuts"), name).toBe(key);
    }
    await page.close();
  }, 60_000);
});
