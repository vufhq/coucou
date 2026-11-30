// The orchestrator backend, as started by `npm start`. A separate process on
// purpose: closing vufh must not stop a running task.

import { join } from "node:path";
import { createBackend } from "./app.ts";
import { adoptLegacyDataDir, loadConfig, wslHostAddress } from "./config.ts";
import { Github, keyringSlot } from "./github.ts";
import { ClaudeCliAdapter } from "./model/claude-cli.ts";
import { CodexCliAdapter, CODEX_CLI_PROFILE } from "./model/codex-cli.ts";
import { CursorCliAdapter } from "./model/cursor-cli.ts";
import { OpenAICompatibleAdapter } from "./model/openai-compatible.ts";
import { OPENAI_KEY, OPENAI_PROFILE, OpenAIAdapter } from "./model/openai.ts";
import { CLAUDE_CLI_PROFILE, CURSOR_CLI_PROFILE, ModelRouter } from "./model/router.ts";
import { keyringEntry } from "./keyring.ts";
import { addSecret } from "./redact.ts";
import { loadTokens } from "./tokens.ts";
import { isRemoteVm, keepTunnel, type Tunnel } from "./tunnel.ts";
import { keepWslAlive, wslRunning, type VmProbe } from "./vm.ts";
import { keepWslDoor } from "./wsl-door.ts";

adoptLegacyDataDir();
const config = loadConfig();

/** ORCH_LOCAL_URL, kept only when it points at this machine: `local` means local. */
function loopbackUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    console.error(`orchestrator: ORCH_LOCAL_URL is not a URL: ${raw}`);
    process.exit(1);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || !(host === "localhost" || host === "::1" || /^127\./.test(host))) {
    console.error("orchestrator: ORCH_LOCAL_URL must be http://127.0.0.1, http://localhost or http://[::1]");
    process.exit(1);
  }
  return raw;
}
const tokens = await loadTokens(config.agents.map((a) => a.id));

// The subscriptions this machine has. Each falls back to the other only when
// it is rate-limited or unavailable (ORCH_MODEL_FALLBACK=0 turns that off).
const cursorInstall = process.env.ORCH_CURSOR_DIR ?? join(process.env.LOCALAPPDATA ?? "", "cursor-agent");
const hasCursor = CursorCliAdapter.available(cursorInstall);
// ChatGPT through the Codex CLI (`npm install -g @openai/codex`), locked down
// in codex-cli.ts and checked at every start: offered only when the tools it
// would give the model are the known, harmless ones.
const codexInstall = process.env.ORCH_CODEX_DIR ?? join(process.env.APPDATA ?? "", "npm", "node_modules", "@openai", "codex");
let codex: CodexCliAdapter | null = null;
if (CodexCliAdapter.available(codexInstall)) {
  try {
    const candidate = new CodexCliAdapter({
      installDir: codexInstall,
      model: process.env.ORCH_CODEX_MODEL,
      stateDir: process.env.ORCH_CODEX_STATE_DIR ?? join(config.dataDir, "codex"),
    });
    const unknown = await candidate.unknownTools();
    if (unknown.length > 0) {
      console.error(`orchestrator: Codex is not used: it would give the model tools vufh has not reviewed (${unknown.join(", ")})`);
    } else if (!(await candidate.signedIn())) {
      console.log(`orchestrator: Codex is installed but not signed in for vufh; to use your ChatGPT plan, run in PowerShell: ${candidate.loginCommand()}`);
    } else {
      codex = candidate;
    }
  } catch (err) {
    console.error(`orchestrator: Codex is not used: its tools could not be checked (${err instanceof Error ? err.message : String(err)})`);
  }
}
const localEndpoint = loopbackUrl(process.env.ORCH_LOCAL_URL);
const fallback = process.env.ORCH_MODEL_FALLBACK !== "0";

const models = new ModelRouter((line) => console.log(`orchestrator: ${line}`));
const fallbackIds = (ids: string[]) => (fallback ? ids : []);
models.register(
  { ...CLAUDE_CLI_PROFILE, model: process.env.ORCH_CLAUDE_MODEL ?? "default" },
  new ClaudeCliAdapter({ model: process.env.ORCH_CLAUDE_MODEL, workDir: join(config.dataDir, "model-sandbox") }),
  fallbackIds([
    ...(hasCursor ? [CURSOR_CLI_PROFILE.id] : []),
    ...(codex ? [CODEX_CLI_PROFILE.id] : []),
    ...(localEndpoint ? ["local"] : []),
  ]),
);
if (codex) {
  models.register(
    { ...CODEX_CLI_PROFILE, model: process.env.ORCH_CODEX_MODEL ?? "default" },
    codex,
    fallbackIds([
      CLAUDE_CLI_PROFILE.id,
      ...(hasCursor ? [CURSOR_CLI_PROFILE.id] : []),
      ...(localEndpoint ? ["local"] : []),
    ]),
  );
}
if (hasCursor) {
  models.register(
    { ...CURSOR_CLI_PROFILE, model: process.env.ORCH_CURSOR_MODEL ?? "default" },
    new CursorCliAdapter({
      installDir: cursorInstall,
      model: process.env.ORCH_CURSOR_MODEL,
      stateDir: process.env.ORCH_CURSOR_STATE_DIR ?? join(config.dataDir, "cursor"),
    }),
    fallbackIds([
      CLAUDE_CLI_PROFILE.id,
      ...(codex ? [CODEX_CLI_PROFILE.id] : []),
      ...(localEndpoint ? ["local"] : []),
    ]),
  );
}
if (localEndpoint) {
  models.register(
    { id: "local", provider: "openai-compatible", model: process.env.ORCH_LOCAL_MODEL ?? "local", endpoint: localEndpoint, capabilities: { streaming: false, toolCalling: false, structuredOutput: false } },
    new OpenAICompatibleAdapter({
      endpoint: localEndpoint,
      model: process.env.ORCH_LOCAL_MODEL ?? "local",
    }),
  );
}
// OpenAI, when the user saved a key for it in vufh. Like Claude, an agent set
// to it moves on to the subscriptions above when it is limited or down; they
// never move on to OpenAI, whose calls are paid for by the request.
const openaiKey = await keyringEntry(OPENAI_KEY);
const readOpenaiKey = (): string | null => {
  try {
    const key = openaiKey.read();
    if (key) addSecret(key);
    return key;
  } catch {
    return null;
  }
};
if (readOpenaiKey()) {
  const model = process.env.ORCH_OPENAI_MODEL ?? OPENAI_PROFILE.model;
  models.register(
    { ...OPENAI_PROFILE, model },
    new OpenAIAdapter({ model, apiKey: readOpenaiKey }),
    fallbackIds([
      CLAUDE_CLI_PROFILE.id,
      ...(hasCursor ? [CURSOR_CLI_PROFILE.id] : []),
      ...(codex ? [CODEX_CLI_PROFILE.id] : []),
      ...(localEndpoint ? ["local"] : []),
    ]),
  );
}
if (!models.has(config.defaultModelProfile)) {
  console.error(`orchestrator: model profile ${config.defaultModelProfile} is not available; have ${models.list().map((p) => p.id).join(", ")}`);
  process.exit(1);
}
models.setDefault(config.defaultModelProfile);

// The user's GitHub sign-in lives in Credential Manager, beside the tokens.
const github = new Github({ clientId: config.githubClientId, slot: await keyringSlot() });
// A remote computer whose connection is down is "not running" to vufh; one
// whose connection holds while its worker stays silent is a worker problem.
const tunnels = new Map<string, Tunnel>();
const vmProbe: VmProbe = (vmId) =>
  isRemoteVm(vmId) ? Promise.resolve(tunnels.get(vmId)?.up() ? null : false) : wslRunning(vmId);
const backend = createBackend(config, tokens, models, { github, vmProbe });
const keepAlives = config.agents
  .filter((a) => process.platform === "win32" && a.vmId.startsWith("wsl:") && process.env.ORCH_KEEP_ALIVE !== "0")
  .map((a) => keepWslAlive(a.vmId.slice(4), (line) => console.log(`orchestrator: ${line}`)));
const { apiPort, workerPort } = await backend.listen();
// WSL computers call the backend on WSL's adapter, which comes and goes with WSL.
const wslDoor =
  config.followWsl && config.agents.some((a) => a.vmId.startsWith("wsl:"))
    ? keepWslDoor({
        port: workerPort,
        handler: (req, res) => backend.gateway.routing(req, res),
        addressOf: wslHostAddress,
        log: (line) => console.log(`orchestrator: ${line}`),
      })
    : null;
// Computers elsewhere: one SSH connection each, out from here, that their
// worker's calls come back through.
for (const a of config.agents) {
  if (!a.remote) continue;
  tunnels.set(
    a.vmId,
    keepTunnel(a.id, a.remote, { host: config.workerHost, port: workerPort }, (line) => console.log(`orchestrator: ${line}`), {
      keyFile: config.sshKeyFile,
    }),
  );
}
console.log(`orchestrator: API on http://${config.apiHost}:${apiPort}, workers on http://${config.workerHost}:${workerPort}`);
console.log(`orchestrator: data in ${config.dataDir}`);
console.log(
  `orchestrator: models ${models.list().map((p) => (p.fallbacks.length ? `${p.id} (then ${p.fallbacks.join(", ")})` : p.id)).join(", ")}; default ${config.defaultModelProfile}`,
);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    console.log("orchestrator: stopping; running tasks resume on the next start");
    for (const k of keepAlives) k.stop();
    for (const t of tunnels.values()) t.stop();
    void wslDoor?.close();
    void backend.close().then(() => process.exit(0));
  });
}
