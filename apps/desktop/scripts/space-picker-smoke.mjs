// From apps/desktop, run against Vite and a fresh, disposable Wain server:
// node scripts/space-picker-smoke.mjs http://127.0.0.1:1420 /tmp/wain-test-home
// Install WebKit once with pnpm exec playwright-core install webkit.

import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { webkit } from "playwright-core";

const [frontend, home] = process.argv.slice(2);
if (!frontend || !home) throw new Error("Pass the Vite URL and a disposable Wain server home");
const token = (await readFile(join(home, "serve-token"), "utf8")).trim();
const [port] = (await readFile(join(home, "serve-port"), "utf8")).split("\n");
const url = new URL(frontend);
url.search = new URLSearchParams({ token, server: `ws://127.0.0.1:${port}` });

const browser = await webkit.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(url.href);
  const project = "Picker smoke project";
  const other = "Picker smoke neighbour";
  for (const name of [project, other]) {
    const path = join(home, name);
    await mkdir(path, { recursive: true });
    await page.evaluate(async (path) => {
      const { invoke } = await import("/src/lib/transport.ts");
      await invoke("add_project", { path });
      await invoke("set_project_space", { path, space: null });
    }, await realpath(path));
  }
  await page.reload();
  const openSettings = async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Spaces", exact: true }).click();
  };
  const projects = page.locator("section").filter({ has: page.getByRole("heading", { name: "Projects", exact: true }) });
  const grip = projects.getByRole("button", { name: `Reorder ${project}`, exact: true });
  const row = projects.locator("div:has(> [data-divider])").filter({ has: page.getByRole("button", { name: `Reorder ${project}`, exact: true }) });
  const picker = row.getByRole("button", { name: "No space", exact: true });
  const assigned = row.getByRole("button", { name: "Picker smoke space", exact: true });

  await openSettings();
  await page.getByRole("button", { name: "New space", exact: true }).click();
  await page.getByRole("textbox", { name: "New space", exact: true }).fill("Picker smoke space");
  await page.getByRole("button", { name: "Create", exact: true }).click();

  // Locator clicks go through WebKit's pointer input and pointer capture.
  await picker.click();
  await page.getByRole("menuitemradio", { name: "Picker smoke space", exact: true }).click();
  await assigned.waitFor();
  const savedProjects = () => page.evaluate(async () => {
    const { invoke } = await import("/src/lib/transport.ts");
    return invoke("list_projects");
  });
  assert.equal((await savedProjects()).find((item) => item.name === project).space, "Picker smoke space");
  await page.getByRole("button", { name: "Back to tasks", exact: true }).click();
  await openSettings();
  await assigned.waitFor();

  await assigned.click();
  await page.getByRole("menuitemradio", { name: "No space", exact: true }).click();
  await picker.waitFor();
  assert.equal((await savedProjects()).find((item) => item.name === project).space, null);

  await picker.press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await assigned.waitFor();

  const neighbour = projects.getByRole("button", { name: `Reorder ${other}`, exact: true });
  const from = await grip.boundingBox();
  const to = await neighbour.boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  const waitForOrder = (after) => page.waitForFunction(async ({ project, other, after }) => {
    const { invoke } = await import("/src/lib/transport.ts");
    const names = (await invoke("list_projects")).map((item) => item.name);
    return (names.indexOf(project) > names.indexOf(other)) === after;
  }, { project, other, after }, { polling: 100 });
  await waitForOrder(from.y < to.y);
  await grip.press(from.y < to.y ? "ArrowUp" : "ArrowDown");
  await waitForOrder(from.y > to.y);
  console.log("WebKit mouse assignment, persistence, No space, keyboard assignment, and reorder passed");
} finally {
  await browser.close();
}
