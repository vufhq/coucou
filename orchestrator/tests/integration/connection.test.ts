// A computer out of reach is not a computer that died. The network drops, the
// PC sleeps, the backend restarts: what the computer was running waits for
// it, and is settled by what its worker says once it is heard from again.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Task } from "@vufh-orchestrator/protocol";
import type { ModelAdapter, ModelInput, ModelOutput } from "../../server/src/model/adapter.ts";
import { ScriptedModel } from "../../server/src/model/scripted.ts";
import { BackendClient } from "../../worker/src/client.ts";
import type { ShellRunner } from "../../worker/src/ops/shell.ts";
import type { Worker } from "../../worker/src/worker.ts";
import {
  FakeBrowser,
  WORKER_TOKEN,
  cleanup,
  cuttable,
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

const act = (op: string, args: Record<string, unknown>, note = op) => ({ kind: "action", note, op, args });
const done = (summary: string) => ({ kind: "done", summary });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function folders() {
  const dataDir = await tempDir("orch-data-");
  const workspace = await tempDir("orch-ws-");
  dirs.push(dataDir, workspace);
  return { dataDir, workspace };
}

/** A command that runs until the test lets it end, and counts how often it was run. */
function gatedShell() {
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const shell: ShellRunner = {
    run: async () => {
      runs++;
      await gate;
      return { code: 0, signal: null, timedOut: false };
    },
  };
  return { shell, release, runs: () => runs };
}

async function submit(r: Running, extra: Record<string, unknown> = {}) {
  const res = await r.api<{ task: Task }>("/api/tasks", { body: { prompt: "build it", idempotencyKey: key(), ...extra } });
  expect(res.status).toBe(201);
  return res.body.task;
}

const taskEnd = (r: Running, taskId: string, timeoutMs = 10_000) => readEvents(r.apiPort, { taskId, until: ended, timeoutMs });
const taskNow = (r: Running, taskId: string) => r.backend.store.task(taskId);

/** What a worker says, for the tests that play one by hand. */
const say = (r: Running, path: string, body: unknown) =>
  fetch(`http://127.0.0.1:${r.workerPort}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WORKER_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const claim = async (r: Running) =>
  ((await (await say(r, "/worker/v1/jobs/claim", { agentId: "agent-01" })).json()) as { job: { id: string } | null }).job;

describe("a computer that goes out of reach", () => {
  it("holds a command through a lost connection instead of failing the task", async () => {
    const { dataDir, workspace } = await folders();
    const r = await startBackend(dataDir, new ScriptedModel([act("terminal.shell", { command: "make" }), done("built")]));
    running.push(r);
    const { shell, release, runs } = gatedShell();
    const link = cuttable(new BackendClient(`http://127.0.0.1:${r.workerPort}`, WORKER_TOKEN, "agent-01"));
    workers.push(startWorker(workspace, r.workerPort, new FakeBrowser(), "agent-01", undefined, { shell, client: link.client }).worker);
    const task = await submit(r);
    await waitFor(() => runs() === 1, 5_000, "the command to start");

    // Longer than a lease, and long enough for the computer to show as offline.
    link.cut();
    await waitFor(() => taskNow(r, task.id)?.waitingReason === "computer_offline", 8_000, "the task to wait for its computer");
    expect(taskNow(r, task.id)?.status).toBe("running");

    // The connection is back: the command was running all along, and says so.
    link.restore();
    await waitFor(() => r.backend.store.computer("agent-01")?.status === "busy", 5_000, "the computer to be back");
    await waitFor(() => taskNow(r, task.id)?.waitingReason === null, 5_000, "the task to stop waiting");
    await pause(2_000); // More than a lease after it came back: still held.
    expect(taskNow(r, task.id)?.status).toBe("running");

    release();
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(runs()).toBe(1);
  }, 30_000);

  it("holds every command the computer was running, not only the first one heard from", async () => {
    const { dataDir, workspace } = await folders();
    const model: ModelAdapter = {
      async generate(input: ModelInput): Promise<ModelOutput> {
        const answer = input.prompt.includes("No steps yet.") ? act("terminal.shell", { command: "make" }) : done("built");
        return { text: JSON.stringify(answer), json: answer };
      },
    };
    const r = await startBackend(dataDir, model, undefined, {}, { agents: ["agent-01"], maxParallel: 2 });
    running.push(r);
    await r.api("/api/agents", { body: { name: "dev-a", computerId: "agent-01" } });
    const { shell, release, runs } = gatedShell();
    const link = cuttable(new BackendClient(`http://127.0.0.1:${r.workerPort}`, WORKER_TOKEN, "agent-01"));
    workers.push(startWorker(workspace, r.workerPort, new FakeBrowser(), "agent-01", undefined, { shell, client: link.client }).worker);
    // One after the other, so their heartbeats do not arrive together: once
    // the connection is back, the first one heard from speaks for itself only.
    const first = await submit(r, { agentId: "agent-01" });
    await waitFor(() => runs() === 1, 5_000, "the first command to start");
    await pause(150);
    const tasks = [first, await submit(r, { agentId: "dev-a" })];
    await waitFor(() => runs() === 2, 5_000, "both commands to start");

    link.cut();
    await waitFor(() => r.backend.store.computer("agent-01")?.status === "offline", 8_000, "the computer to show as offline");
    link.restore();
    await pause(2_500); // Each command has renewed its own lease by now.
    expect(tasks.map((t) => taskNow(r, t.id)?.status)).toEqual(["running", "running"]);

    release();
    const ends = await Promise.all(tasks.map((t) => taskEnd(r, t.id)));
    expect(ends.map((e) => e.at(-1)?.type)).toEqual(["task.completed", "task.completed"]);
    expect(runs()).toBe(2);
  }, 30_000);

  it("survives a backend restart in the middle of a command", async () => {
    const ports = { api: await freePort(), worker: await freePort() };
    const { dataDir, workspace } = await folders();
    const r = await startBackend(dataDir, new ScriptedModel([act("terminal.shell", { command: "make" })]), ports);
    running.push(r);
    const { shell, release, runs } = gatedShell();
    workers.push(startWorker(workspace, r.workerPort, new FakeBrowser(), "agent-01", undefined, { shell }).worker);
    const task = await submit(r);
    await waitFor(() => runs() === 1, 5_000, "the command to start");

    await r.backend.close();
    running = running.filter((x) => x !== r);
    await pause(2_500); // Down for longer than a lease.

    const r2 = await startBackend(dataDir, new ScriptedModel([done("built")]), ports);
    running.push(r2);
    await pause(1_000); // Up again, and the command is still running.
    expect(taskNow(r2, task.id)?.status).toBe("running");

    release();
    const events = await taskEnd(r2, task.id, 15_000);
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(runs()).toBe(1);
  }, 30_000);

  it("runs a write once when the worker that took it comes back without having started it", async () => {
    const { dataDir, workspace } = await folders();
    const r = await startBackend(dataDir, new ScriptedModel([act("fs.write_artifact", { path: "a.md", content: "x" }), done("saved")]));
    running.push(r);
    const task = await submit(r);
    // A worker takes the job and is not heard from again: its lease runs out
    // and the computer shows as offline.
    await waitFor(() => claim(r), 5_000, "a job to claim");
    await pause(4_000);
    expect(taskNow(r, task.id)).toMatchObject({ status: "running", waitingReason: "computer_offline" });
    expect(existsSync(join(workspace, "tasks", task.id, "a.md"))).toBe(false);

    // The computer's worker starts: its journal has never heard of that job.
    workers.push(startWorker(workspace, r.workerPort, new FakeBrowser()).worker);
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(events.filter((e) => e.type === "tool.started")).toHaveLength(1);
    expect(existsSync(join(workspace, "tasks", task.id, "a.md"))).toBe(true);
  }, 30_000);

  it("still fails a write its worker stopped renewing while it kept calling", async () => {
    const { dataDir } = await folders();
    const r = await startBackend(dataDir, new ScriptedModel([act("fs.write_artifact", { path: "a.md", content: "x" })]));
    running.push(r);
    const task = await submit(r);
    await waitFor(() => claim(r), 5_000, "a job to claim");
    // Alive and reachable, and silent about the job it took.
    const alive = setInterval(() => void say(r, "/worker/v1/heartbeat", { agentId: "agent-01", running: [] }).catch(() => {}), 200);
    try {
      const events = await taskEnd(r, task.id);
      expect(events.at(-1)).toMatchObject({ type: "task.failed", payload: { reason: "worker_lost" } });
    } finally {
      clearInterval(alive);
    }
  });

  it("does not count the time the PC was asleep against a task's time", async () => {
    const { dataDir, workspace } = await folders();
    const r = await startBackend(dataDir, new ScriptedModel([act("terminal.shell", { command: "make" }), done("built")]));
    running.push(r);
    const { shell, release, runs } = gatedShell();
    workers.push(startWorker(workspace, r.workerPort, new FakeBrowser(), "agent-01", undefined, { shell }).worker);
    const task = await submit(r);
    await waitFor(() => runs() === 1, 5_000, "the command to start");

    // The next tick comes an hour late: nothing ran in between.
    const hour = 60 * 60_000;
    const before = r.backend.store.taskInactiveMs(task.id);
    r.backend.runner.sweep(Date.now() + hour);
    expect(r.backend.store.taskInactiveMs(task.id) - before).toBeGreaterThan(hour - 10_000);
    expect(taskNow(r, task.id)?.status).toBe("running");

    release();
    const events = await taskEnd(r, task.id);
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(runs()).toBe(1);
  }, 30_000);
});
