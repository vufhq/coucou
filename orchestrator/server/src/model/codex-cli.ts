// OpenAI's models through the Codex CLI, on the user's own ChatGPT subscription.
//
// Codex is an agent with many tools of its own: a shell, a JavaScript runner,
// a browser, control of the computer, images, plugins, apps, web search,
// helper agents. It is locked down four ways (see orchestrator/README.md):
//
//   1. A private home (CODEX_HOME, HOME, USERPROFILE): none of the user's own
//      config, skills, hooks, rules, MCP servers or plugins is loaded. vufh's
//      ChatGPT sign-in is made there once (`codex login` with that CODEX_HOME).
//   2. Every feature that gives a tool is switched off, in that home's
//      config.toml and again on the command line, with web search off, the
//      read-only sandbox, no approvals (a patch is refused, never applied), no
//      rules files, nothing saved, and an empty working folder.
//   3. Checked at every backend start: `codex debug prompt-input` lists the
//      tools the model would be given, and Codex is offered only when nothing
//      but the known, harmless ones is left. An update that brings a new tool
//      turns Codex off until that tool is reviewed here.
//   4. A tool step in a run (a command, a file change, an MCP call, a web
//      search, a helper agent…) stops the run, and the answer is refused.
//
// What remains is the model answering. Actions still go through the runner,
// the policy and the VM worker, like every other model.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelAdapter, ModelInput, ModelOutput, ModelProfile } from "./adapter.ts";
import { ModelError, extractJson } from "./adapter.ts";
import { LIMIT_WORDS, runCli, scrubbedEnv } from "./cli.ts";
import { cursorPrompt } from "./cursor-cli.ts";

export const CODEX_CLI_PROFILE: ModelProfile = {
  id: "codex-cli",
  provider: "codex-cli",
  model: "default",
  capabilities: { streaming: false, toolCalling: false, structuredOutput: false },
};

/** Every feature of Codex 0.172 that gives the model a tool or loads the user's setup. */
export const LOCKED_FEATURES = [
  "shell_tool", "unified_exec", "unified_exec_tty", "shell_snapshot", "js_repl", "js_repl_tools_only",
  "view_image", "image_generation", "browser_use", "browser_use_external", "browser_use_full_cdp_access",
  "browser_annotation_api", "in_app_browser", "in_app_local_automation", "computer_use",
  "apps", "enable_mcp_apps", "plugins", "remote_plugin", "plugin_sharing", "hooks",
  "skill_search", "skill_mcp_dependency_install", "tool_suggest", "tool_search", "search_tool",
  "standalone_web_search", "web_search_request", "web_search_cached", "workspace_dependencies",
  "multi_agent", "multi_agent_v2", "multi_agent_mode", "goals", "sleep_tool", "code_mode_host",
  "daemon_auto_start", "external_agent_memory_import",
] as const;

/**
 * What the model is still given once those are off, in Codex 0.172. None reads
 * a file or reaches the network: the JavaScript runner has neither; the patch
 * tool is refused by the read-only sandbox; there is no MCP server to list;
 * starting a helper agent stops the run.
 */
export const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  "functions.exec", "functions.wait", "functions.request_user_input", "functions.request_user_input_async",
  "functions.send_message_to_user_async", "functions.send_user_message_async", "clock.sleep",
  "collaboration.followup_task", "collaboration.interrupt_agent", "collaboration.list_agents",
  "collaboration.send_message", "collaboration.spawn_agent", "collaboration.wait_agent",
  // Inside the JavaScript runner.
  "exec.apply_patch", "exec.clock__curr_time", "exec.list_mcp_resource_templates", "exec.list_mcp_resources",
  "exec.read_mcp_resource",
]);

/** The only things a run may show: the answer, the model's thinking, its plan, an error. */
const QUIET_ITEMS: ReadonlySet<string> = new Set(["agent_message", "reasoning", "todo_list", "error"]);

export function lockedConfigToml(): string {
  return [
    'web_search = "disabled"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    "",
    "[features]",
    ...LOCKED_FEATURES.map((name) => `${name} = false`),
    "",
  ].join("\n");
}

/** The same lock on the command line, which wins over any config Codex finds. */
function lockArgs(): string[] {
  return [
    ...LOCKED_FEATURES.flatMap((name) => ["--disable", name]),
    "-c", 'web_search="disabled"',
    "-c", 'approval_policy="never"',
  ];
}

export function codexArgs(workDir: string, model?: string): string[] {
  const args = [
    "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-rules", "--color", "never",
    "--sandbox", "read-only", "-C", workDir, ...lockArgs(),
  ];
  if (model) args.push("--model", model);
  args.push("-");
  return args;
}

export function codexDebugArgs(model?: string): string[] {
  return ["debug", "prompt-input", ...lockArgs(), ...(model ? ["--model", model] : []), "hello"];
}

/** The child's environment: the private home, and the subscription sign-in only, never a key. */
export function codexEnv(home: string, base: NodeJS.ProcessEnv = scrubbedEnv()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"]) delete env[name];
  env.CODEX_HOME = home;
  env.HOME = home;
  env.USERPROFILE = home;
  env.CODEX_MANAGED_BY_NPM = "1";
  return env;
}

/** The tools in `codex debug prompt-input`'s output, nested ones as `exec.<name>`. */
export function modelTools(promptInput: unknown): string[] {
  const names: string[] = [];
  const walk = (tools: unknown, prefix: string) => {
    if (!Array.isArray(tools)) return;
    for (const tool of tools as Array<Record<string, unknown>>) {
      const name = typeof tool.name === "string" ? tool.name : String(tool.type);
      if (tool.type === "namespace") {
        walk(tool.tools, `${prefix}${name}.`);
        continue;
      }
      names.push(prefix + name);
      if (name === "exec" && typeof tool.description === "string") {
        for (const m of tool.description.matchAll(/### `([A-Za-z0-9_]+)`/g)) names.push(`exec.${m[1]}`);
      }
    }
  };
  if (Array.isArray(promptInput)) {
    for (const item of promptInput as Array<Record<string, unknown>>) {
      if (item.type === "additional_tools") walk(item.tools, "");
    }
  }
  return [...new Set(names)];
}

type CodexEvent = { type?: unknown; message?: unknown; error?: { message?: unknown }; item?: { type?: unknown; text?: unknown } };

function events(stdout: string): CodexEvent[] {
  const out: CodexEvent[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      out.push(JSON.parse(line) as CodexEvent);
    } catch {
      // Not an event.
    }
  }
  return out;
}

const toolStep = (e: CodexEvent) =>
  (e.type === "item.started" || e.type === "item.completed") &&
  typeof e.item?.type === "string" &&
  !QUIET_ITEMS.has(e.item.type);

/** Stop as soon as the answer is there, or as soon as the model reaches for a tool. */
export function codexResultReady(stdout: string): boolean {
  return events(stdout).some(
    (e) => toolStep(e) || (e.type === "item.completed" && e.item?.type === "agent_message") || e.type === "turn.failed",
  );
}

export function parseCodexResult(stdout: string): ModelOutput {
  const all = events(stdout);
  const tool = all.find(toolStep);
  if (tool) throw new ModelError("malformed_output", `Codex reached for a tool (${String(tool.item?.type)}) and was stopped: answer with the JSON object only`);
  const answer = all.findLast((e) => e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string");
  if (answer) {
    const text = answer.item!.text as string;
    return { text, json: extractJson(text) };
  }
  const failure = all.findLast((e) => e.type === "turn.failed" || e.type === "error");
  const said = String(failure?.error?.message ?? failure?.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (said && LIMIT_WORDS.test(said)) throw new ModelError("rate_limited", said);
  if (said && /log ?in|sign ?in|unauthori[sz]ed|\b401\b|auth/i.test(said)) {
    throw new ModelError("unavailable", `Codex is not signed in for vufh: ${said}`);
  }
  if (said) throw new ModelError("unavailable", `Codex: ${said}`);
  throw new ModelError("malformed_output", "Codex did not return an answer");
}

/** codex.exe inside an npm install of @openai/codex (`npm install -g @openai/codex`). */
export function codexExecutable(installDir: string): string | null {
  const triples: Array<[string, string]> = [
    ["codex-win32-x64", "x86_64-pc-windows-msvc"],
    ["codex-win32-arm64", "aarch64-pc-windows-msvc"],
  ];
  for (const [pkg, triple] of triples) {
    for (const root of [join(installDir, "node_modules", "@openai", pkg), join(installDir, "..", pkg)]) {
      const exe = join(root, "vendor", triple, "bin", "codex.exe");
      if (existsSync(exe)) return exe;
    }
  }
  return null;
}

export interface CodexCliOptions {
  /** Where `@openai/codex` is installed (`%APPDATA%\npm\node_modules\@openai\codex`). */
  installDir: string;
  /** A Codex model id; Codex's default when unset. */
  model?: string;
  /** Where the private home and the empty working folder live. */
  stateDir: string;
}

export class CodexCliAdapter implements ModelAdapter {
  private readonly options: CodexCliOptions;
  private readonly exe: string;
  readonly home: string;
  private readonly workDir: string;

  /** Throws when Codex is not installed; `ready()` says whether it may be used. */
  constructor(options: CodexCliOptions) {
    const exe = codexExecutable(options.installDir);
    if (!exe) throw new Error(`Codex is not installed in ${options.installDir}`);
    this.options = options;
    this.exe = exe;
    this.home = join(options.stateDir, "home");
    this.workDir = join(options.stateDir, "workspace");
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.workDir, { recursive: true });
    this.lock();
  }

  static available(installDir: string): boolean {
    return codexExecutable(installDir) !== null;
  }

  /**
   * Rewrites the locked config and drops whatever else could be loaded from
   * the home (hooks, skills, rules, plugins, instructions) and the working
   * folder's contents, before every run. The sign-in stays.
   */
  private lock(): void {
    writeFileSync(join(this.home, "config.toml"), lockedConfigToml());
    for (const name of ["hooks.json", "AGENTS.md", "AGENTS.override.md", "skills", "rules", "plugins", "prompts", ".agents"]) {
      rmSync(join(this.home, name), { recursive: true, force: true });
    }
    for (const name of readdirSync(this.workDir)) rmSync(join(this.workDir, name), { recursive: true, force: true });
  }

  /** Whether vufh's ChatGPT sign-in is there (`codex login status`, nothing sent anywhere). */
  async signedIn(): Promise<boolean> {
    const out = await this.run(["login", "status"], 20_000).catch(() => null);
    return out !== null && /logged in/i.test(out.text) && !/not logged in/i.test(out.text);
  }

  /** The command line to sign in, for the log and the README. */
  loginCommand(): string {
    return `$env:CODEX_HOME="${this.home}"; codex login`;
  }

  private run(args: string[], timeoutMs: number): Promise<{ code: number | null; text: string; stdout: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.exe, args, {
        cwd: this.workDir,
        env: codexEnv(this.home),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, text: `${out}\n${err}`, stdout: out });
      });
    });
  }

  /**
   * The start-up check: the tools Codex would give the model, with the lock on.
   * Returns the unknown ones (empty when Codex may be used), or throws when
   * the check itself could not run.
   */
  async unknownTools(): Promise<string[]> {
    this.lock();
    const out = await this.run(codexDebugArgs(this.options.model), 60_000);
    if (out.code !== 0) throw new Error(`codex debug prompt-input exited ${out.code}: ${out.text.replace(/\s+/g, " ").trim().slice(-300)}`);
    const tools = modelTools(JSON.parse(out.stdout));
    if (tools.length === 0) throw new Error("codex debug prompt-input listed no tools: its format changed");
    return tools.filter((name) => !KNOWN_TOOLS.has(name));
  }

  async generate(input: ModelInput): Promise<ModelOutput> {
    if (!existsSync(this.exe)) throw new ModelError("unavailable", "the Codex CLI is not installed any more");
    this.lock();
    const stdout = await runCli({
      command: this.exe,
      args: codexArgs(this.workDir, this.options.model),
      cwd: this.workDir,
      env: codexEnv(this.home),
      input: cursorPrompt(input),
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      label: "codex",
      resultReady: codexResultReady,
    });
    return parseCodexResult(stdout);
  }
}
