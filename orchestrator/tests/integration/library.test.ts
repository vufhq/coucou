// Skills and what the agents know about the user, through the whole backend:
// the user's API, an agent reading and saving a skill, and an agent's guesses
// about the user waiting for the user's word before any agent reads them.

import { afterEach, describe, expect, it } from "vitest";
import type { Agent, ProfileFact, Skill, Task } from "@vufh-orchestrator/protocol";
import type { ModelAdapter, ModelInput } from "../../server/src/model/adapter.ts";
import { ScriptedModel } from "../../server/src/model/scripted.ts";
import { cleanup, key, readEvents, startBackend, tempDir, waitFor, type Running } from "./harness.ts";

const action = (op: string, args: Record<string, unknown>, note = op) => ({ kind: "action", note, op, args });
const done = (summary: string, extra: Record<string, unknown> = {}) => ({ kind: "done", summary, ...extra });

let running: Running[] = [];
let dirs: string[] = [];

afterEach(async () => {
  for (const item of running) await item.backend.close().catch(() => {});
  await cleanup(...dirs);
  running = [];
  dirs = [];
});

async function setup(model: ModelAdapter) {
  const dataDir = await tempDir("orch-library-");
  dirs.push(dataDir);
  const r = await startBackend(dataDir, model);
  running.push(r);
  return r;
}

async function submit(r: Running, prompt: string, agentId = "agent-01"): Promise<Task> {
  const response = await r.api<{ task: Task }>("/api/tasks", { body: { prompt, agentId, idempotencyKey: key() } });
  expect(response.status).toBe(201);
  return response.body.task;
}

const finished = (r: Running, id: string) =>
  waitFor(() => {
    const task = r.backend.store.task(id);
    return task && ["succeeded", "failed", "cancelled"].includes(task.status) ? task : null;
  }, 10_000, `task ${id} to finish`);

const WEEKLY = { name: "Weekly report", description: "When asked for the weekly report", instructions: "1. List what each agent finished.\n2. Write it as bullets." };

describe("the user's library in HQ", () => {
  it("creates, lists, changes and deletes skills, and says so", async () => {
    const r = await setup(new ScriptedModel([]));
    const created = await r.api<{ skill: Skill }>("/api/skills", { body: WEEKLY });
    expect(created.status).toBe(201);
    expect(created.body.skill).toMatchObject({ ...WEEKLY, agentIds: [], source: "user", createdBy: null });
    expect((await r.api("/api/skills", { body: { ...WEEKLY, name: "weekly report" } })).status).toBe(409);
    expect((await r.api("/api/skills", { body: { ...WEEKLY, name: "Other", agentIds: ["nobody"] } })).status).toBe(400);
    const id = created.body.skill.id;
    const changed = await r.api<{ skill: Skill }>(`/api/skills/${id}`, { method: "PATCH", body: { agentIds: ["agent-01"] } });
    expect(changed.body.skill.agentIds).toEqual(["agent-01"]);
    expect((await r.api<{ skills: Skill[] }>("/api/skills")).body.skills.map((s) => s.name)).toEqual(["Weekly report"]);
    expect((await r.api(`/api/skills/${id}`, { method: "DELETE" })).status).toBe(200);
    expect((await r.api(`/api/skills/${id}`, { method: "DELETE" })).status).toBe(404);
    const events = await readEvents(r.apiPort, { until: (e) => e.type === "skills.updated" && e.seq > 2, timeoutMs: 3_000 });
    expect(events.filter((e) => e.type === "skills.updated")).toHaveLength(3);
  });

  it("keeps the user's facts, and keeps or dismisses an agent's", async () => {
    const r = await setup(new ScriptedModel([]));
    const mine = await r.api<{ fact: ProfileFact }>("/api/profile", { body: { text: "  I live in Lyon " } });
    expect(mine.status).toBe(201);
    expect(mine.body.fact).toMatchObject({ text: "I live in Lyon", status: "kept", source: "user" });
    const guess = r.backend.store.addFact({ text: "Prefers short answers", source: "agent", agentId: "agent-01" });
    expect((await r.api(`/api/profile/${guess.id}/keep`, { method: "POST" })).status).toBe(200);
    expect((await r.api<{ facts: ProfileFact[] }>("/api/profile")).body.facts.map((f) => `${f.status}:${f.text}`)).toEqual([
      "kept:Prefers short answers",
      "kept:I live in Lyon",
    ]);
    expect((await r.api(`/api/profile/${mine.body.fact.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await r.api("/api/profile/nope/keep", { method: "POST" })).status).toBe(404);
  });
});

describe("agents and the library", () => {
  it("lists an agent's skills, and shows the one it reads as the user's own to follow", async () => {
    const seen: ModelInput[] = [];
    const r = await setup(
      new ScriptedModel([
        (input) => {
          seen.push(input);
          return action("skill.use", { name: "weekly REPORT" });
        },
        (input) => {
          seen.push(input);
          return done("Here is the weekly report.");
        },
      ]),
    );
    r.backend.store.createSkill({ ...WEEKLY, source: "user" });
    r.backend.store.createSkill({ name: "Secret", description: "Not yours", instructions: "x", agentIds: ["someone-else"], source: "user" });
    r.backend.store.addFact({ text: "Works from Lyon", source: "user" });
    r.backend.store.addFact({ text: "A guess nobody kept", source: "agent", agentId: "agent-01" });
    const task = await submit(r, "Weekly report please");
    expect((await finished(r, task.id)).status).toBe("succeeded");

    expect(seen[0]!.system).toContain("skill.use {\"name\": \"…\"}");
    expect(seen[0]!.prompt).toContain("<skills>\n- Weekly report: When asked for the weekly report\n</skills>");
    expect(seen[0]!.prompt).not.toContain("Secret");
    expect(seen[0]!.prompt).toContain("<about_user>\n- Works from Lyon\n</about_user>");
    expect(seen[0]!.prompt).not.toContain("A guess nobody kept");
    // The skill comes back whole, as the user's, outside the fence that marks pages and programs.
    expect(seen[1]!.prompt).toContain(
      'The skill "weekly REPORT", written or approved by the user: follow it for this task.\n<skill>\n1. List what each agent finished.\n2. Write it as bullets.\n</skill>',
    );
  });

  it("refuses a skill the agent may not use, and names the ones it may", async () => {
    const r = await setup(
      new ScriptedModel([
        action("skill.use", { name: "Secret" }),
        (input) => {
          expect(input.prompt).toContain('no skill named "Secret" is yours to use; yours: "Weekly report"');
          return done("No such skill.");
        },
      ]),
    );
    r.backend.store.createSkill({ ...WEEKLY, source: "user" });
    r.backend.store.createSkill({ name: "Secret", description: "Not yours", instructions: "x", agentIds: ["someone-else"], source: "user" });
    const task = await submit(r, "Use the secret skill");
    expect((await finished(r, task.id)).status).toBe("succeeded");
  });

  it("saves a skill an agent wrote only once the user approves it, and replaces one of the same name", async () => {
    const save = action("skill.save", { name: "Weekly report", description: "Every Monday", instructions: "1. Ask each agent.\n2. Summarise." });
    const r = await setup(new ScriptedModel([save, done("Saved."), save, done("Not saved.")]));
    // A coworker may save one too; this one learnt it from the user.
    const coworker = await r.api<{ agent: Agent }>("/api/agents", { body: { name: "Ada", role: "Writer" } });
    const first = await submit(r, "Remember how I like the weekly report", coworker.body.agent.id);
    const asked = await readEvents(r.apiPort, { taskId: first.id, until: (e) => e.type === "approval.requested" });
    expect(asked.at(-1)!.payload).toMatchObject({
      op: "skill.save",
      target: 'Save skill "Weekly report": Every Monday\n\n1. Ask each agent.\n2. Summarise.',
      reason: "saving a skill changes how agents work: it always needs the user's approval",
    });
    expect(r.backend.store.skills()).toEqual([]);
    await r.api(`/api/agents/${coworker.body.agent.id}/approval`, { body: { approvalId: asked.at(-1)!.payload.approvalId, decision: "approve" } });
    expect((await finished(r, first.id)).status).toBe("succeeded");
    expect(r.backend.store.skills()).toMatchObject([
      { name: "Weekly report", description: "Every Monday", source: "agent", createdBy: coworker.body.agent.id, agentIds: [] },
    ]);
    expect(r.backend.store.steps(first.id)[0]!.outcome?.result).toBe('Saved the skill "Weekly report", for every agent.');

    r.backend.store.updateSkill(r.backend.store.skills()[0]!.id, { instructions: "The user's own words." });
    const second = await submit(r, "Save it again", coworker.body.agent.id);
    const again = await readEvents(r.apiPort, { taskId: second.id, until: (e) => e.type === "approval.requested" });
    await r.api(`/api/agents/${coworker.body.agent.id}/approval`, { body: { approvalId: again.at(-1)!.payload.approvalId, decision: "reject" } });
    expect((await finished(r, second.id)).status).toBe("succeeded");
    expect(r.backend.store.skills()[0]!.instructions).toBe("The user's own words.");
  });

  it("holds an agent's guesses about the user until the user keeps one", async () => {
    const prompts: string[] = [];
    const r = await setup(
      new ScriptedModel([
        done("Booked.", { aboutUser: ["Prefers window seats", "Flies from Lyon"] }),
        (input) => {
          prompts.push(input.prompt);
          return done("Done.");
        },
      ]),
    );
    const first = await submit(r, "Book my train, window seat as always");
    expect((await finished(r, first.id)).status).toBe("succeeded");
    const facts = r.backend.store.facts();
    expect(facts.map((f) => `${f.status}:${f.text}`).sort()).toEqual(["proposed:Flies from Lyon", "proposed:Prefers window seats"]);
    expect(facts[0]).toMatchObject({ source: "agent", agentId: "agent-01", taskId: first.id });
    const seat = facts.find((f) => f.text === "Prefers window seats")!;
    await r.api(`/api/profile/${seat.id}/keep`, { method: "POST" });
    const second = await submit(r, "Book another one");
    expect((await finished(r, second.id)).status).toBe("succeeded");
    expect(prompts[0]).toContain("<about_user>\n- Prefers window seats\n</about_user>");
    expect(prompts[0]).not.toContain("Flies from Lyon");
  });
});
