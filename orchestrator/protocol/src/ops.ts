// The only operations a worker will ever run. The model proposes one of
// these, the backend's policy decides, and the worker validates it again
// before touching anything: a bug on either side cannot widen the set.

import { z } from "zod";
import { AgentId, AgentOutfit } from "./tasks.ts";
import { SkillDescription, SkillInstructions, SkillName } from "./library.ts";

/**
 * A path inside the task's own folder: relative, forward slashes, no `..`,
 * no hidden segments. The worker still resolves it with realpath.
 */
export const RelPath = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/, "relative path of letters, digits, . _ -")
  .refine((p) => p.split("/").every((seg) => seg !== ".." && seg !== "." && !seg.startsWith(".")), "no . or .. segments");

/** How long a shell command may run, unless the model asks for less or more. */
export const SHELL_DEFAULT_TIMEOUT_SEC = 120;
export const SHELL_MAX_TIMEOUT_SEC = 600;

/** `owner/name` on github.com. */
export const GithubRepo = z
  .string()
  .max(140)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, "owner/name of a GitHub repository")
  .refine((r) => !r.endsWith(".git") && !r.split("/")[1]!.startsWith("."), "owner/name, without .git");

/** A branch name git accepts, never an option and never a full ref. */
export const BranchName = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/, "a branch name of letters, digits and . _ / -")
  .refine(
    (b) => !b.startsWith("refs/") && !b.includes("..") && !b.includes("//") && !b.endsWith("/") && !b.endsWith(".") && !b.endsWith(".lock") && !b.split("/").some((s) => s.startsWith(".")),
    "not a valid branch name",
  );

export const HttpUrl =z.url({ protocol: /^https?$/, error: "http or https URL" }).max(2_000);

/** The largest file the user may attach to a message. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** The largest file browser.download keeps. */
export const MAX_BROWSER_DOWNLOAD_BYTES = 100 * 1024 * 1024;

/** An element of the page, by the ref the latest browser.snapshot gave it. */
export const ElementRef = z.string().regex(/^e[1-9]\d{0,4}$/, "a ref from browser.snapshot, like e12");

/**
 * The element's name as the snapshot showed it. It goes on the approval card,
 * and the worker acts only when the ref still names that element.
 */
export const ElementName = z.string().trim().min(1).max(120);

/**
 * What a click or a key press does beyond the page itself, as the model sees
 * it: "none" opens, expands, searches or filters; "submit" sends, posts,
 * saves, deletes or signs up (a change someone else sees); "payment" spends
 * money. The policy asks according to it, and the worker refuses a step whose
 * element plainly does more than it says.
 */
export const BrowserEffect = z.enum(["none", "submit", "payment"]);
export type BrowserEffect = z.infer<typeof BrowserEffect>;

/**
 * Words on a button or a link that spend money. A backstop shared by the
 * policy (on the name the model gives) and the worker (on the element's own
 * name too), not a list of every shop.
 */
export const PAYMENT_WORDS =
  /\b(?:buy|purchase|pay|checkout|check out|place (?:my |your |the )?order|order now|complete (?:my |your |the )?(?:order|purchase)|confirm (?:and pay|(?:my |your |the )?(?:order|purchase|payment))|donate|acheter|payer|commander|paiement|comprar|pagar|kaufen|bezahlen)\b/i;

/** Words that send, publish or change something someone else sees. */
export const SUBMIT_WORDS =
  /\b(?:send|submit|post|comment|publish|delete|remove|confirm|save|sign up|register|create (?:an |my |your )?account|reply|tweet|share|invite|transfer|subscribe|unsubscribe|book|reserve|envoyer|publier|supprimer|confirmer|valider|enregistrer|partager|s'inscrire|inscription|répondre|réserver|enviar|publicar|eliminar|borrar|guardar|senden|löschen|speichern)\b/i;

const EFFECT_RANK: Record<BrowserEffect, number> = { none: 0, submit: 1, payment: 2 };

/** The least a click on an element so named does, from its name alone. */
export function effectOfName(name: string): BrowserEffect {
  if (PAYMENT_WORDS.test(name)) return "payment";
  return SUBMIT_WORDS.test(name) ? "submit" : "none";
}

/** Whether a declared effect covers what the step does. */
export function effectCovers(declared: BrowserEffect, required: BrowserEffect): boolean {
  return EFFECT_RANK[declared] >= EFFECT_RANK[required];
}

/** Why a step declared as less than it does is refused, worded the same by the policy and the worker. */
export function effectRefusal(required: BrowserEffect, what: string): string {
  return required === "payment"
    ? `${what} looks like it spends money: propose it again with "effect": "payment" (it then waits for the user)`
    : `${what} looks like it sends or changes something: propose it again with "effect": "submit"`;
}

/** The keys browser.press may press, by Playwright's names. */
export const BROWSER_KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
] as const;

export const WORKER_OPS = {
  "browser.navigate": z.object({ url: HttpUrl }).strict(),
  "browser.extract_text": z.object({ maxChars: z.number().int().min(100).max(50_000).optional() }).strict(),
  "browser.screenshot": z.object({ name: RelPath.refine((p) => p.endsWith(".png"), "must end in .png") }).strict(),
  // The page as a list of the elements one can use, each with a ref.
  "browser.snapshot": z.object({ maxChars: z.number().int().min(500).max(18_000).optional() }).strict(),
  "browser.click": z.object({ ref: ElementRef, element: ElementName, effect: BrowserEffect }).strict(),
  // Fills a field (replacing what it held). Never a password field: the model handles no password.
  "browser.type": z.object({ ref: ElementRef, element: ElementName, text: z.string().max(4_000) }).strict(),
  "browser.select": z.object({ ref: ElementRef, element: ElementName, option: z.string().trim().min(1).max(200) }).strict(),
  "browser.press": z.object({ key: z.enum(BROWSER_KEYS), effect: BrowserEffect }).strict(),
  "browser.back": z.object({}).strict(),
  // Clicks a link or button that downloads a file, and saves it in the task folder.
  "browser.download": z.object({ ref: ElementRef, element: ElementName, path: RelPath }).strict(),
  "fs.write_artifact": z
    .object({ path: RelPath, content: z.string().max(200_000), overwrite: z.boolean().optional() })
    .strict(),
  "fs.list": z.object({}).strict(),
  "fs.read": z.object({ path: RelPath }).strict(),
  "fs.fetch": z.object({ path: RelPath }).strict(),
  // A file the user attached, pulled from the backend into the task folder.
  "fs.receive": z
    .object({
      path: RelPath,
      upload: z.uuid(),
      bytes: z.number().int().min(0).max(MAX_ATTACHMENT_BYTES),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict(),
  // Retired (RETIRED_OPS): still named so an older worker's hello and old steps parse.
  "terminal.run": z.object({ argv: z.array(z.string().min(1).max(1_000)).min(1).max(32) }).strict(),
  // A bash command line on the shared computer, as its sandboxed `runner`
  // user. `cwd` is a folder under the task folder, or `~/…` for the agent's
  // own folder that outlives the task.
  "terminal.shell": z
    .object({
      command: z.string().min(1).max(8_000),
      cwd: z
        .string()
        .max(200)
        .regex(/^(?:~|~\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/, "a folder in the task folder, or ~/…")
        .refine((p) => p.split("/").every((seg) => seg !== ".." && seg !== "."), "no . or .. segments")
        .optional(),
      timeoutSec: z.number().int().min(1).max(SHELL_MAX_TIMEOUT_SEC).optional(),
    })
    .strict(),
  // Through the user's GitHub account. The worker runs git itself, with the
  // token only in that one process: the shell never gets it.
  "git.clone": z.object({ repo: GithubRepo, dir: RelPath }).strict(),
  // Pushes the local branch `branch` of the repo in `dir` to the same branch
  // of `repo`, never forced. `repo` must be one this agent cloned with git.clone.
  "git.push": z.object({ repo: GithubRepo, dir: RelPath, branch: BranchName }).strict(),
} as const;

/** Operations that use the user's GitHub account. */
export const GITHUB_OPS: ReadonlySet<string> = new Set(["git.clone", "git.push"]);

const Member = z
  .object({
    name: z.string().trim().min(1).max(40),
    role: z.string().trim().min(1).max(60),
    color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
    outfit: AgentOutfit.optional(),
    persona: z.string().trim().min(1).max(1_000),
    // Ignored: every agent shares one computer. Still accepted so a reply
    // that names one doesn't fail to parse.
    computerId: AgentId.optional(),
  })
  .strict();

const OrganizeChange = z.union([
  z.object({ renameTeam: z.object({ teamId: z.string().min(1), name: z.string().trim().min(1).max(40) }).strict() }).strict(),
  z
    .object({
      moveAgent: z.object({ agentId: AgentId, teamId: z.string().min(1).nullable(), order: z.number().int().min(0).optional() }).strict(),
    })
    .strict(),
  z.object({ setRole: z.object({ agentId: AgentId, role: z.string().trim().min(1).max(60) }).strict() }).strict(),
  z.object({ renameAgent: z.object({ agentId: AgentId, name: z.string().trim().min(1).max(40) }).strict() }).strict(),
  z
    .object({
      restyle: z
        .object({
          agentId: AgentId,
          color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
          outfit: AgentOutfit.optional(),
        })
        .strict()
        .refine((value) => value.color !== undefined || value.outfit !== undefined, "color or outfit is required"),
    })
    .strict(),
]);

export const MANAGEMENT_OPS = {
  "team.propose": z
    .object({
      team: z.union([
        z.object({ name: z.string().trim().min(1).max(40) }).strict(),
        z.object({ id: z.string().min(1) }).strict(),
      ]),
      members: z.array(Member).min(1).max(8),
    })
    .strict(),
  "team.organize": z.object({ changes: z.array(OrganizeChange).min(1).max(20) }).strict(),
  "team.retire": z.object({ agentId: AgentId }).strict(),
  "agent.delegate": z
    .object({
      assignments: z
        .array(z.object({ agentId: AgentId, message: z.string().trim().min(1).max(4_000) }).strict())
        .min(1)
        .max(6),
    })
    .strict(),
  "agent.answer": z.object({ taskId: z.string().min(1), answer: z.string().trim().min(1).max(2_000) }).strict(),
  "agent.wait": z.object({ taskIds: z.array(z.string().min(1)).max(12).optional() }).strict(),
  // Reads one of the skills the agent may use: its instructions come back to follow.
  "skill.use": z.object({ name: SkillName }).strict(),
  // Saves a procedure for later, or replaces the skill of that name. Always waits for the user.
  "skill.save": z.object({ name: SkillName, description: SkillDescription, instructions: SkillInstructions }).strict(),
} as const;

export const OPS = { ...WORKER_OPS, ...MANAGEMENT_OPS } as const;

export type WorkerOpName = keyof typeof WORKER_OPS;
/** Kept worker-only: existing workers send this list in hello unchanged. */
export const OP_NAMES = Object.keys(WORKER_OPS) as WorkerOpName[];
export const WorkerOpName = z.enum(OP_NAMES as [WorkerOpName, ...WorkerOpName[]]);

export type ManagementOpName = keyof typeof MANAGEMENT_OPS;
export const MANAGEMENT_OP_NAMES = Object.keys(MANAGEMENT_OPS) as ManagementOpName[];
export const MANAGEMENT_OP_SET: ReadonlySet<OpName> = new Set(MANAGEMENT_OP_NAMES);

export type OpName = keyof typeof OPS;
export const ALL_OP_NAMES = Object.keys(OPS) as OpName[];
export const OpName = z.enum(ALL_OP_NAMES as [OpName, ...OpName[]]);

export type OpArgs<N extends OpName> = z.infer<(typeof OPS)[N]>;

export interface Operation {
  op: OpName;
  args: Record<string, unknown>;
}

/**
 * Operations that change nothing, or only write the same bytes again: safe to
 * run again after a lost worker.
 */
export const READ_ONLY_OPS: ReadonlySet<WorkerOpName> = new Set([
  "browser.navigate",
  "browser.extract_text",
  "browser.snapshot",
  "fs.list",
  "fs.read",
  "fs.fetch",
  "fs.receive",
]);

/**
 * Operations only the backend asks for, on the user's behalf (a file
 * download for vufh, a file the user attached). A model answer naming one
 * is refused.
 */
export const BACKEND_ONLY_OPS: ReadonlySet<OpName> = new Set(["fs.fetch", "fs.receive"]);

/**
 * Operations nothing runs any more. terminal.run started a program as the
 * worker's own user, outside the shell's sandbox: "read-only" commands such as
 * `sort --compress-program=…` or `cat` on a link reached the worker's token
 * and the network the shell is kept from. terminal.shell does all it did. The
 * model cannot propose one, the policy denies it and the worker refuses it.
 */
export const RETIRED_OPS: ReadonlySet<OpName> = new Set(["terminal.run"]);

/** What a model may propose. */
export const MODEL_OP_NAMES = ALL_OP_NAMES.filter((op) => !BACKEND_ONLY_OPS.has(op) && !RETIRED_OPS.has(op));

export type ParsedOp = { ok: true; op: Operation } | { ok: false; error: string };

export function parseOperation(op: unknown, args: unknown): ParsedOp {
  const name = OpName.safeParse(op);
  if (!name.success) return { ok: false, error: `unknown operation ${String(op).slice(0, 40)}` };
  const parsed = OPS[name.data].safeParse(args ?? {});
  if (!parsed.success) {
    return { ok: false, error: `${name.data}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"} ${i.message}`).join("; ")}` };
  }
  return { ok: true, op: { op: name.data, args: parsed.data as Record<string, unknown> } };
}
