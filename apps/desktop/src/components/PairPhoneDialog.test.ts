import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, webkit, type Browser } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// No DOM in this suite, so real browsers lay the dialog out. Chromium is CHROMIUM_PATH, else
// Playwright's own, else an installed Chrome. WebKit, which the Mac app renders in and which
// alone drew the QR card taller than wide, is Playwright's own (`playwright-core install
// webkit`). Each engine missing is skipped.
const path = [process.env.CHROMIUM_PATH, chromium.executablePath()].find((p) => p && existsSync(p));
const ENGINES: [string, Browser | null][] = [
  ["Chromium", await chromium.launch(path ? { executablePath: path } : { channel: "chrome" }).catch(() => null)],
  ["WebKit", existsSync(webkit.executablePath()) ? await webkit.launch().catch(() => null) : null],
];

// The window's smallest size (tauri.conf.json), a common one and a large screen's, each at
// 80%, 100% and 150% zoom. A zoomed window lays out as a viewport that many times smaller.
const WINDOWS = [
  [720, 480],
  [1200, 800],
  [2560, 1600],
];
const ZOOMS = [0.8, 1, 1.5];

let vite: ViteDevServer;

beforeAll(async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  vite = await createServer({ root, logLevel: "silent", server: { port: 0, strictPort: false, hmr: false } });
  await vite.listen();
});

afterAll(async () => {
  await Promise.all(ENGINES.map(([, browser]) => browser?.close()));
  await vite?.close();
});

describe.each(ENGINES)("Pair a phone's layout in %s (#337)", (engine, browser) => {
  it.skipIf(!browser)("keeps the QR card and the address row inside the dialog at every window size and zoom", async () => {
    // Names what it lays out by path so scripts/test-affected.mjs runs this test when they change.
    for (const file of ["../components/PairPhoneDialog.tsx", "../components/ui/dialog.tsx", "../demo/phoneApp.tsx"]) {
      expect(existsSync(new URL(file, import.meta.url)), file).toBe(true);
    }
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${vite.resolvedUrls!.local[0]}demo/phone-app.html`);
    await page.getByRole("button", { name: "Pair a phone", exact: true }).click({ timeout: 30_000 });
    await page.getByRole("img", { name: "Pairing QR code" }).waitFor({ timeout: 10_000 });
    // The open animation scales the dialog; measure it at rest.
    await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));

    for (const [width, height] of WINDOWS) {
      for (const zoom of ZOOMS) {
        const at = `${width}×${height} at ${zoom * 100}%`;
        await page.setViewportSize({ width: Math.round(width / zoom), height: Math.round(height / zoom) });
        const m = await page.evaluate(async () => {
          await new Promise(requestAnimationFrame);
          const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
          const img = dialog.querySelector('img[alt="Pairing QR code"]')!;
          const box = (el: Element) => el.getBoundingClientRect().toJSON() as DOMRect;
          const code = dialog.querySelector("code")!;
          const scrolled = () => {
            dialog.scrollTop = dialog.scrollHeight;
            return box(dialog.lastElementChild!.previousElementSibling ?? dialog.lastElementChild!);
          };
          return {
            view: { width: innerWidth, height: innerHeight },
            dialog: box(dialog),
            overflowX: dialog.scrollWidth - dialog.clientWidth,
            card: box(img.parentElement!),
            img: box(img),
            row: box(dialog.querySelector('button[aria-label="Copy token"]')!.parentElement!),
            clipped: code.scrollWidth > code.clientWidth && getComputedStyle(code).textOverflow === "ellipsis",
            // The App Store line, last but for the close cross, scrolled to.
            footer: scrolled(),
          };
        });
        const inside = (b: DOMRect, outer: DOMRect, what: string) => {
          expect(b.left, `${what} left, ${at}`).toBeGreaterThanOrEqual(outer.left - 0.5);
          expect(b.right, `${what} right, ${at}`).toBeLessThanOrEqual(outer.right + 0.5);
        };
        expect(m.dialog.top, `dialog top, ${at}`).toBeGreaterThanOrEqual(0);
        expect(m.dialog.bottom, `dialog bottom, ${at}`).toBeLessThanOrEqual(m.view.height + 0.5);
        expect(m.overflowX, `nothing wider than the dialog, ${at}`).toBeLessThanOrEqual(0);
        inside(m.card, m.dialog, "QR card");
        inside(m.row, m.dialog, "address row");
        inside(m.img, m.card, "QR code");
        expect(Math.abs(m.card.height - m.card.width), `QR card square, ${at}`).toBeLessThan(1);
        expect(Math.abs(m.img.height - m.img.width), `QR code square, ${at}`).toBeLessThan(1);
        expect(Math.abs(m.img.left - m.card.left - (m.card.right - m.img.right)), `QR centred, ${at}`).toBeLessThan(1);
        expect(m.footer.bottom, `scrolls to the App Store line, ${at}`).toBeLessThanOrEqual(m.dialog.bottom + 0.5);
        expect(m.clipped, `address ends in an ellipsis, ${at}`).toBe(true);
      }
    }

    // The ellipsis is drawn alone: Copy still takes the whole address. Clipboard reads are
    // granted to Chromium alone.
    const address = await page.locator('[role="dialog"] code').first().textContent();
    expect(address).toMatch(/^https:\/\/\w{16}\.relay\.wainhq\.com$/);
    if (engine === "Chromium") {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.getByRole("button", { name: "Copy address" }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);
    }
    await context.close();
  }, 90_000);
});
