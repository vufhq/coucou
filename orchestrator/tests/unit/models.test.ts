import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ModelError } from "../../server/src/model/adapter.ts";
import {
  CODEX_CLI_PROFILE,
  KNOWN_TOOLS,
  LOCKED_FEATURES,
  codexArgs,
  codexEnv,
  codexResultReady,
  lockedConfigToml,
  modelTools,
  parseCodexResult,
} from "../../server/src/model/codex-cli.ts";
import { claudeArgs } from "../../server/src/model/claude-cli.ts";
import { parseCliResult } from "../../server/src/model/cli.ts";
import {
  CursorCliAdapter,
  LOCKED_CONFIG,
  cursorArgs,
  cursorEnv,
  cursorPrompt,
  latestVersionDir,
} from "../../server/src/model/cursor-cli.ts";
import { OpenAIAdapter, OPENAI_PROFILE } from "../../server/src/model/openai.ts";
import { ModelRouter } from "../../server/src/model/router.ts";
import { ScriptedModel } from "../../server/src/model/scripted.ts";

const tmp = mkdtempSync(join(tmpdir(), "orch-models-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("Claude Code CLI adapter", () => {
  it("runs the CLI with every tool off and no session saved", () => {
    const args = claudeArgs({ system: "sys", prompt: "p", timeoutMs: 1, jsonSchema: { type: "object" } }, "sonnet");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    for (const flag of ["-p", "--restricted", "--strict-mcp-config", "--no-session-persistence"]) expect(args).toContain(flag);
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
  });
});

describe("Codex CLI adapter", () => {
  it("runs exec read-only, with every tool-giving feature off, nothing saved and no rules", () => {
    const args = codexArgs("C:\work", "gpt-6.2-sol");
    expect(args.slice(0, 5)).toEqual(["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-rules"]);
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(args[args.indexOf("-C") + 1]).toBe("C:\work");
    for (const feature of ["shell_tool", "unified_exec", "view_image", "computer_use", "browser_use", "apps", "plugins", "hooks", "multi_agent"]) {
      expect(LOCKED_FEATURES).toContain(feature);
    }
    for (const feature of LOCKED_FEATURES) expect(args.join(" ")).toContain(`--disable ${feature}`);
    expect(args).toContain('approval_policy="never"');
    expect(args).toContain('web_search="disabled"');
    for (const flag of ["--dangerously-bypass-approvals-and-sandbox", "--full-auto", "--trust", "--add-dir", "workspace-write", "danger-full-access"]) {
      expect(args).not.toContain(flag);
    }
    expect(args.at(-1)).toBe("-");
    expect(lockedConfigToml()).toContain("shell_tool = false");
    expect(lockedConfigToml()).toContain('sandbox_mode = "read-only"');
    expect(CODEX_CLI_PROFILE.id).toBe("codex-cli");
  });

  it("runs from a private home, on the ChatGPT sign-in only, never a key", () => {
    const env = codexEnv("C:\priv", { OPENAI_API_KEY: "sk-x", CODEX_API_KEY: "k", USERPROFILE: "C:\Users\me", PATH: "x" });
    expect(env).toMatchObject({ CODEX_HOME: "C:\priv", HOME: "C:\priv", USERPROFILE: "C:\priv", PATH: "x" });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
  });

  it("lists the tools Codex would give the model, and finds the ones not reviewed", () => {
    // The shape of `codex debug prompt-input`, trimmed.
    const exec = { type: "custom", name: "exec", description: "Run JavaScript\n### `apply_patch`\n…\n### `clock__curr_time`\n…" };
    const locked = [
      { type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [exec, { type: "function", name: "wait" }] }] },
      { type: "message", role: "developer", content: [] },
    ];
    expect(modelTools(locked)).toEqual(["functions.exec", "exec.apply_patch", "exec.clock__curr_time", "functions.wait"]);
    expect(modelTools(locked).filter((name) => !KNOWN_TOOLS.has(name))).toEqual([]);
    // Without the lock: the shell is back, and the check says so.
    const open = structuredClone(locked) as any;
    open[0].tools[0].tools[0].description += "\n### `exec_command`\n### `write_stdin`";
    expect(modelTools(open).filter((name) => !KNOWN_TOOLS.has(name))).toEqual(["exec.exec_command", "exec.write_stdin"]);
  });

  it("reads the answer, and stops a run that reaches for a tool", () => {
    const line = (value: unknown) => `${JSON.stringify(value)}\n`;
    const answer = line({ type: "thread.started" }) + line({ type: "item.completed", item: { type: "reasoning", text: "…" } }) +
      line({ type: "item.completed", item: { type: "agent_message", text: '{"kind":"done","summary":"Hi"}' } });
    expect(codexResultReady(line({ type: "turn.started" }))).toBe(false);
    expect(codexResultReady(answer)).toBe(true);
    expect(parseCodexResult(answer).json).toEqual({ kind: "done", summary: "Hi" });

    const reached = line({ type: "item.started", item: { type: "command_execution", command: "whoami" } });
    expect(codexResultReady(reached)).toBe(true);
    expect(() => parseCodexResult(reached + answer)).toThrow(
      expect.objectContaining({ code: "malformed_output", message: expect.stringContaining("command_execution") }),
    );
    for (const type of ["file_change", "mcp_tool_call", "web_search", "collab_tool_call"]) {
      expect(codexResultReady(line({ type: "item.started", item: { type } }))).toBe(true);
    }
  });

  it("takes a usage limit for a limit, and a missing sign-in for a model that is not there", () => {
    const failed = (message: string) => `${JSON.stringify({ type: "turn.failed", error: { message } })}\n`;
    expect(codexResultReady(failed("x"))).toBe(true);
    expect(() => parseCodexResult(failed("You've hit your usage limit. Try again in 3 hours."))).toThrow(
      expect.objectContaining({ code: "rate_limited" }),
    );
    expect(() => parseCodexResult(failed("Not logged in. Run codex login."))).toThrow(
      expect.objectContaining({ code: "unavailable", message: expect.stringMatching(/^Codex is not signed in for vufh/) }),
    );
    expect(() => parseCodexResult("")).toThrow(expect.objectContaining({ code: "malformed_output" }));
  });
});

describe("CLI results", () => {
  it("reads structured output, falls back to JSON in the text, and maps limits", () => {
    expect(parseCliResult(JSON.stringify({ result: "", structured_output: { kind: "done", summary: "x" } })).json).toEqual({
      kind: "done",
      summary: "x",
    });
    expect(parseCliResult(JSON.stringify({ result: '```json\n{"kind":"done","summary":"y"}\n```' })).json).toEqual({
      kind: "done",
      summary: "y",
    });
    expect(() => parseCliResult(JSON.stringify({ is_error: true, result: "Claude usage limit reached" }))).toThrow(
      expect.objectContaining({ code: "rate_limited" }),
    );
  });

  it("takes a limit notice printed in place of an answer for a limit, not a bad answer", () => {
    // Not flagged as an error: without this, three of them in a row failed a task in seconds.
    const notice = JSON.stringify({ type: "result", is_error: false, result: "You've hit your usage limit.\nTry again later." });
    expect(() => parseCliResult(notice)).toThrow(
      expect.objectContaining({ code: "rate_limited", message: "You've hit your usage limit. Try again later." }),
    );
    expect(() => parseCliResult("Error: model overloaded, please retry\n")).toThrow(expect.objectContaining({ code: "rate_limited" }));
    // Plain words without an answer stay a bad answer; an answer that mentions a limit stays an answer.
    expect(() => parseCliResult("something went wrong\n")).toThrow(expect.objectContaining({ code: "malformed_output" }));
    const answer = { kind: "done", summary: "The API has a rate limit of 10 requests a second." };
    expect(parseCliResult(JSON.stringify({ type: "result", result: JSON.stringify(answer) })).json).toEqual(answer);
  });

  it("does not mistake a code block inside the answer for a fence around it", () => {
    // Cursor's real answer that failed a task: a report whose content has a ```bash block.
    const answer = JSON.stringify({
      kind: "action",
      op: "fs.write_artifact",
      args: { path: "report.md", content: "# HTTPX\n\n```bash\npip install httpx\n```\n" },
    });
    expect(parseCliResult(JSON.stringify({ type: "result", result: answer })).json).toEqual(JSON.parse(answer));
    // Still read: a fenced answer, and an answer with a sentence around it.
    const fenced = "```json\n" + answer + "\n```";
    expect(parseCliResult(JSON.stringify({ type: "result", result: fenced })).json).toEqual(JSON.parse(answer));
    expect(parseCliResult(JSON.stringify({ type: "result", result: `Here you go: ${answer} Done.` })).json).toEqual(JSON.parse(answer));
    expect(() => parseCliResult(JSON.stringify({ type: "result", result: "I cannot do that." }))).toThrow(/no JSON object/);
  });

  it("takes the result line when a CLI prints something before it", () => {
    const out = `Update available\n${JSON.stringify({ type: "result", is_error: false, result: '{"kind":"done","summary":"z"}' })}\n`;
    expect(parseCliResult(out).json).toEqual({ kind: "done", summary: "z" });
  });
});

describe("Cursor CLI adapter", () => {
  it("runs read-only: ask mode, no --force, no MCP approval", () => {
    const args = cursorArgs("index.js", "gpt-5.3-codex");
    expect(args.slice(0, 7)).toEqual(["index.js", "-p", "--output-format", "stream-json", "--mode", "ask", "--trust"]);
    for (const flag of ["--force", "--yolo", "-f", "--approve-mcps", "--sandbox"]) expect(args).not.toContain(flag);
    expect(args[args.indexOf("--model") + 1]).toBe("gpt-5.3-codex");
  });

  it("denies every tool in the private home's config", () => {
    expect(LOCKED_CONFIG.permissions.allow).toEqual([]);
    expect(LOCKED_CONFIG.permissions.deny).toEqual(
      expect.arrayContaining(["Shell(*)", "Read(**)", "Write(**)", "WebFetch(*)", "Mcp(*:*)"]),
    );
  });

  it("runs from a private home, without the shell hint or an API key", () => {
    const env = cursorEnv("C:\\priv", { SHELL: "/usr/bin/bash", CURSOR_API_KEY: "k", USERPROFILE: "C:\\Users\\me", PATH: "x" });
    expect(env).toMatchObject({ USERPROFILE: "C:\\priv", HOME: "C:\\priv", CURSOR_CONFIG_DIR: join("C:\\priv", ".cursor"), PATH: "x" });
    expect(env.SHELL).toBeUndefined();
    expect(env.CURSOR_API_KEY).toBeUndefined();
  });

  it("carries the instructions and the schema in the prompt", () => {
    const text = cursorPrompt({ system: "SYS", prompt: "TASK", timeoutMs: 1, jsonSchema: { type: "object" } });
    expect(text.indexOf("SYS")).toBeLessThan(text.indexOf("TASK"));
    expect(text).toContain('{"type":"object"}');
  });

  it("runs the newest installed version, skipping incomplete ones", () => {
    const install = join(tmp, "cursor-agent");
    const exe = process.platform === "win32" ? "node.exe" : "node";
    for (const [name, complete] of [
      ["2026.9.30-aaaa", true],
      ["2026.10.14-bbbb", true],
      ["2026.11.2-cccc", false],
      ["2026.10.20-dddd.previous", true],
      ["extract-1234", true],
    ] as const) {
      mkdirSync(join(install, "versions", name), { recursive: true });
      if (complete) {
        writeFileSync(join(install, "versions", name, "index.js"), "");
        writeFileSync(join(install, "versions", name, exe), "");
      }
    }
    expect(latestVersionDir(install)).toBe(join(install, "versions", "2026.10.14-bbbb"));
    expect(latestVersionDir(join(tmp, "missing"))).toBeNull();
  });

  it("writes the lock, drops hooks and MCP servers, and keeps Cursor's caches", () => {
    const state = join(tmp, "state");
    const cursorDir = join(state, "home", ".cursor");
    mkdirSync(join(cursorDir, "plugins", "cache"), { recursive: true });
    writeFileSync(join(cursorDir, "hooks.json"), "{}");
    writeFileSync(join(cursorDir, "mcp.json"), "{}");
    writeFileSync(join(cursorDir, "plugins", "cache", "big.bin"), "x");
    mkdirSync(join(state, "workspace"), { recursive: true });
    writeFileSync(join(state, "workspace", "left-over.txt"), "x");
    new CursorCliAdapter({ installDir: join(tmp, "cursor-agent"), stateDir: state });
    const config = JSON.parse(readFileSync(join(cursorDir, "cli-config.json"), "utf8"));
    expect(config.permissions.deny).toContain("Read(**)");
    expect(() => readFileSync(join(cursorDir, "hooks.json"))).toThrow();
    expect(() => readFileSync(join(cursorDir, "mcp.json"))).toThrow();
    expect(readFileSync(join(cursorDir, "plugins", "cache", "big.bin"), "utf8")).toBe("x");
    expect(() => readFileSync(join(state, "workspace", "left-over.txt"))).toThrow();
  });
});

describe("OpenAI adapter", () => {
  type Seen = { path: string; auth: string | undefined; body: any };
  /** A stand-in for api.openai.com that answers each request with the next reply. */
  async function fakeOpenAI(replies: Array<{ status?: number; body: unknown }>) {
    const seen: Seen[] = [];
    const server = createServer(async (req: IncomingMessage, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      seen.push({ path: req.url ?? "", auth: req.headers.authorization, body: JSON.parse(raw) });
      const reply = replies.shift() ?? { status: 500, body: { error: { message: "no more replies" } } };
      res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    return { seen, baseUrl, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }
  const answer = (text: string) => ({
    status: "completed",
    output: [
      { type: "reasoning", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    ],
  });
  const input = { system: "SYS", prompt: "TASK", timeoutMs: 5_000, jsonSchema: { type: "object" } };

  it("asks for the next step as JSON, with no tools and nothing stored, and reads the answer", async () => {
    const api = await fakeOpenAI([{ body: answer('{"kind":"done","summary":"Hi"}') }]);
    try {
      const adapter = new OpenAIAdapter({ model: "gpt-test", apiKey: () => "sk-test-1234567890", baseUrl: api.baseUrl });
      const out = await adapter.generate(input);
      expect(out.json).toEqual({ kind: "done", summary: "Hi" });
      expect(api.seen[0]).toMatchObject({ path: "/v1/responses", auth: "Bearer sk-test-1234567890" });
      expect(api.seen[0]!.body).toEqual({
        model: "gpt-test",
        instructions: "SYS",
        input: "TASK",
        store: false,
        text: { format: { type: "json_schema", name: "decision", schema: { type: "object" }, strict: false } },
      });
      expect(api.seen[0]!.body.tools).toBeUndefined();
      expect(OPENAI_PROFILE.model).toMatch(/^gpt-/);
    } finally {
      await api.close();
    }
  });

  it("lets the next model try when OpenAI is limited, out of credit, down or refuses the key", async () => {
    const api = await fakeOpenAI([
      { status: 429, body: { error: { code: "insufficient_quota", message: "You exceeded your current quota." } } },
      { status: 429, body: { error: { code: "rate_limit_exceeded", message: "Rate limit reached for requests" } } },
      { status: 401, body: { error: { code: "invalid_api_key", message: "Incorrect API key provided: sk-proj-****abcd." } } },
      { status: 503, body: { error: { message: "The server is overloaded." } } },
      { status: 404, body: { error: { code: "model_not_found", message: "The model `gpt-nope` does not exist." } } },
    ]);
    try {
      const adapter = new OpenAIAdapter({ model: "gpt-test", apiKey: () => "sk-test-1234567890", baseUrl: api.baseUrl });
      await expect(adapter.generate(input)).rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("no credit left") });
      await expect(adapter.generate(input)).rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("Rate limit reached") });
      await expect(adapter.generate(input)).rejects.toMatchObject({ code: "unavailable", message: expect.stringMatching(/^OpenAI refused the API key/) });
      await expect(adapter.generate(input)).rejects.toMatchObject({ code: "unavailable", message: "OpenAI HTTP 503: The server is overloaded." });
      await expect(adapter.generate(input)).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("gpt-nope") });
    } finally {
      await api.close();
    }
  });

  it("calls nothing without a key, and takes a refusal or a cut-off answer for a bad answer", async () => {
    const api = await fakeOpenAI([
      { body: { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "I can't help with that." }] }] } },
      { body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] } },
    ]);
    try {
      const keyless = new OpenAIAdapter({ model: "gpt-test", apiKey: () => null, baseUrl: api.baseUrl });
      await expect(keyless.generate(input)).rejects.toMatchObject({ code: "unavailable", message: "no OpenAI API key is saved in vufh" });
      expect(api.seen).toHaveLength(0);
      const adapter = new OpenAIAdapter({ model: "gpt-test", apiKey: () => "sk-test-1234567890", baseUrl: api.baseUrl });
      await expect(adapter.generate(input)).rejects.toMatchObject({ code: "malformed_output", message: "OpenAI declined: I can't help with that." });
      await expect(adapter.generate(input)).rejects.toMatchObject({ code: "malformed_output", message: expect.stringContaining("max_output_tokens") });
    } finally {
      await api.close();
    }
  });

  it("gives up on a slow answer when the step's time is up", async () => {
    const server = createServer(() => {
      // Never answers.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const adapter = new OpenAIAdapter({ model: "gpt-test", apiKey: () => "sk-test-1234567890", baseUrl });
      await expect(adapter.generate({ ...input, timeoutMs: 200 })).rejects.toMatchObject({ code: "timeout" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("model router", () => {
  const profile = (id: string) => ({
    id,
    provider: "test",
    model: id,
    capabilities: { streaming: false, toolCalling: false, structuredOutput: false },
  });
  const input = { system: "", prompt: "", timeoutMs: 1 };

  it("falls back on a rate limit, and says which profile answered", async () => {
    const router = new ModelRouter();
    router.register(profile("a"), new ScriptedModel([new ModelError("rate_limited", "limit")]), ["b"]);
    router.register(profile("b"), new ScriptedModel([{ kind: "done", summary: "from b" }]));
    const out = await router.generate("a", input);
    expect(out.profileId).toBe("b");
    expect(out.json).toEqual({ kind: "done", summary: "from b" });
  });

  it("never falls back on a bad answer or a cancellation", async () => {
    for (const code of ["malformed_output", "cancelled", "timeout"] as const) {
      const router = new ModelRouter();
      const b = new ScriptedModel([{ kind: "done", summary: "b" }]);
      router.register(profile("a"), new ScriptedModel([new ModelError(code, code)]), ["b"]);
      router.register(profile("b"), b);
      await expect(router.generate("a", input)).rejects.toMatchObject({ code, profileId: "a" });
      expect(b.calls).toHaveLength(0);
    }
  });

  it("says which profile failed, the fallback's own when it was the one", async () => {
    const router = new ModelRouter();
    router.register(profile("a"), new ScriptedModel([new ModelError("rate_limited", "limit")]), ["b"]);
    router.register(profile("b"), new ScriptedModel([new ModelError("malformed_output", "no JSON object in the answer")]));
    await expect(router.generate("a", input)).rejects.toMatchObject({ code: "malformed_output", profileId: "b" });
  });

  it("says in the log which model could not answer and which one is tried next", async () => {
    const lines: string[] = [];
    const router = new ModelRouter((line) => lines.push(line));
    router.register(profile("openai"), new ScriptedModel([new ModelError("rate_limited", "OpenAI: the account has no credit left")]), ["claude"]);
    router.register(profile("claude"), new ScriptedModel([{ kind: "done", summary: "from claude" }]));
    expect((await router.generate("openai", input)).profileId).toBe("claude");
    expect(lines).toEqual(["model openai could not answer (OpenAI: the account has no credit left); trying claude"]);
  });

  it("sends a task whose model is gone (its key was removed) to the default", async () => {
    const router = new ModelRouter();
    router.register(profile("claude"), new ScriptedModel([{ kind: "done", summary: "from claude" }]));
    await expect(router.generate("openai", input)).rejects.toMatchObject({ code: "unavailable", message: "unknown model profile openai" });
    router.setDefault("claude");
    expect((await router.generate("openai", input)).profileId).toBe("claude");
  });

  it("lists each profile with its fallbacks", () => {
    const router = new ModelRouter();
    router.register(profile("a"), new ScriptedModel([]), ["b"]);
    expect(router.list()).toEqual([expect.objectContaining({ id: "a", fallbacks: ["b"] })]);
  });
});
