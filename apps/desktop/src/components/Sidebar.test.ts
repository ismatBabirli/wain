import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { afterAll, describe, expect, it } from "vitest";

// No DOM in this suite, so a real browser computes the accessible name. Borrows apps/brand-video's
// playwright-core, as scripts/docs-screenshots.mjs does; CHROMIUM_PATH picks the browser, else
// Playwright's own Chromium, else an installed Chrome, else the test is skipped.
const { chromium } = createRequire(new URL("../../../brand-video/package.json", import.meta.url))("playwright-core");
const path = [process.env.CHROMIUM_PATH, chromium.executablePath()].find((p) => p && existsSync(p));
const browser = await chromium.launch(path ? { executablePath: path } : { channel: "chrome" }).catch(() => null);

describe.skipIf(!browser)("the sidebar's accessible names", () => {
  afterAll(() => browser?.close());

  // The demo mounts the whole app with shortcut hints on, the case whose caps joined the name.
  it("names New Task \"New task\" for screen readers (#247)", async () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const vite = await createServer({ root, logLevel: "silent", server: { port: 0, strictPort: false, hmr: false } });
    try {
      await vite.listen();
      const page = await browser.newPage();
      await page.goto(`${vite.resolvedUrls!.local[0]}demo/shortcut-hints.html`);
      const button = page.getByRole("button", { name: "New task", exact: true });
      await button.waitFor({ timeout: 30_000 });
      expect(await button.count()).toBe(1);
    } finally {
      await vite.close();
    }
  }, 60_000);
});
