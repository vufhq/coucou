// What may run without a human, what needs a click, and what never runs.
// The model only proposes; this is where its proposal becomes a decision.

import {
  BrowserEffect,
  DEFAULT_RULE_LEVEL,
  effectCovers,
  effectOfName,
  effectRefusal,
  isPrivateHost,
  type Operation,
  type RuleLevel,
} from "@vufh-orchestrator/protocol";

export type Verdict =
  | { verdict: "allow" }
  | { verdict: "approve"; reason: string }
  | { verdict: "deny"; reason: string };

export interface PolicyContext {
  /** Domains a human already approved for this agent. */
  approvedDomains: readonly string[];
  /** The agent's rule level (protocol's RuleLevel); 2 when left out. */
  ruleLevel?: RuleLevel;
  /** For git.*: left out, every GitHub operation is refused. */
  github?: GithubContext;
  /** For a click or a key press that sends something: left out, a level-3 agent asks. */
  browser?: BrowserContext;
}

export interface BrowserContext {
  /** Clicks and key presses that sent something on a website, started today by this agent. */
  submitsToday: number;
  /** How many a level-3 agent sends a day before it asks again. */
  submitBudget: number;
}

export interface GithubContext {
  /** The user switched this agent's GitHub access on in HQ. */
  allowed: boolean;
  /** vufh is signed in to GitHub. */
  connected: boolean;
  /** Repos this agent cloned with git.clone → their default branch then. */
  repos: Readonly<Record<string, string>>;
  /** git.push steps this agent started today. */
  pushesToday: number;
  /** How many pushes a level-3 agent makes a day before it asks again. */
  pushBudget: number;
}

/** Branches a push always asks for, whatever the level, beside the repo's default one. */
const PROTECTED_BRANCHES = new Set(["main", "master"]);

const EVERYTHING = "this agent asks before every action";

/** The registrable-ish part a human approves: `docs.python.org` → `python.org`. */
export function domainOf(host: string): string {
  const parts = host.toLowerCase().split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const tail2 = parts.slice(-2).join(".");
  // Two-part public suffixes common enough to matter (co.uk, com.au…).
  if (/^(?:co|com|org|net|gov|ac|edu)\.[a-z]{2}$/.test(tail2)) return parts.slice(-3).join(".");
  return tail2;
}

/** What the approval card shows: the op and the exact thing it touches. */
export function describeTarget(op: Operation): string {
  const a = op.args;
  switch (op.op) {
    case "browser.navigate":
      return String(a.url);
    case "terminal.run":
      return (a.argv as string[]).join(" ");
    case "terminal.shell":
      return String(a.command);
    case "fs.write_artifact":
    case "fs.read":
    case "fs.fetch":
    case "fs.receive":
      return String(a.path);
    case "browser.screenshot":
      return String(a.name);
    case "browser.click":
      return `"${String(a.element)}"`;
    case "browser.type": {
      const text = String(a.text).replace(/\s+/g, " ");
      return `"${String(a.element)}" ← "${text.length > 80 ? `${text.slice(0, 80)}…` : text}"`;
    }
    case "browser.select":
      return `"${String(a.element)}" → "${String(a.option)}"`;
    case "browser.press":
      return String(a.key);
    case "browser.download":
      return `"${String(a.element)}" → ${String(a.path)}`;
    case "browser.snapshot":
    case "browser.back":
      return "";
    case "git.clone":
      return `${String(a.repo)} → ${String(a.dir)}`;
    case "git.push":
      return `${String(a.repo)} ← ${String(a.dir)} (${String(a.branch)})`;
    case "team.propose": {
      const team = a.team as { name?: string; id?: string };
      const members = a.members as { name: string; role: string }[];
      return `Create team ${team.name ?? team.id}: ${members.map((member) => `${member.name} (${member.role})`).join(", ")}`;
    }
    case "team.retire":
      return `Retire agent ${String(a.agentId)}`;
    case "skill.use":
      return String(a.name);
    case "skill.save": {
      // The card shows what the agents would follow, not only its name.
      const instructions = String(a.instructions);
      const shown = instructions.length > 1_500 ? `${instructions.slice(0, 1_500)}…` : instructions;
      return `Save skill "${String(a.name)}": ${String(a.description)}\n\n${shown}`;
    }
    case "team.organize":
    case "agent.delegate":
    case "agent.answer":
    case "agent.wait":
      return "";
    default:
      return "";
  }
}

// The levels (see RuleLevel): 1 asks before every action that does something,
// 2 before a site's first visit and anything not read-only by argv (today's
// rules), 3 and 4 let those through. What is denied stays denied at every
// level, and creating or retiring an agent always asks.
export function decide(op: Operation, ctx: PolicyContext): Verdict {
  const a = op.args;
  const level = ctx.ruleLevel ?? DEFAULT_RULE_LEVEL;
  switch (op.op) {
    case "browser.navigate": {
      const url = new URL(String(a.url));
      if (url.username || url.password) return { verdict: "deny", reason: "URLs with credentials are not allowed" };
      if (isPrivateHost(url.hostname)) return { verdict: "deny", reason: "the host machine and private networks are off limits" };
      if (level >= 3) return { verdict: "allow" };
      const domain = domainOf(url.hostname);
      if (level === 1) return { verdict: "approve", reason: `${EVERYTHING}: opens ${domain}` };
      if (ctx.approvedDomains.includes(domain)) return { verdict: "allow" };
      return { verdict: "approve", reason: `first visit to ${domain}` };
    }
    // Retired (protocol's RETIRED_OPS): it ran outside the shell's sandbox. A
    // step written before the update is refused like any other, at every level.
    case "terminal.run":
      return { verdict: "deny", reason: "terminal.run is no longer available: use terminal.shell" };
    // The shell runs as the computer's `runner` user, which cannot reach the
    // worker, its token, Windows or the local network: the computer is the
    // boundary, as in rakazo, so code runs without a click. The same shell can
    // rewrite any file, so an overwrite asks no more either. Except at level 1.
    case "terminal.shell":
    case "fs.write_artifact":
      return level === 1 ? { verdict: "approve", reason: EVERYTHING } : { verdict: "allow" };
    // Reading what is already there never asks.
    case "browser.extract_text":
    case "browser.screenshot":
    case "browser.snapshot":
    case "fs.list":
    case "fs.read":
      return { verdict: "allow" };
    // Using a page the agent already opened: filling a field, choosing an
    // option, going back, saving a file it links to. Nothing leaves the
    // browser until a click or a key sends it, below.
    case "browser.download": {
      // A download is a click: a "Buy" passed off as one goes through browser.click.
      const required = effectOfName(String(a.element));
      if (required !== "none") return { verdict: "deny", reason: effectRefusal(required, `"${String(a.element)}"`) };
      return level === 1 ? { verdict: "approve", reason: EVERYTHING } : { verdict: "allow" };
    }
    case "browser.type":
    case "browser.select":
    case "browser.back":
      return level === 1 ? { verdict: "approve", reason: EVERYTHING } : { verdict: "allow" };
    // A click or a key: what it does is what the model declared, which the
    // worker checks against the element. Spending money asks at every level;
    // sending something asks at level 2, and at level 3 past the day's budget.
    // A click whose very name says it does more is sent back before any card:
    // the user is asked about what it does, never about a lesser label.
    case "browser.click":
    case "browser.press": {
      const what = op.op === "browser.click" ? `"${String(a.element)}"` : `the ${String(a.key)} key`;
      const effect = BrowserEffect.catch("none").parse(a.effect);
      if (op.op === "browser.click") {
        const required = effectOfName(String(a.element));
        if (!effectCovers(effect, required)) return { verdict: "deny", reason: effectRefusal(required, what) };
      }
      if (effect === "payment") return { verdict: "approve", reason: `spending money always needs the user's approval: ${what}` };
      if (level === 1) return { verdict: "approve", reason: `${EVERYTHING}: ${what}` };
      if (effect !== "submit" || level === 4) return { verdict: "allow" };
      if (level === 2) return { verdict: "approve", reason: `sends or changes something on a website: ${what}` };
      const budget = ctx.browser;
      if (!budget || budget.submitsToday >= budget.submitBudget) {
        return { verdict: "approve", reason: `past today's budget of ${budget?.submitBudget ?? 0} website submissions: ${what}` };
      }
      return { verdict: "allow" };
    }
    case "fs.fetch":
    case "fs.receive":
      // A download for the user, or a file the user attached, asked by the
      // backend; never a model's step.
      return { verdict: "deny", reason: "not an operation the model can use" };
    // The user's account: risky. Pushing to the default branch asks at every level.
    case "git.clone":
    case "git.push": {
      const gh = ctx.github;
      if (!gh?.connected) return { verdict: "deny", reason: "vufh is not signed in to GitHub (Settings → Tasks → GitHub)" };
      if (!gh.allowed) return { verdict: "deny", reason: "this agent may not use the user's GitHub account (the user switches it on in HQ)" };
      const repo = String(a.repo);
      const known = Object.hasOwn(gh.repos, repo);
      if (op.op === "git.clone") {
        if (level === 1) return { verdict: "approve", reason: `${EVERYTHING}: clones ${repo}` };
        if (level === 2 && !known) return { verdict: "approve", reason: `first clone of ${repo} through the user's GitHub account` };
        return { verdict: "allow" };
      }
      if (!known) return { verdict: "deny", reason: `clone ${repo} with git.clone first; only repos cloned that way can be pushed` };
      const branch = String(a.branch);
      if (branch === gh.repos[repo] || PROTECTED_BRANCHES.has(branch)) {
        return { verdict: "approve", reason: `pushes to ${branch}, the main branch of ${repo}` };
      }
      if (level <= 2) return { verdict: "approve", reason: `publishes the branch ${branch} to ${repo} on GitHub` };
      if (level === 3 && gh.pushesToday >= gh.pushBudget) {
        return { verdict: "approve", reason: `past today's budget of ${gh.pushBudget} pushes: publishes ${branch} to ${repo}` };
      }
      return { verdict: "allow" };
    }
    case "team.propose":
      return { verdict: "approve", reason: "creating agents always needs the user's approval" };
    case "team.retire":
      return { verdict: "approve", reason: "retiring an agent always needs the user's approval" };
    case "team.organize":
    case "agent.delegate":
    case "agent.answer":
    case "agent.wait":
      return { verdict: "allow" };
    // Reading a skill the user wrote or approved.
    case "skill.use":
      return { verdict: "allow" };
    // A skill is followed by every agent it names, in every later task: what
    // goes in it is the user's call, at every level.
    case "skill.save":
      return { verdict: "approve", reason: "saving a skill changes how agents work: it always needs the user's approval" };
  }
}
