// The page side of the browser, in a real one: what a snapshot finds on a
// page, and clicks, fills, choices, keys, going back and downloads through
// refs. Uses Microsoft Edge where it is installed (Windows) or Playwright's
// own Chromium, and skips where neither is.

import { existsSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { playwrightDriver, type BrowserDriver, type BrowserPage } from "../../worker/src/ops/browser.ts";
import { tempDir } from "../integration/harness.ts";

const EDGE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].some(existsSync);
const chromium = await import("playwright").then(
  (pw) => existsSync(pw.chromium.executablePath()),
  () => false,
);
const available = EDGE || chromium;

const page = (body: string) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><title>Test page</title></head><body>${body}</body></html>`)}`;

const FORM = page(`
  <h1>Sign up</h1>
  <a href="https://example.org/terms">Terms of use</a>
  <form action="/signup">
    <label for="email">Email</label><input id="email" name="email" value="old@example.org">
    <label>Password <input type="password" name="pw" value="secret"></label>
    <input name="cardnumber" aria-label="Card">
    <label><input type="checkbox" checked> Remember me</label>
    <select aria-label="Country"><option value="fr">France</option><option value="de">Germany</option></select>
    <textarea placeholder="About you"></textarea>
    <button>Create account</button>
  </form>
  <form role="search"><input type="search" aria-label="Search" name="q"><button>Go</button></form>
  <button style="display:none">Hidden</button>
  <div aria-hidden="true"><button>Also hidden</button></div>
  <div role="button" tabindex="0" onclick="this.textContent='Opened'">Menu</div>
  <p>Some text about the page.</p>
  <form method="get" action="/flights"><input name="from" aria-label="From"><button>Find flights</button></form>
`);

describe.skipIf(!available)("a real page", () => {
  let driver: BrowserDriver;
  let tab: BrowserPage;
  let dir: string;

  beforeAll(async () => {
    dir = await tempDir("vufh-page-");
    driver = playwrightDriver({ ...(EDGE ? { channel: "msedge" } : {}), sessions: join(dir, "sessions") });
    tab = await driver.page("t1", "scout");
    await tab.goto(FORM, 15_000);
  }, 60_000);

  afterAll(async () => {
    await driver?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("finds what one can use, by role and name, and leaves out what is hidden", async () => {
    const snap = await tab.snapshot();
    expect(snap.title).toBe("Test page");
    const seen = snap.elements.map(({ ref, role, name }) => `${ref} ${role} ${name}`);
    expect(seen).toEqual([
      "e1 link Terms of use",
      "e2 textbox Email",
      "e3 password Password",
      "e4 textbox Card",
      "e5 checkbox Remember me",
      "e6 select Country",
      "e7 textbox About you",
      "e8 button Create account",
      "e9 searchbox Search",
      "e10 button Go",
      "e11 button Menu",
      "e12 textbox From",
      "e13 button Find flights",
    ]);
    const byRef = new Map(snap.elements.map((el) => [el.ref, el]));
    expect(byRef.get("e1")?.href).toBe("example.org/terms");
    expect(byRef.get("e2")).toMatchObject({ value: "old@example.org", submitsForm: true });
    // A secret field's value is never read.
    expect(byRef.get("e3")).toEqual({ ref: "e3", role: "password", name: "Password", secret: true, filled: true, submitsForm: true });
    expect(byRef.get("e4")?.secret).toBe(true);
    expect(byRef.get("e5")?.checked).toBe(true);
    expect(byRef.get("e6")).toMatchObject({ value: "France", options: ["France", "Germany"] });
    expect(byRef.get("e7")).toMatchObject({ multiline: true });
    expect(byRef.get("e7")?.submitsForm).toBeUndefined();
    expect(byRef.get("e8")?.submitsForm).toBe(true);
    // A search form's button sends nothing anyone else sees.
    expect(byRef.get("e10")?.submitsForm).toBeUndefined();
    // Nor does a form that only fetches a page.
    expect(byRef.get("e12")?.submitsForm).toBeUndefined();
    expect(byRef.get("e13")?.submitsForm).toBeUndefined();
    expect(snap.text).toContain("Some text about the page.");
  });

  it("fills, chooses, clicks and presses keys through refs", async () => {
    await tab.snapshot();
    await tab.fill("e2", "ada@example.org", 10_000);
    expect((await tab.element("e2"))?.value).toBe("ada@example.org");
    expect(await tab.select("e6", "germany", 10_000)).toBe("Germany");
    expect(await tab.select("e6", "Spain", 10_000)).toBeNull();
    expect((await tab.element("e6"))?.value).toBe("Germany");
    await tab.click("e11", 10_000);
    expect((await tab.element("e11"))?.name).toBe("Opened");
    await tab.click("e7", 10_000);
    expect((await tab.focused())?.name).toBe("About you");
    await tab.press("Tab");
    expect((await tab.focused())?.name).toBe("Create account");
  });

  it("forgets an element that left the page, and goes back", async () => {
    await tab.snapshot();
    const next = page(`<a href="${FORM}">Back to the form</a>`);
    await tab.goto(next, 15_000);
    expect(await tab.element("e2")).toBeNull();
    expect(await tab.back(15_000)).toBe(true);
    expect((await tab.snapshot()).elements[1]?.name).toBe("Email");
  });

  it("downloads a file a link gives into the task folder", async () => {
    await tab.goto(page(`<a href="data:text/plain;charset=utf-8,hello%20there" download="note.txt">Get the note</a>`), 15_000);
    await tab.snapshot();
    const path = join(dir, "note.txt");
    expect(await tab.download("e1", path, 15_000, 1_000)).toBe(11);
    expect(await readFile(path, "utf8")).toBe("hello there");
    await expect(tab.download("e1", join(dir, "big.txt"), 15_000, 5)).rejects.toThrow("more than the 5 a download may keep");
  });

  it("keeps the agent's session in its own file, and starts the next task from it", async () => {
    await tab.press("Tab");
    const file = join(dir, "sessions", "scout.json");
    for (let i = 0; i < 40 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
    expect((await stat(file)).isFile()).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ cookies: [], origins: [] });
    const next = await driver.page("t2", "scout");
    await next.goto(page("<p>Next task</p>"), 15_000);
    expect((await next.snapshot()).text).toContain("Next task");
  });
}, 120_000);
