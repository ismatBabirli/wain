import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { afterAll, describe, expect, it } from "vitest";

// No DOM in this suite, so a real browser computes the accessible name. CHROMIUM_PATH picks it,
// else Playwright's own Chromium, else an installed Chrome, else the test is skipped.
const path = [process.env.CHROMIUM_PATH, chromium.executablePath()].find((p) => p && existsSync(p));
const browser = await chromium.launch(path ? { executablePath: path } : { channel: "chrome" }).catch(() => null);

describe.skipIf(!browser)("the sidebar's accessible names", () => {
  afterAll(() => browser?.close());

  // The demo mounts the whole app with shortcut hints on, the case whose caps joined the name.
  it("names New Task \"New task\" for screen readers (#247)", async () => {
    // Names Sidebar.tsx by path so scripts/test-affected.mjs runs this test when it changes.
    expect(existsSync(new URL("../components/Sidebar.tsx", import.meta.url))).toBe(true);
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const vite = await createServer({ root, logLevel: "silent", server: { port: 0, strictPort: false, hmr: false } });
    try {
      await vite.listen();
      const page = await browser!.newPage();
      await page.goto(`${vite.resolvedUrls!.local[0]}demo/shortcut-hints.html`);
      const button = page.getByRole("button", { name: "New task", exact: true });
      await button.waitFor({ timeout: 30_000 });
      expect(await button.count()).toBe(1);
    } finally {
      await vite.close();
    }
  }, 60_000);
});
