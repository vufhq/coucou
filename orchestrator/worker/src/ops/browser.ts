// The browser: Playwright with Chromium. One browser for the worker, one
// context (tabs) per task, and one saved session (cookies, site storage) per
// agent, kept in the worker's own folder where the agents' shell cannot go:
// an agent signed in to a site is still signed in at its next task on this
// computer, while two tasks never share a tab.
//
// Every request is checked on its way out: the host machine, the LAN and
// non-web schemes are blocked even after a redirect or from a script,
// WebSockets included. That check looks a name up itself, and Chromium looks
// it up again: a name that answers differently the second time is caught by
// where the answer really came from (a private address closes the session),
// and, under all of it, by vufh-worker.service's IPAddressDeny. Chromium
// runs in its own sandbox whenever the computer allows one.
//
// The model acts on a page through refs: browser.snapshot lists the elements
// one can use (e1, e2…), and a click, a fill or a choice names one of them
// with the name the snapshot showed. Before acting, the worker checks that
// the ref still names that element, and refuses a step whose element plainly
// sends something, or spends money, when the model said it does not: the
// policy asks the user according to what the model declares, so the
// declaration has to hold. Password and card fields are never filled: the
// model handles no credentials.

import { lookup } from "node:dns/promises";
import { access, chmod, mkdir, rename, stat, unlink } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { MAX_BROWSER_DOWNLOAD_BYTES, isPrivateHost, type BrowserEffect, type OpArgs } from "@vufh-orchestrator/protocol";
import { PathError, inside } from "../paths.ts";
import type { OpContext, OpResult } from "../worker.ts";

/** One element of the page one can use, as a snapshot names it. */
export interface PageElement {
  ref: string;
  /** button, link, textbox, password, checkbox, select… */
  role: string;
  name: string;
  /** What a field holds, cut short; never a secret field's. */
  value?: string;
  /** A password or card field: it is never read or filled. */
  secret?: boolean;
  /** Whether a secret field holds something. */
  filled?: boolean;
  checked?: boolean;
  /** Where a link goes: a path on the same site, else host and path. */
  href?: string;
  /** A drop-down list's options, the first ones. */
  options?: string[];
  /** Enter may add a line or send what was written, as in a chat. */
  multiline?: boolean;
  disabled?: boolean;
  /** Clicking it, or Enter in it, sends a form that is not a search. */
  submitsForm?: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  elements: PageElement[];
  /** Elements past the snapshot's limit. */
  more: number;
  text: string;
}

export interface BrowserPage {
  goto(url: string, timeoutMs: number): Promise<void>;
  url(): string;
  title(): Promise<string>;
  text(): Promise<string>;
  screenshot(path: string): Promise<void>;
  /** Names the page's elements e1, e2…; the refs of an earlier snapshot stop counting. */
  snapshot(): Promise<PageSnapshot>;
  /** The element a ref of the latest snapshot names, as it is now; null once it left the page. */
  element(ref: string): Promise<PageElement | null>;
  /** The element that has the keyboard focus; null for none. */
  focused(): Promise<PageElement | null>;
  click(ref: string, timeoutMs: number): Promise<void>;
  fill(ref: string, text: string, timeoutMs: number): Promise<void>;
  /** Chooses an option by its label or value; the label chosen, or null when there is no such option. */
  select(ref: string, option: string, timeoutMs: number): Promise<string | null>;
  press(key: string): Promise<void>;
  /** False when there is no earlier page in the tab. */
  back(timeoutMs: number): Promise<boolean>;
  /** Clicks the element and saves the file it downloads at `path`; its size. */
  download(ref: string, path: string, timeoutMs: number, maxBytes: number): Promise<number>;
}

/** What the operations need from a browser; Playwright in the VM, a fake in tests. */
export interface BrowserDriver {
  /** The task's page; `agentId` names the saved session a new one starts from. */
  page(taskId: string, agentId?: string): Promise<BrowserPage>;
  close(): Promise<void>;
  /** Replaces the DNS-based check, for tests that run without a network. */
  blocked?(host: string): Promise<boolean>;
  /** Whether a browser can be started at all (Chromium installed). */
  ready?(): Promise<boolean>;
}

export class BrowserError extends Error {}

/** A lookup is believed this long: a name's addresses can change. */
const RESOLVED_FOR_MS = 60_000;
const resolved = new Map<string, { blocked: boolean; at: number }>();

/** True when a host, or any address it resolves to, is off limits. */
export async function blockedHost(host: string): Promise<boolean> {
  if (isPrivateHost(host)) return true;
  if (isIP(host)) return false;
  const cached = resolved.get(host);
  if (cached && Date.now() - cached.at < RESOLVED_FOR_MS) return cached.blocked;
  let addrs: { address: string }[];
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    // Blocked, but not remembered: a failed lookup may work next time.
    return true;
  }
  const blocked = addrs.length === 0 || addrs.some((a) => isPrivateHost(a.address));
  if (resolved.size > 2_000) resolved.clear();
  resolved.set(host, { blocked, at: Date.now() });
  return blocked;
}

// ── What a step does, as far as the worker can tell ──────────────────────────

/** Words on a button or a link that spend money. A backstop, not a list of every shop. */
const PAYMENT_WORDS =
  /\b(?:buy|purchase|pay|checkout|check out|place (?:my |your |the )?order|order now|complete (?:my |your |the )?(?:order|purchase)|confirm (?:and pay|(?:my |your |the )?(?:order|purchase|payment))|donate|acheter|payer|commander|paiement|comprar|pagar|kaufen|bezahlen)\b/i;

/** Words that send, publish or change something someone else sees. */
const SUBMIT_WORDS =
  /\b(?:send|submit|post|comment|publish|delete|remove|confirm|save|sign up|register|create (?:an |my |your )?account|reply|tweet|share|invite|transfer|subscribe|unsubscribe|book|reserve|envoyer|publier|supprimer|confirmer|valider|enregistrer|partager|s'inscrire|inscription|répondre|réserver|enviar|publicar|eliminar|borrar|guardar|senden|löschen|speichern)\b/i;

/** Pages where sending a form is paying. */
const PAYMENT_PAGE = /checkout|payment|billing|purchase|\/pay(?:\/|$)|commande|paiement/i;

const RANK: Record<BrowserEffect, number> = { none: 0, submit: 1, payment: 2 };

/**
 * The least a click on this element does, from its name, the name the model
 * gave it, whether it sends a form, and the page it is on.
 */
export function requiredEffect(el: PageElement, claimed: string, pageUrl: string): BrowserEffect {
  const words = `${el.name} ${claimed}`;
  if (PAYMENT_WORDS.test(words)) return "payment";
  if (!el.submitsForm && !SUBMIT_WORDS.test(words)) return "none";
  let path = "";
  try {
    path = new URL(pageUrl).pathname;
  } catch {
    // Not a URL: judged by the words alone.
  }
  return PAYMENT_PAGE.test(path) ? "payment" : "submit";
}

/** Roles that a press of Space or Enter activates, as a click would. */
const ACTIVATED = new Set(["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "checkbox", "radio", "switch", "option"]);

/** The least a key press does on the focused element. */
export function keyEffect(key: string, focused: PageElement | null, pageUrl: string): BrowserEffect {
  if (!focused) return "none";
  if (key === "Enter") {
    const effect = requiredEffect(focused, "", pageUrl);
    // Enter in a chat box sends the message.
    return focused.multiline && effect === "none" ? "submit" : effect;
  }
  if (key === "Space" && ACTIVATED.has(focused.role)) return requiredEffect(focused, "", pageUrl);
  return "none";
}

function checkEffect(required: BrowserEffect, declared: BrowserEffect, what: string): void {
  if (RANK[declared] >= RANK[required]) return;
  throw new BrowserError(
    required === "payment"
      ? `${what} looks like it spends money: propose it again with "effect": "payment" (it then waits for the user)`
      : `${what} looks like it sends or changes something: propose it again with "effect": "submit"`,
  );
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/["'`“”‘’«»]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Whether the element still has the name the model saw. An unnamed one (an icon) is known by its ref alone. */
export function nameMatches(actual: string, claimed: string): boolean {
  const a = norm(actual);
  const b = norm(claimed);
  if (!a) return true;
  return a.includes(b) || b.includes(a);
}

// ── What the model reads ─────────────────────────────────────────────────────

const DEFAULT_SNAPSHOT_CHARS = 8_000;
/** The page after a step, in that step's result: the model sees what it did. */
const AFTER_STEP_CHARS = 6_000;

export function elementLine(el: PageElement): string {
  let line = `[${el.ref}] ${el.role}${el.name ? ` "${el.name}"` : ""}`;
  if (el.secret) line += el.filled ? " (filled)" : " (empty)";
  if (el.value !== undefined) line += ` = "${el.value}"`;
  if (el.checked !== undefined) line += el.checked ? " (checked)" : " (not checked)";
  if (el.options?.length) line += ` options: ${el.options.join(" | ")}`;
  if (el.href) line += ` → ${el.href}`;
  if (el.disabled) line += " (disabled)";
  if (el.submitsForm) line += ACTIVATED.has(el.role) ? " (sends the form)" : " (Enter sends the form)";
  return line;
}

/** The page as the model reads it: where it is, what one can use, then its text, within maxChars. */
export function formatSnapshot(snap: PageSnapshot, maxChars: number): string {
  const head = `Page: ${snap.title || "(untitled)"}\nURL: ${snap.url}\n\n`;
  let out = head + (snap.elements.length ? "Elements:\n" : "No elements to use on this page.\n");
  let room = Math.floor(maxChars * 0.75) - out.length;
  let shown = 0;
  for (const el of snap.elements) {
    const line = elementLine(el);
    if (line.length + 1 > room) break;
    out += `${line}\n`;
    room -= line.length + 1;
    shown += 1;
  }
  const hidden = snap.elements.length - shown + snap.more;
  if (hidden > 0) out += `… and ${hidden} more (a larger maxChars shows more)\n`;
  const text = snap.text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const left = maxChars - out.length - 8;
  if (text && left > 200) out += `\nText:\n${text.length > left ? `${text.slice(0, left - 8)}\n…(cut)` : text}`;
  return out.trimEnd();
}

// ── The operations ───────────────────────────────────────────────────────────

async function pageFor(ctx: OpContext, browser: BrowserDriver): Promise<BrowserPage> {
  return browser.page(ctx.taskId, ctx.agentId);
}

async function openPage(ctx: OpContext, browser: BrowserDriver): Promise<BrowserPage> {
  const page = await pageFor(ctx, browser);
  if (page.url() === "about:blank") throw new BrowserError("no page is open; navigate first");
  return page;
}

/** The element a ref names, refused when it is gone or is not the one the model saw. */
async function target(page: BrowserPage, ref: string, claimed: string): Promise<PageElement> {
  const el = await page.element(ref);
  if (!el) throw new BrowserError(`${ref} is not on the page any more: take a new browser.snapshot`);
  if (!nameMatches(el.name, claimed)) {
    throw new BrowserError(`${ref} is now ${el.role} "${el.name}", not "${claimed}": take a new browser.snapshot`);
  }
  if (el.disabled) throw new BrowserError(`${ref} ("${el.name || claimed}") is disabled`);
  return el;
}

const label = (el: PageElement, claimed: string) => `${el.role} "${el.name || claimed}"`;

/** After a step: where the page went, and what is on it now. */
async function settled(ctx: OpContext, page: BrowserPage, done: string, before: string): Promise<OpResult> {
  const now = page.url();
  if (now !== before) {
    const title = await page.title().catch(() => "");
    ctx.report("browser.navigation", { url: now, title: title.slice(0, 200) });
  }
  let snap: PageSnapshot;
  try {
    snap = await page.snapshot();
  } catch (err) {
    if (err instanceof BrowserError) throw err;
    return { result: `${done} The page is now ${now}.` };
  }
  return { result: `${done}\n\n${formatSnapshot(snap, AFTER_STEP_CHARS)}` };
}

export async function navigate(ctx: OpContext, args: OpArgs<"browser.navigate">, browser: BrowserDriver): Promise<OpResult> {
  const url = new URL(args.url);
  if (await (browser.blocked ?? blockedHost)(url.hostname)) throw new BrowserError(`${url.hostname} is on a private network or could not be looked up`);
  const page = await pageFor(ctx, browser);
  await page.goto(args.url, ctx.deadlineMs);
  const title = (await page.title()).slice(0, 200);
  ctx.report("browser.navigation", { url: page.url(), title });
  return { result: `Opened "${title}" at ${page.url()}` };
}

export async function extractText(ctx: OpContext, args: OpArgs<"browser.extract_text">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  const max = args.maxChars ?? 20_000;
  const text = (await page.text()).replace(/\n{3,}/g, "\n\n").trim();
  return { result: text.length > max ? `${text.slice(0, max)}\n…(cut at ${max} characters)` : text };
}

export async function screenshot(ctx: OpContext, args: OpArgs<"browser.screenshot">, browser: BrowserDriver): Promise<OpResult> {
  const page = await pageFor(ctx, browser);
  const path = await inside(ctx.dir, args.name);
  await page.screenshot(path);
  ctx.report("browser.screenshot_available", { path: args.name });
  return { result: `Saved a screenshot of ${page.url()} to ${args.name}.` };
}

export async function snapshot(ctx: OpContext, args: OpArgs<"browser.snapshot">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  return { result: formatSnapshot(await page.snapshot(), args.maxChars ?? DEFAULT_SNAPSHOT_CHARS) };
}

export async function click(ctx: OpContext, args: OpArgs<"browser.click">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  const el = await target(page, args.ref, args.element);
  checkEffect(requiredEffect(el, args.element, page.url()), args.effect, `"${el.name || args.element}"`);
  const before = page.url();
  await page.click(args.ref, ctx.deadlineMs);
  return settled(ctx, page, `Clicked ${label(el, args.element)}.`, before);
}

/** Roles one can type in. */
const TYPABLE = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

export async function type(ctx: OpContext, args: OpArgs<"browser.type">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  const el = await target(page, args.ref, args.element);
  if (el.secret || el.role === "password") {
    throw new BrowserError("this is a password or card field: the model never handles credentials. Ask the user to fill it in themselves");
  }
  if (!TYPABLE.has(el.role)) throw new BrowserError(`${args.ref} is a ${el.role}, not a field one can type in`);
  const before = page.url();
  await page.fill(args.ref, args.text, ctx.deadlineMs);
  return settled(ctx, page, `Typed into ${label(el, args.element)}.`, before);
}

export async function select(ctx: OpContext, args: OpArgs<"browser.select">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  const el = await target(page, args.ref, args.element);
  if (el.role !== "select") {
    throw new BrowserError(`${args.ref} is a ${el.role}: browser.select works on a drop-down list (select); open other menus with browser.click`);
  }
  const before = page.url();
  const chosen = await page.select(args.ref, args.option, ctx.deadlineMs);
  if (chosen === null) {
    const options = el.options?.length ? `; its options: ${el.options.join(" | ")}` : "";
    throw new BrowserError(`"${el.name || args.element}" has no option "${args.option}"${options}`);
  }
  return settled(ctx, page, `Chose "${chosen}" in ${label(el, args.element)}.`, before);
}

export async function press(ctx: OpContext, args: OpArgs<"browser.press">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  const focused = await page.focused();
  const on = focused ? ` on ${focused.role} "${focused.name}"` : "";
  checkEffect(keyEffect(args.key, focused, page.url()), args.effect, `${args.key}${on}`);
  const before = page.url();
  await page.press(args.key);
  return settled(ctx, page, `Pressed ${args.key}${on}.`, before);
}

export async function back(ctx: OpContext, _args: OpArgs<"browser.back">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  const before = page.url();
  if (!(await page.back(ctx.deadlineMs))) throw new BrowserError("there is no earlier page in this tab");
  return settled(ctx, page, "Went back.", before);
}

export async function download(ctx: OpContext, args: OpArgs<"browser.download">, browser: BrowserDriver): Promise<OpResult> {
  const page = await openPage(ctx, browser);
  const el = await target(page, args.ref, args.element);
  // A download is a click: one that does more goes through browser.click and its effect.
  checkEffect(requiredEffect(el, args.element, page.url()), "none", `"${el.name || args.element}"`);
  const path = await inside(ctx.dir, args.path);
  if (await stat(path).then(() => true, () => false)) throw new PathError(`${args.path} already exists; choose another name`);
  await mkdir(dirname(path), { recursive: true, mode: 0o750 });
  const bytes = await page.download(args.ref, path, ctx.deadlineMs, MAX_BROWSER_DOWNLOAD_BYTES);
  ctx.report("artifact.created", { path: args.path, bytes });
  return { result: `Downloaded ${bytes} bytes from ${label(el, args.element)} to ${args.path}.` };
}

// ── Page-side code ───────────────────────────────────────────────────────────
// Plain JavaScript, run in the page by Playwright, which sends a function's
// source: the worker is compiled without the DOM's types.

const PAGE_HELPERS = String.raw`
  const SEL = "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton],[contenteditable=''],[contenteditable='true'],[contenteditable='plaintext-only']";
  const ROLES = new Set(["button","link","checkbox","radio","switch","tab","menuitem","menuitemcheckbox","menuitemradio","option","combobox","textbox","searchbox","slider","spinbutton"]);
  const clean = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  const visible = (el) => {
    if (el.closest("[aria-hidden='true'],[inert]")) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none";
  };
  const textOfId = (id) => { const n = document.getElementById(id); return n ? clean(n.innerText || n.textContent) : ""; };
  const typeOf = (el) => (el.getAttribute("type") || "").toLowerCase();
  const nameOf = (el) => {
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    const by = el.getAttribute("aria-labelledby");
    if (by) { const t = clean(by.split(/\s+/).map(textOfId).join(" ")); if (t) return t; }
    const tag = el.tagName;
    if (tag === "INPUT") {
      const type = typeOf(el);
      if (type === "submit" || type === "button" || type === "reset") return clean(el.value) || type;
      if (type === "image") return clean(el.getAttribute("alt")) || "image";
    }
    if (el.labels && el.labels.length) {
      const t = clean(Array.from(el.labels).map((l) => l.innerText || l.textContent).join(" "));
      if (t) return t;
    }
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && !el.isContentEditable) {
      const t = clean(el.innerText || el.textContent);
      if (t) return t;
      const img = el.querySelector("img[alt]");
      if (img && clean(img.getAttribute("alt"))) return clean(img.getAttribute("alt"));
      const title = el.querySelector("svg title");
      if (title && clean(title.textContent)) return clean(title.textContent);
    }
    return clean(el.getAttribute("placeholder")) || clean(el.getAttribute("aria-placeholder")) || clean(el.getAttribute("title")) || clean(el.getAttribute("name"));
  };
  const roleOf = (el) => {
    const given = clean(el.getAttribute("role")).split(" ")[0];
    if (ROLES.has(given)) return given;
    const tag = el.tagName;
    if (tag === "A") return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return "select";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const type = typeOf(el);
      if (type === "password") return "password";
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return "button";
      if (type === "checkbox" || type === "radio") return type;
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "file") return "file";
      if (type === "search") return "searchbox";
      if (type === "color" || type === "date" || type === "time" || type === "datetime-local" || type === "month" || type === "week") return type;
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    return tag.toLowerCase();
  };
  const secretField = (el) => {
    if (el.tagName !== "INPUT") return false;
    if (typeOf(el) === "password") return true;
    const auto = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (/(^|\s)(cc-|one-time-code|current-password|new-password)/.test(auto)) return true;
    return /card.?num|cc.?num|cvv|cvc|csc|security.?code|iban/i.test((el.getAttribute("name") || "") + " " + (el.id || ""));
  };
  const searchForm = (form) => {
    if (form.getAttribute("role") === "search" || form.closest("[role=search]")) return true;
    // A form that says it only fetches a page (method="get") changes nothing; one that says nothing may post.
    if ((form.getAttribute("method") || "").toLowerCase() === "get" && !form.querySelector("input[type=password]")) return true;
    if (form.querySelector("input[type=search]")) return true;
    const hint = (form.getAttribute("action") || "") + " " + (form.id || "") + " " + (form.getAttribute("class") || "") + " " + (form.getAttribute("name") || "");
    if (/search|recherche|query/i.test(hint)) return true;
    return Array.from(form.querySelectorAll("input[name]")).some((i) => /^(q|query|search|s|k|keywords?)$/i.test(i.getAttribute("name") || ""));
  };
  const submitsForm = (el) => {
    const form = el.form || el.closest("form");
    if (!form || searchForm(form)) return false;
    const tag = el.tagName;
    const type = typeOf(el);
    if (tag === "BUTTON") return type === "" || type === "submit";
    if (tag === "INPUT") {
      if (type === "submit" || type === "image") return true;
      // Enter in a one-line field sends its form.
      return !["button", "reset", "checkbox", "radio", "file", "range", "color", "hidden"].includes(type);
    }
    return false;
  };
  const describe = (el) => {
    const role = roleOf(el);
    const out = { role, name: nameOf(el).slice(0, 100) };
    const tag = el.tagName;
    const type = typeOf(el);
    if (secretField(el)) { out.secret = true; out.filled = String(el.value || "").length > 0; }
    else if (tag === "INPUT" && (type === "checkbox" || type === "radio")) out.checked = !!el.checked;
    else if (el.hasAttribute("aria-checked")) out.checked = el.getAttribute("aria-checked") === "true";
    else if (tag === "SELECT") {
      const chosen = el.options[el.selectedIndex];
      if (chosen) out.value = clean(chosen.label || chosen.text).slice(0, 100);
      out.options = Array.from(el.options).slice(0, 20).map((o) => clean(o.label || o.text).slice(0, 60)).filter(Boolean);
    } else if (tag === "INPUT" || tag === "TEXTAREA") {
      const v = clean(el.value);
      if (v && type !== "submit" && type !== "button" && type !== "reset") out.value = v.slice(0, 100);
    } else if (el.isContentEditable) {
      const v = clean(el.innerText);
      if (v) out.value = v.slice(0, 100);
    }
    if (tag === "TEXTAREA" || el.isContentEditable || el.getAttribute("aria-multiline") === "true") out.multiline = true;
    if (tag === "A" && el.href) {
      try {
        const u = new URL(el.href, location.href);
        if (u.protocol === "http:" || u.protocol === "https:") out.href = (u.origin === location.origin ? u.pathname + u.search : u.host + u.pathname).slice(0, 100);
      } catch (e) {}
    }
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.disabled = true;
    if (submitsForm(el)) out.submitsForm = true;
    return out;
  };
`;

/** At most this many elements per snapshot. */
const MAX_ELEMENTS = 300;

const COLLECT_JS = `(max) => {${PAGE_HELPERS}
  const els = [];
  const info = [];
  let more = 0;
  const walk = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.matches(SEL) && visible(el)) {
        if (els.length < max) { els.push(el); info.push(describe(el)); } else more += 1;
      }
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);
  const body = document.body;
  const text = body ? String(body.innerText || "").slice(0, 30000) : "";
  return { els, info, more, text };
}`;

const SUMMARY_JS = "(found) => ({ info: found.info, more: found.more, text: found.text })";

const DESCRIBE_JS = `(el) => {${PAGE_HELPERS}
  return el.isConnected ? describe(el) : null;
}`;

const FOCUSED_JS = `() => {${PAGE_HELPERS}
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  return describe(el);
}`;

const OPTIONS_JS = String.raw`(el) => Array.from(el.options || []).map((o) => ({ label: String(o.label || o.text || "").replace(/\s+/g, " ").trim(), value: o.value }))`;

/**
 * A real function whose source is `source`, as Playwright wants it (it sends
 * the source to the page). Only for the constant scripts above: never a value
 * that came from a job, the backend or a page.
 */
const pageFn = (source: string): ((arg?: unknown) => unknown) => new Function(`return (${source});`)() as (arg?: unknown) => unknown;

const COLLECT = pageFn(COLLECT_JS);
const SUMMARY = pageFn(SUMMARY_JS);
const DESCRIBE = pageFn(DESCRIBE_JS);
const FOCUSED = pageFn(FOCUSED_JS);
const OPTIONS = pageFn(OPTIONS_JS);

/** How long one click or fill waits for its element to be ready. */
const ACTION_TIMEOUT_MS = 15_000;
/** How long the page is given to settle after a step. */
const SETTLE_MS = 500;
/** An idle task's tabs close after this. */
const IDLE_MS = 15 * 60_000;
/** A session is saved this long after the last step, once the page has settled. */
const SAVE_AFTER_MS = 1_500;

export interface PlaywrightOptions {
  log?: (line: string) => void;
  /**
   * The folder each agent's session is kept in: the worker's own, out of the
   * shell's reach. Without it no session outlives its task.
   */
  sessions?: string;
  /** A browser other than Playwright's Chromium (the tests on Windows use "msedge"). */
  channel?: string;
}

type Pw = typeof import("playwright");
type Page = import("playwright").Page;
type ElementHandle = import("playwright").ElementHandle;

interface Entry {
  page: Page;
  used: number;
  /** The host whose answer came from a private address; the session is closed. */
  refused: string | null;
  /** The agent whose session this context started from and is saved to. */
  agentId: string | null;
  /** The elements of the latest snapshot, by ref. */
  refs: Map<string, ElementHandle>;
  saveTimer: NodeJS.Timeout | null;
}

/** The real thing. Loaded lazily, so the worker starts even before Chromium is installed. */
export function playwrightDriver(options: PlaywrightOptions = {}): BrowserDriver {
  const log = options.log ?? (() => {});
  let browser: Awaited<ReturnType<Pw["chromium"]["launch"]>> | null = null;
  const pages = new Map<string, Entry>();
  /** One write at a time per agent's session file. */
  const writing = new Map<string, Promise<void>>();

  /**
   * Chromium in its own sandbox (Playwright leaves it off unless asked): a page
   * that breaks the renderer does not get the worker's user, its token and the
   * GitHub token of its jobs. A computer whose kernel allows no sandbox still
   * gets a browser, and says so in the worker's log.
   */
  const launch = async (pw: Pw) => {
    const channel = options.channel ? { channel: options.channel } : {};
    try {
      return await pw.chromium.launch({ headless: true, chromiumSandbox: true, ...channel });
    } catch (err) {
      log(`Chromium could not start in its sandbox (${(err instanceof Error ? err.message : String(err)).split("\n")[0]}); starting it without`);
      return pw.chromium.launch({ headless: true, ...channel });
    }
  };

  const sessionFile = (agentId: string | null): string | null =>
    options.sessions && agentId && /^[a-z0-9-]{1,24}$/.test(agentId) ? join(options.sessions, `${agentId}.json`) : null;

  /** Writes the context's cookies and site storage to its agent's file, readable by the worker alone. */
  const save = (entry: Entry): Promise<void> => {
    const file = sessionFile(entry.agentId);
    if (!file || entry.refused) return Promise.resolve();
    const previous = writing.get(file) ?? Promise.resolve();
    const next = previous.then(async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await entry.page.context().storageState({ path: tmp });
        await chmod(tmp, 0o600);
        await rename(tmp, file);
      } catch (err) {
        await unlink(tmp).catch(() => {});
        // A context closed meanwhile has nothing more to save.
        if (!entry.page.isClosed()) log(`could not save ${entry.agentId}'s browser session: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      }
    });
    writing.set(file, next);
    return next;
  };

  const saveSoon = (entry: Entry) => {
    if (!sessionFile(entry.agentId)) return;
    if (entry.saveTimer) clearTimeout(entry.saveTimer);
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = null;
      void save(entry);
    }, SAVE_AFTER_MS);
    entry.saveTimer.unref();
  };

  const retire = async (taskId: string, entry: Entry) => {
    if (pages.get(taskId) === entry) pages.delete(taskId);
    if (entry.saveTimer) clearTimeout(entry.saveTimer);
    entry.saveTimer = null;
    await save(entry);
    await entry.page.context().close().catch(() => {});
  };

  const sweep = setInterval(() => {
    for (const [taskId, entry] of pages) {
      if (Date.now() - entry.used > IDLE_MS) void retire(taskId, entry);
    }
  }, 60_000);
  sweep.unref();

  const newContext = async (agentId: string | null) => {
    const pw: Pw = await import("playwright");
    browser ??= await launch(pw);
    const file = sessionFile(agentId);
    const saved = file && (await access(file).then(() => true, () => false)) ? file : undefined;
    const base = { acceptDownloads: true, serviceWorkers: "block" as const };
    if (!saved) return browser.newContext(base);
    try {
      return await browser.newContext({ ...base, storageState: saved });
    } catch (err) {
      log(`${agentId}'s saved browser session could not be read (${err instanceof Error ? err.message.split("\n")[0] : String(err)}); starting a new one`);
      return browser.newContext(base);
    }
  };

  return {
    async page(taskId, agentId) {
      let entry = pages.get(taskId);
      if (!entry) {
        const owner = agentId ?? null;
        const context = await newContext(owner);
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          const web = url.protocol === "http:" || url.protocol === "https:";
          if (!web && url.protocol !== "data:" && url.protocol !== "blob:") return route.abort("blockedbyclient");
          if (web && (await blockedHost(url.hostname))) return route.abort("blockedbyclient");
          return route.continue();
        });
        // context.route does not see WebSockets: the same rule, on their own route.
        await context.routeWebSocket(/.*/, async (ws) => {
          let host = "";
          try {
            host = new URL(ws.url()).hostname;
          } catch {
            // Not a URL: closed below.
          }
          if (!host || (await blockedHost(host))) {
            await ws.close({ code: 1008, reason: "blocked" });
            return;
          }
          ws.connectToServer();
        });
        const created: Entry = { page: await context.newPage(), used: Date.now(), refused: null, agentId: owner, refs: new Map(), saveTimer: null };
        // Where each answer really came from. A public name that Chromium
        // resolved to a private address (after our own lookup said otherwise)
        // ends the session before its page can be read, and it is not saved.
        context.on("response", (response) => {
          void response.serverAddr().then((addr) => {
            if (!addr || created.refused || !isPrivateHost(addr.ipAddress)) return;
            try {
              created.refused = new URL(response.url()).hostname;
            } catch {
              created.refused = addr.ipAddress;
            }
            if (pages.get(taskId) === created) pages.delete(taskId);
            if (created.saveTimer) clearTimeout(created.saveTimer);
            void context.close().catch(() => {});
          }, () => {});
        });
        entry = created;
        pages.set(taskId, entry);
      }
      entry.used = Date.now();
      const held = entry;
      const page = held.page;
      const refusal = () => new BrowserError(`${held.refused} answered from a private network address; the page was closed`);
      /** Runs one call on the page; a session closed for a private answer says so, whatever Chromium threw. */
      const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
        if (held.refused) throw refusal();
        try {
          const out = await call();
          if (held.refused) throw refusal();
          return out;
        } catch (err) {
          throw held.refused ? refusal() : err;
        }
      };
      const handle = (ref: string): ElementHandle => {
        const found = held.refs.get(ref);
        if (!found) throw new BrowserError(`${ref} is not in the latest snapshot: take a new browser.snapshot`);
        return found;
      };
      /** A step changed the page: let it settle, then keep the session. */
      const settle = async () => {
        await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(SETTLE_MS);
        saveSoon(held);
      };
      const stepTimeout = (timeoutMs: number) => Math.max(1_000, Math.min(timeoutMs - 2_000, ACTION_TIMEOUT_MS));
      return {
        goto: (url, timeoutMs) =>
          guarded(async () => {
            await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
            saveSoon(held);
          }),
        url: () => page.url(),
        title: () => guarded(() => page.title()),
        text: () => guarded(() => page.innerText("body")),
        screenshot: (path) =>
          guarded(async () => {
            await page.screenshot({ path, fullPage: false });
          }),
        snapshot: () =>
          guarded(async () => {
            const old = [...held.refs.values()];
            held.refs.clear();
            for (const h of old) void h.dispose().catch(() => {});
            const found = await page.evaluateHandle(COLLECT, MAX_ELEMENTS);
            const els = await found.getProperty("els");
            try {
              const summary = (await found.evaluate(SUMMARY)) as { info: Omit<PageElement, "ref">[]; more: number; text: string };
              const list = await els.getProperties();
              const elements: PageElement[] = [];
              summary.info.forEach((info, i) => {
                const el = list.get(String(i))?.asElement();
                if (!el) return;
                const ref = `e${i + 1}`;
                held.refs.set(ref, el);
                elements.push({ ref, ...info });
              });
              return { url: page.url(), title: await page.title(), elements, more: summary.more, text: summary.text };
            } finally {
              await els.dispose().catch(() => {});
              await found.dispose().catch(() => {});
            }
          }),
        element: (ref) =>
          guarded(async () => {
            const found = held.refs.get(ref);
            if (!found) return null;
            try {
              const info = (await found.evaluate(DESCRIBE)) as Omit<PageElement, "ref"> | null;
              return info ? { ref, ...info } : null;
            } catch {
              // Its page is gone.
              return null;
            }
          }),
        focused: () =>
          guarded(async () => {
            const info = (await page.evaluate(FOCUSED)) as Omit<PageElement, "ref"> | null;
            return info ? { ref: "", ...info } : null;
          }),
        click: (ref, timeoutMs) =>
          guarded(async () => {
            await handle(ref).click({ timeout: stepTimeout(timeoutMs) });
            await settle();
          }),
        fill: (ref, text, timeoutMs) =>
          guarded(async () => {
            await handle(ref).fill(text, { timeout: stepTimeout(timeoutMs) });
            await settle();
          }),
        select: (ref, option, timeoutMs) =>
          guarded(async () => {
            const el = handle(ref);
            const options = (await el.evaluate(OPTIONS)) as { label: string; value: string }[];
            const want = option.trim().toLowerCase();
            const match =
              options.find((o) => o.label.toLowerCase() === want) ??
              options.find((o) => o.value.toLowerCase() === want) ??
              options.find((o) => o.label.toLowerCase().includes(want));
            if (!match) return null;
            await el.selectOption({ value: match.value }, { timeout: stepTimeout(timeoutMs) });
            await settle();
            return match.label;
          }),
        press: (key) =>
          guarded(async () => {
            await page.keyboard.press(key);
            await settle();
          }),
        back: (timeoutMs) =>
          guarded(async () => {
            const before = page.url();
            const response = await page.goBack({ waitUntil: "domcontentloaded", timeout: timeoutMs });
            // A move within the same page answers null too: only an unchanged URL means there was nowhere to go.
            if (!response && page.url() === before) return false;
            await settle();
            return true;
          }),
        download: (ref, path, timeoutMs, maxBytes) =>
          guarded(async () => {
            const el = handle(ref);
            const [file] = await Promise.all([page.waitForEvent("download", { timeout: timeoutMs }), el.click({ timeout: stepTimeout(timeoutMs) })]);
            const failure = await file.failure();
            if (failure) throw new BrowserError(`the download failed: ${failure}`);
            const bytes = (await stat(await file.path())).size;
            if (bytes > maxBytes) {
              await file.delete().catch(() => {});
              throw new BrowserError(`the file is ${bytes} bytes, more than the ${maxBytes} a download may keep`);
            }
            await file.saveAs(path);
            await chmod(path, 0o640).catch(() => {});
            await file.delete().catch(() => {});
            saveSoon(held);
            return bytes;
          }),
      };
    },
    async ready() {
      try {
        const pw: Pw = await import("playwright");
        if (options.channel) return true;
        await access(pw.chromium.executablePath());
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      clearInterval(sweep);
      await Promise.all([...pages].map(([taskId, entry]) => retire(taskId, entry)));
      await browser?.close();
      browser = null;
    },
  };
}
