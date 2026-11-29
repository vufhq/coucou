// The browser operations as the worker runs them: refs, the checks that hold
// the model to what it declared, and the page it reads back. On a fake
// browser; tests/unit/browser-page.test.ts runs the page side in a real one.

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseOperation } from "@vufh-orchestrator/protocol";
import {
  back,
  click,
  download,
  formatSnapshot,
  keyEffect,
  nameMatches,
  navigate,
  press,
  requiredEffect,
  select,
  snapshot,
  type,
  type PageElement,
} from "../../worker/src/ops/browser.ts";
import type { OpContext } from "../../worker/src/worker.ts";
import { FakeBrowser, tempDir } from "../integration/harness.ts";

const SHOP = "https://shop.example.com/item/42";
const CART = "https://shop.example.com/checkout";
const FORUM = "https://forum.example.org/t/1";

let dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

async function setup() {
  const dir = await tempDir("vufh-browser-");
  dirs.push(dir);
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const ctx: OpContext = {
    taskId: "t1",
    jobId: "j1",
    agentId: "scout",
    dir,
    home: dir,
    deadlineMs: 30_000,
    signal: new AbortController().signal,
    report: (type, payload) => events.push({ type, payload }),
    upload: async () => {},
    download: async () => Buffer.alloc(0),
  };
  const browser = new FakeBrowser();
  browser.site.set(SHOP, {
    title: "Blue mug",
    text: "Blue mug, 12 €",
    elements: [
      { role: "link", name: "Reviews", href: "/item/42/reviews" },
      { role: "select", name: "Size", value: "Small", options: ["Small", "Large"] },
      { role: "button", name: "Buy now" },
      { role: "link", name: "Spec sheet" },
    ],
  });
  browser.site.set(CART, {
    title: "Checkout",
    text: "Your order",
    elements: [
      { role: "textbox", name: "Email", submitsForm: true },
      { role: "password", name: "Password", secret: true, filled: false },
      { role: "textbox", name: "Card number", secret: true, filled: false },
      { role: "button", name: "Continue", submitsForm: true },
    ],
  });
  browser.site.set(FORUM, {
    title: "A thread",
    text: "First post",
    elements: [
      { role: "textbox", name: "Reply", multiline: true },
      { role: "button", name: "Post reply", submitsForm: true },
      { role: "searchbox", name: "Search" },
    ],
  });
  browser.links.set("Reviews", "https://shop.example.com/item/42/reviews");
  browser.site.set("https://shop.example.com/item/42/reviews", { title: "Reviews", text: "Great mug" });
  return { ctx, browser, events, dir };
}

const op = <N extends Parameters<typeof parseOperation>[0]>(name: N, args: Record<string, unknown>) => {
  const parsed = parseOperation(name, args);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.op.args as never;
};

describe("what a step does", () => {
  const el = (name: string, extra: Partial<PageElement> = {}): PageElement => ({ ref: "e1", role: "button", name, ...extra });

  it("knows payment and sending words, in English and a few other languages", () => {
    expect(requiredEffect(el("Buy now"), "", SHOP)).toBe("payment");
    expect(requiredEffect(el("Place your order"), "", SHOP)).toBe("payment");
    expect(requiredEffect(el("Commander"), "", SHOP)).toBe("payment");
    expect(requiredEffect(el("Send"), "", FORUM)).toBe("submit");
    expect(requiredEffect(el("Publier"), "", FORUM)).toBe("submit");
    expect(requiredEffect(el("Reviews"), "", SHOP)).toBe("none");
    expect(requiredEffect(el("PayPal account help"), "", SHOP)).toBe("none");
    expect(requiredEffect(el("Facebook"), "", SHOP)).toBe("none");
  });

  it("counts a form's send button, and makes it a payment on a checkout page", () => {
    expect(requiredEffect(el("Continue", { submitsForm: true }), "", FORUM)).toBe("submit");
    expect(requiredEffect(el("Continue", { submitsForm: true }), "", CART)).toBe("payment");
    expect(requiredEffect(el("Continue"), "", CART)).toBe("none");
  });

  it("reads the name the model gave too, for an element with none of its own", () => {
    expect(requiredEffect(el(""), "Delete", FORUM)).toBe("submit");
  });

  it("judges a key by the element that has the focus", () => {
    expect(keyEffect("Enter", el("Reply", { role: "textbox", multiline: true }), FORUM)).toBe("submit");
    expect(keyEffect("Enter", el("Email", { role: "textbox", submitsForm: true }), FORUM)).toBe("submit");
    expect(keyEffect("Enter", el("Search", { role: "searchbox" }), FORUM)).toBe("none");
    expect(keyEffect("Space", el("Buy now"), SHOP)).toBe("payment");
    expect(keyEffect("Space", el("Reply", { role: "textbox", multiline: true }), FORUM)).toBe("none");
    expect(keyEffect("ArrowDown", el("Buy now"), SHOP)).toBe("none");
    expect(keyEffect("Enter", null, SHOP)).toBe("none");
  });

  it("matches an element's name loosely, and an unnamed one by its ref", () => {
    expect(nameMatches("Sign in", "Sign in button")).toBe(true);
    expect(nameMatches("“Sign in”", "sign  in")).toBe(true);
    expect(nameMatches("Sign in", "Delete account")).toBe(false);
    expect(nameMatches("", "the trash icon")).toBe(true);
  });
});

describe("the page the model reads", () => {
  it("lists elements by ref, then the text, within the limit", () => {
    const out = formatSnapshot(
      {
        url: SHOP,
        title: "Blue mug",
        elements: [
          { ref: "e1", role: "link", name: "Reviews", href: "/item/42/reviews" },
          { ref: "e2", role: "select", name: "Size", value: "Small", options: ["Small", "Large"] },
          { ref: "e3", role: "password", name: "Password", secret: true, filled: true },
          { ref: "e4", role: "checkbox", name: "Gift wrap", checked: false },
          { ref: "e5", role: "button", name: "Continue", submitsForm: true },
          { ref: "e6", role: "textbox", name: "Email", value: "ada@example.org", submitsForm: true },
        ],
        more: 0,
        text: "Blue mug\n\n\n\n12 €",
      },
      8_000,
    );
    expect(out).toBe(
      [
        "Page: Blue mug",
        `URL: ${SHOP}`,
        "",
        "Elements:",
        '[e1] link "Reviews" → /item/42/reviews',
        '[e2] select "Size" = "Small" options: Small | Large',
        '[e3] password "Password" (filled)',
        '[e4] checkbox "Gift wrap" (not checked)',
        '[e5] button "Continue" (sends the form)',
        '[e6] textbox "Email" = "ada@example.org" (Enter sends the form)',
        "",
        "Text:",
        "Blue mug\n\n12 €",
      ].join("\n"),
    );
  });

  it("says how many elements it left out, and cuts the text", () => {
    const elements = Array.from({ length: 400 }, (_, i) => ({ ref: `e${i + 1}`, role: "link", name: `Link number ${i + 1}` }));
    const out = formatSnapshot({ url: SHOP, title: "Many", elements, more: 25, text: "word ".repeat(5_000) }, 4_000);
    expect(out.length).toBeLessThanOrEqual(4_000);
    expect(out).toMatch(/… and \d+ more \(a larger maxChars shows more\)/);
    const shown = (out.match(/^\[e\d+\]/gm) ?? []).length;
    expect(out).toContain(`and ${400 - shown + 25} more`);
    expect(out).toContain("…(cut)");
  });
});

describe("the operations", () => {
  it("opens the page with the agent's own session", async () => {
    const { ctx, browser } = await setup();
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    expect(browser.owners.get("t1")).toBe("scout");
  });

  it("needs a page first", async () => {
    const { ctx, browser } = await setup();
    await expect(snapshot(ctx, op("browser.snapshot", {}), browser)).rejects.toThrow("no page is open; navigate first");
  });

  it("clicks, and answers with the page it led to and where it went", async () => {
    const { ctx, browser, events } = await setup();
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    const out = await click(ctx, op("browser.click", { ref: "e1", element: "Reviews", effect: "none" }), browser);
    expect(out.result).toMatch(/^Clicked link "Reviews"\.\n\nPage: Reviews\nURL: https:\/\/shop\.example\.com\/item\/42\/reviews/);
    expect(browser.actions).toEqual(["click Reviews"]);
    expect(events.at(-1)).toEqual({ type: "browser.navigation", payload: { url: "https://shop.example.com/item/42/reviews", title: "Reviews" } });
  });

  it("refuses a ref that names another element now", async () => {
    const { ctx, browser } = await setup();
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    await expect(click(ctx, op("browser.click", { ref: "e3", element: "Reviews", effect: "none" }), browser)).rejects.toThrow(
      'e3 is now button "Buy now", not "Reviews": take a new browser.snapshot',
    );
    await expect(click(ctx, op("browser.click", { ref: "e9", element: "Reviews", effect: "none" }), browser)).rejects.toThrow(
      "e9 is not on the page any more",
    );
    expect(browser.actions).toEqual([]);
  });

  it("refuses a click that does more than the model declared", async () => {
    const { ctx, browser } = await setup();
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    await expect(click(ctx, op("browser.click", { ref: "e3", element: "Buy now", effect: "submit" }), browser)).rejects.toThrow(
      '"Buy now" looks like it spends money: propose it again with "effect": "payment"',
    );
    await navigate(ctx, op("browser.navigate", { url: FORUM }), browser);
    await expect(click(ctx, op("browser.click", { ref: "e2", element: "Post reply", effect: "none" }), browser)).rejects.toThrow(
      '"Post reply" looks like it sends or changes something: propose it again with "effect": "submit"',
    );
    expect(browser.actions).toEqual([]);
    await click(ctx, op("browser.click", { ref: "e2", element: "Post reply", effect: "submit" }), browser);
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    await click(ctx, op("browser.click", { ref: "e3", element: "Buy now", effect: "payment" }), browser);
    expect(browser.actions).toEqual(["click Post reply", "click Buy now"]);
  });

  it("types in fields, but never in a password or card field", async () => {
    const { ctx, browser } = await setup();
    await navigate(ctx, op("browser.navigate", { url: CART }), browser);
    await type(ctx, op("browser.type", { ref: "e1", element: "Email", text: "ada@example.org" }), browser);
    for (const [ref, element] of [
      ["e2", "Password"],
      ["e3", "Card number"],
    ]) {
      await expect(type(ctx, op("browser.type", { ref, element, text: "hunter2" }), browser)).rejects.toThrow(
        "this is a password or card field: the model never handles credentials",
      );
    }
    await expect(type(ctx, op("browser.type", { ref: "e4", element: "Continue", text: "x" }), browser)).rejects.toThrow(
      "e4 is a button, not a field one can type in",
    );
    expect(browser.actions).toEqual(["type Email ada@example.org"]);
  });

  it("chooses an option, and lists them when there is no such one", async () => {
    const { ctx, browser } = await setup();
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    const out = await select(ctx, op("browser.select", { ref: "e2", element: "Size", option: "large" }), browser);
    expect(out.result).toMatch(/^Chose "Large" in select "Size"\./);
    await expect(select(ctx, op("browser.select", { ref: "e2", element: "Size", option: "XL" }), browser)).rejects.toThrow(
      '"Size" has no option "XL"; its options: Small | Large',
    );
    await expect(select(ctx, op("browser.select", { ref: "e1", element: "Reviews", option: "x" }), browser)).rejects.toThrow(
      "e1 is a link: browser.select works on a drop-down list",
    );
  });

  it("presses keys, held to what they do on the focused element", async () => {
    const { ctx, browser } = await setup();
    await navigate(ctx, op("browser.navigate", { url: FORUM }), browser);
    browser.focus = "Reply";
    await expect(press(ctx, op("browser.press", { key: "Enter", effect: "none" }), browser)).rejects.toThrow(
      'Enter on textbox "Reply" looks like it sends or changes something',
    );
    await press(ctx, op("browser.press", { key: "Enter", effect: "submit" }), browser);
    browser.focus = "Search";
    await press(ctx, op("browser.press", { key: "Enter", effect: "none" }), browser);
    expect(browser.actions).toEqual(["press Enter", "press Enter"]);
  });

  it("goes back, and says so when there is nowhere to go", async () => {
    const { ctx, browser } = await setup();
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    await expect(back(ctx, op("browser.back", {}), browser)).rejects.toThrow("there is no earlier page in this tab");
    await navigate(ctx, op("browser.navigate", { url: FORUM }), browser);
    const out = await back(ctx, op("browser.back", {}), browser);
    expect(out.result).toMatch(/^Went back\.\n\nPage: Blue mug/);
  });

  it("downloads into the task folder, and never over a file", async () => {
    const { ctx, browser, events, dir } = await setup();
    await navigate(ctx, op("browser.navigate", { url: SHOP }), browser);
    const out = await download(ctx, op("browser.download", { ref: "e4", element: "Spec sheet", path: "docs/spec.pdf" }), browser);
    expect(out.result).toBe('Downloaded 6 bytes from link "Spec sheet" to docs/spec.pdf.');
    expect(await readFile(join(dir, "docs", "spec.pdf"), "utf8")).toBe("a file");
    expect(events.at(-1)).toEqual({ type: "artifact.created", payload: { path: "docs/spec.pdf", bytes: 6 } });
    await expect(download(ctx, op("browser.download", { ref: "e4", element: "Spec sheet", path: "docs/spec.pdf" }), browser)).rejects.toThrow(
      "docs/spec.pdf already exists",
    );
    await expect(download(ctx, op("browser.download", { ref: "e3", element: "Buy now", path: "x.pdf" }), browser)).rejects.toThrow(
      "looks like it spends money",
    );
  });
});

describe("the operations' arguments", () => {
  it("takes refs and keys it knows, and nothing more", () => {
    expect(parseOperation("browser.click", { ref: "e12", element: "Sign in", effect: "none" }).ok).toBe(true);
    expect(parseOperation("browser.click", { ref: "e12", element: "Sign in" }).ok).toBe(false);
    expect(parseOperation("browser.click", { ref: "button", element: "Sign in", effect: "none" }).ok).toBe(false);
    expect(parseOperation("browser.click", { ref: "e0", element: "Sign in", effect: "none" }).ok).toBe(false);
    expect(parseOperation("browser.click", { ref: "e1", element: "Sign in", effect: "maybe" }).ok).toBe(false);
    expect(parseOperation("browser.press", { key: "Enter", effect: "none" }).ok).toBe(true);
    expect(parseOperation("browser.press", { key: "Control+A", effect: "none" }).ok).toBe(false);
    expect(parseOperation("browser.download", { ref: "e1", element: "PDF", path: "../x.pdf" }).ok).toBe(false);
    expect(parseOperation("browser.snapshot", { maxChars: 50_000 }).ok).toBe(false);
  });
});
