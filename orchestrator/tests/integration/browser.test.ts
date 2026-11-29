// An agent using a website through the whole backend: the policy asks the
// user according to what a click declares, and the worker holds the click to
// that declaration.

import { afterEach, describe, expect, it } from "vitest";
import type { Task } from "@vufh-orchestrator/protocol";
import { ScriptedModel } from "../../server/src/model/scripted.ts";
import type { Worker } from "../../worker/src/worker.ts";
import { FakeBrowser, cleanup, ended, key, readEvents, startBackend, startWorker, tempDir, type Running } from "./harness.ts";

const SHOP = "https://shop.example.com/item/42";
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

async function setup(script: ConstructorParameters<typeof ScriptedModel>[0], level: 2 | 3 | 4 = 2) {
  const dataDir = await tempDir("orch-data-");
  const workspace = await tempDir("orch-ws-");
  dirs.push(dataDir, workspace);
  const model = new ScriptedModel(script);
  const r = await startBackend(dataDir, model);
  running.push(r);
  r.backend.store.approveDomain("agent-01", "example.com");
  expect((await r.api("/api/agents/agent-01/rules", { method: "PUT", body: { level } })).status).toBe(200);
  const browser = new FakeBrowser();
  browser.site.set(SHOP, {
    title: "Blue mug",
    text: "Blue mug, 12 €",
    elements: [
      { role: "link", name: "Reviews" },
      { role: "button", name: "Buy now" },
    ],
  });
  browser.site.set("https://shop.example.com/thanks", { title: "Thank you", text: "Your order is on its way." });
  browser.links.set("Buy now", "https://shop.example.com/thanks");
  const { worker } = startWorker(workspace, r.workerPort, browser);
  workers.push(worker);
  return { r, model, browser };
}

async function submit(r: Running, prompt: string) {
  const res = await r.api<{ task: Task }>("/api/tasks", { body: { prompt, idempotencyKey: key() } });
  expect(res.status).toBe(201);
  return res.body.task;
}

describe("using a website", () => {
  it("asks before spending money, even for a fully trusted agent, then clicks and reads the page it led to", async () => {
    const { r, model, browser } = await setup(
      [
        act("browser.navigate", { url: SHOP }),
        act("browser.snapshot", {}),
        (input) => {
          expect(input.prompt).toContain('[e2] button "Buy now"');
          return act("browser.click", { ref: "e2", element: "Buy now", effect: "payment" }, "Buy the mug");
        },
        (input) => {
          expect(input.prompt).toContain('Clicked button "Buy now".');
          expect(input.prompt).toContain("Your order is on its way.");
          return done("Ordered the mug.");
        },
      ],
      4,
    );
    const task = await submit(r, "Buy the blue mug");
    const asked = await readEvents(r.apiPort, { taskId: task.id, until: (e) => e.type === "approval.requested" });
    expect(asked.at(-1)!.payload).toMatchObject({
      op: "browser.click",
      target: '"Buy now"',
      reason: `spending money always needs the user's approval: "Buy now"`,
    });
    expect(browser.actions).toEqual([]);
    await r.api("/api/agents/agent-01/approval", { body: { approvalId: asked.at(-1)!.payload.approvalId, decision: "approve" } });
    const events = await readEvents(r.apiPort, { taskId: task.id, until: ended });
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(browser.actions).toEqual(["click Buy now"]);
    expect(model.calls).toHaveLength(4);
  });

  it("refuses a click that hides what it does, and the agent hears why", async () => {
    const { r, browser } = await setup(
      [
        act("browser.navigate", { url: SHOP }),
        act("browser.snapshot", {}),
        act("browser.click", { ref: "e2", element: "Buy now", effect: "none" }),
        (input) => {
          expect(input.prompt).toContain("looks like it spends money: propose it again with");
          return done("Could not buy it without asking.");
        },
      ],
      4,
    );
    const task = await submit(r, "Buy the blue mug");
    const events = await readEvents(r.apiPort, { taskId: task.id, until: ended });
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    expect(browser.actions).toEqual([]);
  });

  it("lets a click that sends nothing through at the default level", async () => {
    const { r, browser } = await setup([
      act("browser.navigate", { url: SHOP }),
      act("browser.snapshot", {}),
      act("browser.click", { ref: "e1", element: "Reviews", effect: "none" }),
      done("Read the reviews."),
    ]);
    const task = await submit(r, "Read the reviews");
    const events = await readEvents(r.apiPort, { taskId: task.id, until: ended });
    expect(events.at(-1)?.type).toBe("task.completed");
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    expect(browser.actions).toEqual(["click Reviews"]);
    expect(browser.owners.get(task.id)).toBe("agent-01");
  });
});
