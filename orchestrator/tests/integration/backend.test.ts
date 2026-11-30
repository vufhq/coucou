import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent, Task } from "@vufh-orchestrator/protocol";
import { ModelError, type ModelAdapter, type ModelInput, type ModelOutput } from "../../server/src/model/adapter.ts";
import { ScriptedModel } from "../../server/src/model/scripted.ts";
import type { ShellRunner } from "../../worker/src/ops/shell.ts";
import type { Worker } from "../../worker/src/worker.ts";
import {
  FakeBrowser,
  PNG_BYTES,
  WORKER_TOKEN,
  cleanup,
  workerTokenFor,
  ended,
  freePort,
  key,
  readEvents,
  startBackend,
  startWorker,
  tempDir,
  waitFor,
  type Running,
} from "./harness.ts";

const DOCS = "https://docs.example.org/install";
const act = (op: string, args: Record<string, unknown>, note = op) => ({ kind: "action", note, op, args });
const done = (summary: string) => ({ kind: "done", summary });

let running: Running[] = [];
let workers: Worker[] = [];
let dirs: string[] = [];

afterEach(async () => {
  for (const w of workers) w.stop();
  for (const r of running) await r.backend.close().catch(() => {});
  await cleanup(...dirs);
  running = [];
  workers = [];
  dirs = [];
});

async function setup(
  script: ConstructorParameters<typeof ScriptedModel>[0],
  ports?: { api: number; worker: number },
  options: Parameters<typeof startBackend>[4] = {},
  extraModels: Parameters<typeof startBackend>[3] = {},
) {
  const dataDir = await tempDir("orch-data-");
  const workspace = await tempDir("orch-ws-");
  dirs.push(dataDir, workspace);
  const model = new ScriptedModel(script);
  const r = await startBackend(dataDir, model, ports, extraModels, options);
  running.push(r);
  const browser = new FakeBrowser();
  browser.site.set(DOCS, { title: "Install guide", text: "Install with: pip install example\nRequires Python 3.10+." });
  const { worker, done: workerDone } = startWorker(workspace, r.workerPort, browser);
  workers.push(worker);
  return { r, model, browser, workspace, dataDir, workerDone };
}

async function submit(r: Running, prompt = "Summarise the install docs into report.md", extra: Record<string, unknown> = {}) {
  const res = await r.api<{ task: Task; created: boolean }>("/api/tasks", { body: { prompt, idempotencyKey: key(), ...extra } });
  expect(res.status).toBe(201);
  return res.body.task;
}

const taskEnd = (r: Running, taskId: string, timeoutMs = 10_000) =>
  readEvents(r.apiPort, { taskId, until: ended, timeoutMs });

describe("the vertical slice", () => {
  it("runs a task end to end: approval, browser, artifact, result", async () => {
    const { r, model, workspace } = await setup([
      act("browser.navigate", { url: DOCS }, "Open the install docs"),
      act("browser.extract_text", {}),
      (input) => {
        expect(input.prompt).toContain("pip install example");
        return act("fs.write_artifact", { path: "report.md", content: "# Install\n\n`pip install example`" });
      },
      done("Saved the install steps to report.md."),
    ]);
    const task = await submit(r);

    const approval = await readEvents(r.apiPort, { taskId: task.id, until: (e) => e.type === "approval.requested" });
    const requested = approval.at(-1)!;
    expect(requested.payload).toMatchObject({ op: "browser.navigate", target: DOCS, reason: "first visit to example.org" });
    expect((await r.api(`/api/tasks/${task.id}`)).body.task.status).toBe("waiting_for_approval");

    const decided = await r.api(`/api/agents/agent-01/approval`, {
      body: { approvalId: requested.payload.approvalId, decision: "approve" },
    });
    expect(decided.status).toBe(200);

    const events = await taskEnd(r, task.id);
    expect(events.at(-1)).toMatchObject({ type: "task.completed", payload: { artifacts: ["report.md"] } });
    expect(events.map((e) => e.type)).toEqual([
      "task.queued",
      "task.started",
      "approval.requested",
      "approval.resolved",
      "tool.started",
      "browser.navigation",
      "tool.completed",
      "tool.started",
      "tool.completed",
      "tool.started",
      "artifact.created",
      "tool.completed",
      "task.completed",
    ]);
    // Per-task sequence numbers have no gaps, global ones only go up.
    expect(events.map((e) => e.sequence)).toEqual(events.map((_, i) => i + 1));
    expect(events.every((e, i) => i === 0 || e.seq > events[i - 1]!.seq)).toBe(true);

    const report = await readFile(join(workspace, "tasks", task.id, "report.md"), "utf8");
    expect(report).toContain("pip install example");
    const final = (await r.api(`/api/tasks/${task.id}`)).body.task as Task;
    expect(final).toMatchObject({ status: "succeeded", steps: 3, result: { summary: "Saved the install steps to report.md." } });
    expect(model.calls).toHaveLength(4);
    // The approved site is remembered: the next task goes straight through.
    expect(r.backend.store.approvedDomains("agent-01")).toEqual(["example.org"]);
  });

  it("does not approve or run the same successful operation twice", async () => {
    const { r, model } = await setup([
      act("fs.write_artifact", { path: "report.md", content: "saved" }),
      act("fs.write_artifact", { path: "report.md", content: "saved" }),
      done("Saved the report."),
    ]);
    const task = await submit(r);
    const events = await taskEnd(r, task.id);

    expect(events.at(-1)).toMatchObject({ type: "task.completed" });
    expect(events.filter((e) => e.type === "tool.started")).toHaveLength(1);
    expect(events.filter((e) => e.type === "approval.requested")).toHaveLength(0);
    expect((await r.api(`/api/tasks/${task.id}`)).body.task.steps).toBe(1);
    expect(model.calls).toHaveLength(3);
  });

  it("returns the same task when a submit is retried", async () => {
    const { r } = await setup([done("ok")]);
    const body = { prompt: "hello", idempotencyKey: "retry-key-12345" };
    const first = await r.api("/api/tasks", { body });
    const second = await r.api("/api/tasks", { body });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.task.id).toBe(first.body.task.id);
    await taskEnd(r, first.body.task.id);
    const queued = r.backend.events.after(0).filter((e) => e.type === "task.queued");
    expect(queued).toHaveLength(1);
  });

  it("lets a client that reconnects pick up exactly where it stopped", async () => {
    const { r } = await setup([act("fs.list", {}), act("fs.list", {}), done("listed")]);
    const task = await submit(r, "list twice");
    const firstPart = await readEvents(r.apiPort, { until: (e) => e.type === "tool.started" });
    const resumeFrom = firstPart.at(-1)!.seq;
    const rest = await readEvents(r.apiPort, { after: resumeFrom, until: ended });
    const all = [...firstPart, ...rest];
    const seqs = all.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const stored = r.backend.events.after(0, { taskId: task.id }).map((e) => e.seq);
    expect(all.filter((e) => e.taskId === task.id).map((e) => e.seq)).toEqual(stored);
  });
});

describe("reliability", () => {
  it("survives a backend restart in the middle of a job without running anything twice", async () => {
    const ports = { api: await freePort(), worker: await freePort() };
    const { r, browser, dataDir } = await setup([act("browser.navigate", { url: DOCS })], ports);
    r.backend.store.approveDomain("agent-01", "example.org");
    const release = browser.hold();
    const task = await submit(r);
    await waitFor(() => browser.visits.length === 1, 5_000, "the worker to start the job");

    await r.backend.close();
    running = running.filter((x) => x !== r);
    // The job finishes while nobody is listening; the worker keeps the outcome.
    release();

    const model2 = new ScriptedModel([
      (input) => {
        expect(input.prompt).toContain('Opened "Install guide"');
        return done("Read the docs.");
      },
    ]);
    const r2 = await startBackend(dataDir, model2, ports);
    running.push(r2);
    const events = await taskEnd(r2, task.id, 15_000);
    expect(events.at(-1)?.type).toBe("task.completed");

    expect(r2.backend.store.tasks()).toHaveLength(1);
    expect(browser.visits).toEqual([DOCS]);
    const jobs = r2.backend.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE task_id = ?").get(task.id) as { n: number };
    expect(Number(jobs.n)).toBe(1);
    expect(events.filter((e) => e.type === "task.started")).toHaveLength(1);
  });

  it("cancels a running task and stops its job", async () => {
    const { r, browser } = await setup([act("browser.navigate", { url: DOCS })]);
    r.backend.store.approveDomain("agent-01", "example.org");
    const release = browser.hold();
    const task = await submit(r);
    await waitFor(() => browser.visits.length === 1, 5_000, "the job to start");
    const res = await r.api(`/api/tasks/${task.id}/cancel`, { method: "POST" });
    expect(res.status).toBe(200);
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)?.type).toBe("task.cancelled");
    const job = await waitFor(() => {
      const j = r.backend.store.db.prepare("SELECT status FROM jobs WHERE task_id = ?").get(task.id) as { status: string };
      return j.status === "cancelled" ? j : null;
    }, 5_000, "the job to be cancelled");
    expect(job.status).toBe("cancelled");
    release();
  });

  it("fails an operation that runs past its deadline, and tells the model", async () => {
    const { r, browser } = await setup([
      act("browser.navigate", { url: DOCS }),
      (input) => {
        expect(input.prompt).toMatch(/failed: no result within 1 s/);
        return done("The page did not load.");
      },
    ]);
    r.backend.store.approveDomain("agent-01", "example.org");
    browser.hold();
    const task = await submit(r, "open docs", { budget: { opTimeoutMs: 1_000 } });
    const events = await taskEnd(r, task.id);
    expect(events.find((e) => e.type === "tool.completed")?.payload).toMatchObject({ ok: false });
    expect(events.at(-1)?.type).toBe("task.completed");
  });

  it("fails the task when the whole budget runs out", async () => {
    const { r, browser } = await setup([act("browser.navigate", { url: DOCS })]);
    r.backend.store.approveDomain("agent-01", "example.org");
    browser.hold();
    const task = await submit(r, "open docs", { budget: { timeoutMs: 10_000, opTimeoutMs: 60_000 } });
    const events = await taskEnd(r, task.id, 15_000);
    expect(events.at(-1)).toMatchObject({ type: "task.failed", payload: { reason: "timeout" } });
  }, 20_000);

  it("waits for an offline computer without spending the task's time budget", async () => {
    const { r, workspace, workerDone } = await setup([act("fs.write_artifact", { path: "a.md", content: "x" }), done("saved")]);
    await waitFor(() => r.backend.store.computer("agent-01")?.status === "ready", 5_000, "the worker to connect");
    workers[0]!.stop();
    workers = [];
    await workerDone; // its last claim poll has ended, so it can take no job
    r.backend.store.setComputerStatus("agent-01", "offline");
    const task = await submit(r, "write a file", { budget: { timeoutMs: 10_000, opTimeoutMs: 60_000 } });
    await waitFor(
      () => r.backend.store.task(task.id)?.waitingReason === "computer_offline",
      5_000,
      "the task to wait for its computer",
    );
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    expect(r.backend.store.task(task.id)).toMatchObject({ status: "running", waitingReason: "computer_offline" });

    const { worker } = startWorker(workspace, r.workerPort, new FakeBrowser());
    workers.push(worker);
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(r.backend.store.task(task.id)?.waitingReason).toBeNull();
  }, 30_000);

  it("never re-runs a write its worker had started before restarting: the task fails as worker_lost", async () => {
    const { r } = await setup([act("fs.write_artifact", { path: "a.md", content: "x" })]);
    workers[0]!.stop(); // No live worker; we play one that restarts instead.
    workers = [];
    const task = await submit(r);
    const say = (path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${r.workerPort}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${WORKER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const claim = async () =>
      say("/worker/v1/jobs/claim", { agentId: "agent-01" }).then((res) => res.json() as Promise<{ job: { id: string } | null }>);
    const job = await waitFor(async () => (await claim()).job, 5_000, "a job to claim");
    // Back after a restart: its journal says the write had begun, not how far it got.
    const hello = await say("/worker/v1/hello", {
      agentId: "agent-01",
      version: "test",
      capabilities: [],
      journal: [{ jobId: job.id, state: "started" }],
    });
    expect(hello.status).toBe(200);
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)).toMatchObject({ type: "task.failed", payload: { reason: "worker_lost" } });
  });

  it("hands a read-only job to the worker again when the first one vanished", async () => {
    const { r, browser, workspace } = await setup([act("browser.navigate", { url: DOCS }), done("read")]);
    r.backend.store.approveDomain("agent-01", "example.org");
    workers[0]!.stop();
    workers = [];
    const task = await submit(r);
    await waitFor(
      async () =>
        (
          (await fetch(`http://127.0.0.1:${r.workerPort}/worker/v1/jobs/claim`, {
            method: "POST",
            headers: { Authorization: `Bearer ${WORKER_TOKEN}`, "Content-Type": "application/json" },
            body: JSON.stringify({ agentId: "agent-01" }),
          }).then((res) => res.json())) as { job: unknown }
        ).job,
      5_000,
      "a job to claim",
    );
    // A healthy worker arrives after the first one went silent.
    const { worker } = startWorker(workspace, r.workerPort, browser);
    workers.push(worker);
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(browser.visits).toEqual([DOCS]);
  });
});

describe("model retries", () => {
  it("shows the model what was wrong, and says which model and why when it never answers right", async () => {
    const tooLong = { kind: "action", note: "x".repeat(301), op: "fs.list", args: {} };
    const prompts: string[] = [];
    const { r } = await setup([
      tooLong,
      (input) => {
        prompts.push(input.prompt);
        return tooLong;
      },
      tooLong,
    ]);
    const task = await submit(r);
    const events = await taskEnd(r, task.id);
    expect(prompts[0]).toMatch(/Your previous answer was refused: the answer is not a decision object \(note: /);
    const failed = events.at(-1)!;
    expect(failed).toMatchObject({ type: "task.failed", payload: { reason: "model_error" } });
    expect(String(failed.payload.message)).toMatch(
      /^the model kept answering in a form the backend cannot use \(last: scripted: the answer is not a decision object \(note: /,
    );
  });

  it("asks again when the model timed out or could not be reached", async () => {
    const { r, model } = await setup([
      new ModelError("timeout", "no answer within 180 s"),
      new ModelError("unavailable", "claude exited with code 1"),
      done("third time lucky"),
    ]);
    const task = await submit(r);
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)).toMatchObject({ type: "task.completed", payload: { summary: "third time lucky" } });
    expect(model.calls).toHaveLength(3);
  });

  it("gives up once the pauses are used, and never retries a rate limit", async () => {
    const lost = () => new ModelError("unavailable", "down");
    const a = await setup([lost(), lost(), lost(), done("never")]);
    const t1 = await submit(a.r);
    expect((await taskEnd(a.r, t1.id)).at(-1)).toMatchObject({ type: "task.failed", payload: { reason: "model_error" } });
    expect(a.model.calls).toHaveLength(3);

    const b = await setup([new ModelError("rate_limited", "usage limit reached"), done("never")]);
    const t2 = await submit(b.r);
    expect((await taskEnd(b.r, t2.id)).at(-1)).toMatchObject({ type: "task.failed", payload: { reason: "rate_limited" } });
    expect(b.model.calls).toHaveLength(1);
  });
});

describe("safety", () => {
  it("reports a rejected approval to the model instead of running the operation", async () => {
    const { r, browser } = await setup([
      act("browser.navigate", { url: DOCS }),
      (input) => {
        expect(input.prompt).toContain("the user rejected this operation");
        return done("Could not open the docs without permission.");
      },
    ]);
    const task = await submit(r);
    const ev = await readEvents(r.apiPort, { taskId: task.id, until: (e) => e.type === "approval.requested" });
    await r.api("/api/agents/agent-01/approval", { body: { approvalId: ev.at(-1)!.payload.approvalId, decision: "reject" } });
    const events = await taskEnd(r, task.id);
    expect(events.find((e) => e.type === "approval.resolved")?.payload.decision).toBe("reject");
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(browser.visits).toEqual([]);
    // Answering twice is refused rather than applied twice.
    const again = await r.api("/api/agents/agent-01/approval", { body: { approvalId: ev.at(-1)!.payload.approvalId, decision: "approve" } });
    expect(again.status).toBe(409);
  });

  it("keeps secrets out of events, stored outcomes and the model's next prompt", async () => {
    const secret = "sk-ant-api03-SECRETSECRETSECRETSECRET";
    const { r, browser } = await setup([
      act("browser.navigate", { url: DOCS }),
      act("browser.extract_text", {}),
      (input) => {
        expect(input.prompt).not.toContain(secret);
        expect(input.prompt).toContain("[redacted]");
        return done("done");
      },
    ]);
    r.backend.store.approveDomain("agent-01", "example.org");
    browser.site.set(DOCS, { title: "Keys", text: `Use the key ${secret} to log in.` });
    const task = await submit(r);
    const events = await taskEnd(r, task.id);
    expect(JSON.stringify(events)).not.toContain(secret);
    const outcomes = r.backend.store.db.prepare("SELECT outcome FROM jobs").all() as { outcome: string }[];
    expect(JSON.stringify(outcomes)).not.toContain(secret);
  });

  it("refuses the browser a private address before asking anyone", async () => {
    const { r, browser } = await setup([
      act("browser.navigate", { url: "http://127.0.0.1:47621/worker/v1/hello" }),
      done("blocked"),
    ]);
    const task = await submit(r);
    const events = await taskEnd(r, task.id);
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    expect(events.find((e) => e.type === "tool.completed")?.payload).toMatchObject({ ok: false });
    expect(browser.visits).toEqual([]);
  });

  it("checks both tokens, and keeps them apart", async () => {
    const { r } = await setup([]);
    expect((await r.api("/api/agents", { token: "wrong" })).status).toBe(401);
    expect((await r.api("/api/agents", { token: WORKER_TOKEN })).status).toBe(401);
    const res = await fetch(`http://127.0.0.1:${r.workerPort}/worker/v1/heartbeat`, {
      method: "POST",
      headers: { Authorization: "Bearer test-api-token-0123456789", "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "agent-01", running: [] }),
    });
    expect(res.status).toBe(401);
  });

  it("refuses a task that is not well formed", async () => {
    const { r } = await setup([]);
    expect((await r.api("/api/tasks", { body: { prompt: "", idempotencyKey: key() } })).status).toBe(400);
    expect((await r.api("/api/tasks", { body: { prompt: "x", idempotencyKey: key(), agentId: "agent-99" } })).status).toBe(400);
  });
});

describe("files", () => {
  it("lists and downloads a task's files through the worker", async () => {
    const { r } = await setup([act("fs.write_artifact", { path: "report.md", content: "# Report" }), done("saved")]);
    const task = await submit(r);
    await taskEnd(r, task.id);
    const list = await r.api(`/api/agents/agent-01/files?taskId=${task.id}`);
    expect(list.status).toBe(200);
    expect(list.body.files).toEqual([{ path: "report.md", bytes: 8 }]);
    const file = await r.api(`/api/agents/agent-01/files/${task.id}/report.md`);
    expect(file).toEqual({ status: 200, body: "# Report" });
    expect((await r.api(`/api/agents/agent-01/files/${task.id}/..%2Fsecret`)).status).toBe(400);
  });

  it("downloads a screenshot byte for byte", async () => {
    const { r } = await setup([
      act("browser.navigate", { url: DOCS }),
      act("browser.screenshot", { name: "page.png" }),
      done("captured"),
    ]);
    const task = await submit(r);
    const approval = await readEvents(r.apiPort, { taskId: task.id, until: (e) => e.type === "approval.requested" });
    await r.api("/api/agents/agent-01/approval", {
      body: { approvalId: approval.at(-1)!.payload.approvalId, decision: "approve" },
    });
    await taskEnd(r, task.id);
    const file = await r.raw(`/api/agents/agent-01/files/${task.id}/page.png`);
    expect(file.status).toBe(200);
    expect(file.type).toBe("image/png");
    expect(file.bytes.equals(PNG_BYTES)).toBe(true);
    // The bytes never reach the event log or the database.
    const stored = JSON.stringify(r.backend.store.db.prepare("SELECT outcome FROM jobs").all());
    expect(stored).not.toContain(PNG_BYTES.subarray(8, 40).toString("base64"));
  });

  it("downloads a long text file whole, with secrets redacted", async () => {
    const long = `${"line of the report\n".repeat(2_000)}token=sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA\n`;
    const { r } = await setup([act("fs.write_artifact", { path: "big.md", content: long }), done("saved")]);
    const task = await submit(r);
    await taskEnd(r, task.id);
    const file = await r.raw(`/api/agents/agent-01/files/${task.id}/big.md`);
    expect(file.status).toBe(200);
    const text = file.bytes.toString("utf8");
    expect(text.length).toBeGreaterThan(30_000);
    expect(text).not.toContain("sk-ant-api03");
    expect(text.endsWith("token=[redacted]\n")).toBe(true);
  });

  it("never lets the model ask for a download", async () => {
    const { r, model } = await setup([act("fs.fetch", { path: "x.md" }), done("ok")]);
    const task = await submit(r);
    await taskEnd(r, task.id);
    expect(model.calls[1]?.prompt).toMatch(/refused: unknown operation fs\.fetch/);
    expect(r.backend.store.steps(task.id)).toHaveLength(0);
  });
});

describe("agents", () => {
  it("shows the agent as ready once its worker says hello", async () => {
    const { r } = await setup([]);
    const agents = await waitFor(async () => {
      const res = await r.api<{ agents: { status: string }[] }>("/api/agents");
      return res.body.agents[0]?.status === "ready" ? res.body.agents : null;
    }, 5_000, "the agent to be ready");
    expect(agents[0]).toMatchObject({ id: "agent-01", status: "ready" });
    const statusEvents: AgentEvent[] = r.backend.events.after(0).filter((e) => e.type === "agent.status_changed");
    expect(statusEvents[0]?.payload).toEqual({ status: "ready" });
  });

  it("reports the worker's disk and browser, and what is wrong with them", async () => {
    const { r, browser } = await setup([]);
    const ready = await waitFor(async () => {
      const res = await r.api("/api/agents");
      return res.body.agents[0]?.health ? res.body.agents[0] : null;
    }, 5_000, "a health report");
    expect(ready.health).toMatchObject({ browserReady: true });
    expect(ready.health.diskTotalBytes).toBeGreaterThan(0);
    expect(ready.problems).toEqual(ready.health.diskFreeBytes < 1024 ** 3 ? ["low_disk"] : []);

    browser.installed = false;
    r.backend.store.setAgentHealth("agent-01", { diskFreeBytes: 10, diskTotalBytes: 100, browserReady: false });
    expect((await r.api("/api/agents")).body.agents[0].problems).toEqual(["low_disk", "no_browser"]);
  });

  it("tells a stopped VM from a worker that does not answer", async () => {
    let vmRunning: boolean | null = false;
    const dataDir = await tempDir("orch-data-");
    dirs.push(dataDir);
    const r = await startBackend(dataDir, new ScriptedModel([]), undefined, {}, { vmProbe: async () => vmRunning });
    running.push(r);
    expect((await r.api("/api/agents")).body.agents[0]).toMatchObject({ status: "offline", problems: ["vm_stopped"] });
    vmRunning = true;
    await new Promise((resolve) => setTimeout(resolve, 10_050)); // past the 10 s cache
    expect((await r.api("/api/agents")).body.agents[0].problems).toEqual(["worker_down"]);
  }, 20_000);

  it("lets the user rename and recolour an agent, and tells every window", async () => {
    const { r } = await setup([]);
    const patch = (body: unknown, id = "agent-01") => r.api(`/api/agents/${id}`, { method: "PATCH", body });
    const renamed = await patch({ name: "  Scout ", color: "#22c55e" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.agent).toMatchObject({ id: "agent-01", name: "Scout", color: "#22C55E" });
    expect((await r.api("/api/agents")).body.agents[0]).toMatchObject({ name: "Scout", color: "#22C55E" });
    expect(r.backend.events.after(0).filter((e) => e.type === "agent.updated")).toHaveLength(1);

    // Null puts the default back; a missing field is left alone.
    expect((await patch({ name: null })).body.agent).toMatchObject({ name: "Tofu", color: "#22C55E" });
    for (const bad of [{ name: "" }, { name: "x".repeat(25) }, { name: "ab" }, { color: "green" }, { color: "#22C55E", extra: 1 }]) {
      expect((await patch(bad)).status).toBe(400);
    }
    expect((await patch({ name: "X" }, "agent-99")).status).toBe(404);
  });

  it("lets the user pick the model an agent thinks with", async () => {
    const other = new ScriptedModel([done("Hello from the other model.")]);
    const { r, model } = await setup([], undefined, {}, { other });
    const patch = (body: unknown) => r.api<any>("/api/agents/agent-01", { method: "PATCH", body });
    expect((await patch({ modelProfileId: "missing" })).status).toBe(400);
    expect((await patch({ modelProfileId: "other" })).body.agent).toMatchObject({ modelProfileId: "other" });
    expect((await r.api<any>("/api/models")).body.default).toBe("other");

    const task = await submit(r, "Say hello");
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)).toMatchObject({ type: "task.completed" });
    expect(events.find((e) => e.type === "task.started")?.payload).toMatchObject({ modelProfileId: "other" });
    expect(other.calls).toHaveLength(1);
    expect(model.calls).toHaveLength(0);
  });

  it("hands the worker the retention period", async () => {
    const { r } = await setup([], undefined, { retentionDays: 7 });
    const res = await fetch(`http://127.0.0.1:${r.workerPort}/worker/v1/hello`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${WORKER_TOKEN}` },
      body: JSON.stringify({ agentId: "agent-01", version: "test", capabilities: [], journal: [] }),
    });
    expect(await res.json()).toMatchObject({ ok: true, retentionDays: 7 });
  });
});

describe("models", () => {
  it("runs a task on the model it names, through the same worker and events", async () => {
    const dataDir = await tempDir("orch-data-");
    const workspace = await tempDir("orch-ws-");
    dirs.push(dataDir, workspace);
    const main = new ScriptedModel([]);
    const other = new ScriptedModel([act("fs.write_artifact", { path: "a.md", content: "from the other model" }), done("written")]);
    const r = await startBackend(dataDir, main, undefined, { other });
    running.push(r);
    const { worker } = startWorker(workspace, r.workerPort, new FakeBrowser());
    workers.push(worker);

    const models = await r.api("/api/models");
    expect(models.body.profiles.map((p: { id: string }) => p.id)).toEqual(["scripted", "other"]);
    expect((await r.api("/api/tasks", { body: { prompt: "x", idempotencyKey: key(), modelProfileId: "nope" } })).status).toBe(400);

    const task = await submit(r, "write a.md", { modelProfileId: "other" });
    expect(task.modelProfileId).toBe("other");
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(events.at(-1)?.payload.modelProfileId).toBe("other");
    expect(events.find((e) => e.type === "task.started")?.payload.modelProfileId).toBe("other");
    expect(main.calls).toHaveLength(0);
    expect(other.calls).toHaveLength(2);
    expect(await readFile(join(workspace, "tasks", task.id, "a.md"), "utf8")).toBe("from the other model");
  });
});

/**
 * A model for several agents at once: each task writes `<agent>.md`, then is
 * done. First steps wait at a barrier until `meet` of them have arrived, which
 * only happens if that many tasks really run at the same time.
 */
class TeamModel implements ModelAdapter {
  readonly agents: string[] = [];
  private waiting: (() => void)[] = [];
  private readonly meet: number;
  constructor(meet: number) {
    this.meet = meet;
  }

  async generate(input: ModelInput): Promise<ModelOutput> {
    const agent = /^You are ([a-z0-9-]+),/.exec(input.system)?.[1] ?? "?";
    let answer: Record<string, unknown>;
    if (input.prompt.includes("No steps yet.")) {
      this.agents.push(agent);
      if (this.agents.length < this.meet) await new Promise<void>((resolve) => this.waiting.push(resolve));
      else for (const go of this.waiting.splice(0)) go();
      answer = act("fs.write_artifact", { path: `${agent}.md`, content: agent });
    } else {
      answer = done(`${agent} finished`);
    }
    return { text: JSON.stringify(answer), json: answer };
  }
}

describe("several agents", () => {
  async function team(model: ModelAdapter, options: { agents: string[]; maxParallel: number; online?: string[] }) {
    const dataDir = await tempDir("orch-data-");
    dirs.push(dataDir);
    const r = await startBackend(dataDir, model, undefined, {}, options);
    running.push(r);
    for (const id of options.agents.slice(1)) {
      const created = await r.api("/api/agents", { body: { name: id, computerId: id } });
      expect(created).toMatchObject({ status: 201, body: { agent: { id, computerId: id } } });
    }
    const spaces: Record<string, string> = {};
    for (const id of options.online ?? options.agents) {
      spaces[id] = await tempDir(`orch-ws-${id}-`);
      dirs.push(spaces[id]);
      const { worker } = startWorker(spaces[id], r.workerPort, new FakeBrowser(), id);
      workers.push(worker);
    }
    await waitFor(async () => {
      const ready = r.backend.store.computers().filter((c) => c.status !== "offline").map((c) => c.id);
      return ready.length === Object.keys(spaces).length ? ready : null;
    }, 5_000, "the workers to say hello");
    return { r, spaces };
  }

  it("runs two agents' tasks at the same time, each in its own computer", async () => {
    const model = new TeamModel(2);
    const { r, spaces } = await team(model, { agents: ["agent-01", "agent-02"], maxParallel: 2 });
    const a = await submit(r, "write your file", { agentId: "agent-01" });
    const b = await submit(r, "write your file", { agentId: "agent-02" });
    const [ea, eb] = await Promise.all([taskEnd(r, a.id), taskEnd(r, b.id)]);
    expect(ea.at(-1)).toMatchObject({ type: "task.completed", agentId: "agent-01", payload: { summary: "agent-01 finished" } });
    expect(eb.at(-1)).toMatchObject({ type: "task.completed", agentId: "agent-02", payload: { summary: "agent-02 finished" } });
    expect(model.agents.sort()).toEqual(["agent-01", "agent-02"]);
    // Each wrote in its own workspace only.
    expect(await readFile(join(spaces["agent-01"]!, "tasks", a.id, "agent-01.md"), "utf8")).toBe("agent-01");
    expect(await readFile(join(spaces["agent-02"]!, "tasks", b.id, "agent-02.md"), "utf8")).toBe("agent-02");
    await expect(readFile(join(spaces["agent-01"]!, "tasks", b.id, "agent-02.md"), "utf8")).rejects.toThrow();
  });

  it("keeps to the parallel cap: the second agent waits for the first to finish", async () => {
    const model = new TeamModel(1);
    const { r } = await team(model, { agents: ["agent-01", "agent-02"], maxParallel: 1 });
    const a = await submit(r, "write your file", { agentId: "agent-01" });
    const b = await submit(r, "write your file", { agentId: "agent-02" });
    await Promise.all([taskEnd(r, a.id), taskEnd(r, b.id)]);
    const all = r.backend.events.after(0);
    const seq = (type: string, taskId: string) => all.find((e) => e.type === type && e.taskId === taskId)!.seq;
    expect(seq("task.started", b.id)).toBeGreaterThan(seq("task.completed", a.id));
  });

  it("sends a task that names no agent to a free one, online first", async () => {
    const model = new TeamModel(2);
    const { r } = await team(model, { agents: ["agent-01", "agent-02"], maxParallel: 2 });
    const a = await submit(r, "write your file");
    const b = await submit(r, "write your file");
    expect([a.agentId, b.agentId].sort()).toEqual(["agent-01", "agent-02"]);
    await Promise.all([taskEnd(r, a.id), taskEnd(r, b.id)]);
  });

  it("runs an agent on another computer when its own is offline, with the same folders", async () => {
    const { r, spaces } = await team(new TeamModel(1), { agents: ["agent-01", "agent-02"], maxParallel: 2, online: ["agent-02"] });
    const a = await submit(r, "write your file", { agentId: "agent-01" });
    expect((await taskEnd(r, a.id)).at(-1)).toMatchObject({ type: "task.completed", agentId: "agent-01" });
    expect(r.backend.store.task(a.id)?.computerId).toBe("agent-02");
    expect(await readFile(join(spaces["agent-02"]!, "tasks", a.id, "agent-01.md"), "utf8")).toBe("agent-01");
  });

  it("runs three agents at once on two computers", async () => {
    // Each first model call waits for the other two: only a pool that runs all three at once finishes.
    const model = new TeamModel(3);
    const dataDir = await tempDir("orch-data-");
    dirs.push(dataDir);
    const r = await startBackend(dataDir, model, undefined, {}, { agents: ["agent-01", "agent-02"], maxParallel: 3 });
    running.push(r);
    for (const id of ["dev-a", "dev-b"]) {
      await r.api("/api/agents", { body: { name: id, computerId: "agent-01" } });
    }
    // One disk for both computers, as /computer is in the VMs.
    const shared = await tempDir("orch-shared-");
    dirs.push(shared);
    for (const id of ["agent-01", "agent-02"]) {
      const workspace = await tempDir(`orch-ws-${id}-`);
      dirs.push(workspace);
      workers.push(startWorker(workspace, r.workerPort, new FakeBrowser(), id, undefined, { computer: shared }).worker);
    }
    const agents = (await r.api<{ agents: { id: string }[] }>("/api/agents")).body.agents.map((a) => a.id);
    expect(agents).toHaveLength(3);
    const tasks = await Promise.all(agents.map((agentId) => submit(r, "write your file", { agentId })));
    const ends = await Promise.all(tasks.map((t) => taskEnd(r, t.id)));
    expect(ends.map((e) => e.at(-1)?.type)).toEqual(["task.completed", "task.completed", "task.completed"]);
    const computers = tasks.map((t) => r.backend.store.task(t.id)!.computerId);
    expect(new Set(computers)).toEqual(new Set(["agent-01", "agent-02"]));
    for (const [i, t] of tasks.entries()) {
      expect(await readFile(join(shared, "tasks", t.id, `${agents[i]}.md`), "utf8")).toBe(agents[i]);
    }
  });

  it("runs two tasks' commands at the same time on one computer", async () => {
    const model: ModelAdapter = {
      async generate(input: ModelInput): Promise<ModelOutput> {
        const answer = input.prompt.includes("No steps yet.") ? act("terminal.shell", { command: "wait for the other" }) : done("ran");
        return { text: JSON.stringify(answer), json: answer };
      },
    };
    const dataDir = await tempDir("orch-data-");
    dirs.push(dataDir);
    const r = await startBackend(dataDir, model, undefined, {}, { agents: ["agent-01"], maxParallel: 2 });
    running.push(r);
    await r.api("/api/agents", { body: { name: "dev-a", computerId: "agent-01" } });
    // Each command waits for the other: a worker that runs one job at a time never finishes.
    let inFlight = 0;
    const waiting: (() => void)[] = [];
    const shell: ShellRunner = {
      run: async () => {
        inFlight++;
        if (inFlight < 2) await new Promise<void>((resolve) => waiting.push(resolve));
        else for (const go of waiting.splice(0)) go();
        return { code: 0, signal: null, timedOut: false };
      },
    };
    const workspace = await tempDir("orch-ws-");
    dirs.push(workspace);
    workers.push(startWorker(workspace, r.workerPort, new FakeBrowser(), "agent-01", undefined, { shell }).worker);
    const tasks = await Promise.all(["agent-01", "dev-a"].map((agentId) => submit(r, "run it", { agentId })));
    const ends = await Promise.all(tasks.map((t) => taskEnd(r, t.id)));
    expect(ends.map((e) => e.at(-1)?.type)).toEqual(["task.completed", "task.completed"]);
    expect(tasks.map((t) => r.backend.store.task(t.id)?.computerId)).toEqual(["agent-01", "agent-01"]);
  });

  it("knows each worker by its token: one agent can never act as another", async () => {
    const { r } = await team(new TeamModel(1), { agents: ["agent-01", "agent-02"], maxParallel: 2, online: [] });
    const post = (path: string, token: string, body: unknown) =>
      fetch(`http://127.0.0.1:${r.workerPort}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const hello = (agentId: string) => ({ agentId, version: "test", capabilities: [], journal: [] });
    const two = workerTokenFor("agent-02");

    expect((await post("/worker/v1/hello", two, hello("agent-01"))).status).toBe(403);
    expect((await post("/worker/v1/jobs/claim", two, { agentId: "agent-01" })).status).toBe(403);
    expect((await post("/worker/v1/heartbeat", two, { agentId: "agent-01", running: [] })).status).toBe(403);
    expect((await post("/worker/v1/hello", "not-a-token", hello("agent-02"))).status).toBe(401);
    expect((await post("/worker/v1/hello", two, hello("agent-02"))).status).toBe(200);

    // A job of agent-01's, which agent-02 tries to report on.
    const task = await submit(r, "x", { agentId: "agent-01" });
    const job = r.backend.store.createJob({ taskId: task.id, agentId: "agent-01", op: "fs.list", args: {}, deadlineMs: 1_000 });
    // The task's own first job may be ahead in the queue: claim until ours is held.
    for (let i = 0; i < 5 && r.backend.store.job(job.id)?.status !== "claimed"; i++) r.backend.store.claimJob("agent-01", 10_000);
    const done = await post(`/worker/v1/jobs/${job.id}/complete?agentId=agent-01`, two, { status: "succeeded", result: "[]" });
    expect(done.status).toBe(404);
    expect(r.backend.store.job(job.id)?.status).toBe("claimed");
    expect((await post(`/worker/v1/jobs/${job.id}/events?agentId=agent-01`, two, { events: [{ type: "tool.output", payload: { text: "x" } }] })).status).toBe(409);
    // The real owner can.
    expect((await post(`/worker/v1/jobs/${job.id}/complete`, WORKER_TOKEN, { status: "succeeded", result: "[]" })).status).toBe(200);
  });

  it("gives the model the conversation a task comes from, as background", async () => {
    const model = new ScriptedModel([done("shorter")]);
    const dataDir = await tempDir("orch-data-");
    dirs.push(dataDir);
    const r = await startBackend(dataDir, model, undefined, {}, {});
    running.push(r);
    const context = "User: summarise the httpx docs\nAgent: Saved report.md with the install steps.";
    const task = await submit(r, "now make it shorter", { context });
    expect(task.prompt).toBe("now make it shorter");
    await taskEnd(r, task.id);
    const prompt = model.calls[0]!.prompt;
    expect(prompt).toContain(`<conversation>\n${context}\n</conversation>`);
    expect(prompt.indexOf("</conversation>")).toBeLessThan(prompt.indexOf("Task: now make it shorter"));
    expect((await r.api("/api/tasks", { body: { prompt: "x", idempotencyKey: key(), context: "y".repeat(8_001) } })).status).toBe(400);
  });

  it("tells the model which agent it is", async () => {
    const model = new ScriptedModel([done("hi")]);
    const dataDir = await tempDir("orch-data-");
    dirs.push(dataDir);
    const r = await startBackend(dataDir, model, undefined, {}, { agents: ["agent-07"] });
    running.push(r);
    const task = await submit(r, "who are you");
    expect(task.agentId).toBe("agent-07");
    await taskEnd(r, task.id);
    expect(model.calls[0]?.system).toMatch(/^You are agent-07,/);
  });
});
