// Skills and what the agents know about the user, as the store keeps them.

import { describe, expect, it } from "vitest";
import { MAX_KEPT_FACTS, MAX_PROPOSED_FACTS, parseDecision, parseOperation } from "@vufh-orchestrator/protocol";
import { decide, describeTarget } from "../../server/src/policy.ts";
import { LibraryError, Store } from "../../server/src/store.ts";

const skill = (name: string, agentIds: string[] = []) => ({
  name,
  description: `when ${name}`,
  instructions: `1. Do ${name}.`,
  agentIds,
  source: "user" as const,
});

describe("the skill library", () => {
  it("keeps one skill per name, whatever its case, sorted by name", () => {
    const store = new Store(":memory:");
    store.createSkill(skill("Weekly report"));
    store.createSkill(skill("bug triage"));
    expect(() => store.createSkill(skill("weekly REPORT"))).toThrow(LibraryError);
    expect(store.skills().map((s) => s.name)).toEqual(["bug triage", "Weekly report"]);
    expect(store.skillByName("  WEEKLY report ")?.description).toBe("when Weekly report");
  });

  it("gives every agent a skill that names none, and only the named ones the others", () => {
    const store = new Store(":memory:");
    store.createSkill(skill("Everyone"));
    store.createSkill(skill("Only Ada", ["ada", "ada"]));
    expect(store.skillByName("Only Ada")?.agentIds).toEqual(["ada"]);
    expect(store.skillsFor("ada").map((s) => s.name)).toEqual(["Everyone", "Only Ada"]);
    expect(store.skillsFor("linus").map((s) => s.name)).toEqual(["Everyone"]);
  });

  it("updates and deletes a skill, and refuses a name another one has", () => {
    const store = new Store(":memory:");
    const a = store.createSkill(skill("A"));
    store.createSkill(skill("B"));
    expect(store.updateSkill(a.id, { instructions: "new", agentIds: ["ada"] })).toMatchObject({ name: "A", instructions: "new", agentIds: ["ada"] });
    expect(() => store.updateSkill(a.id, { name: "b" })).toThrow('a skill named "b" already exists');
    expect(store.updateSkill(a.id, { name: "a" })?.name).toBe("a");
    expect(store.updateSkill("nope", { name: "C" })).toBeNull();
    expect(store.deleteSkill(a.id)).toBe(true);
    expect(store.deleteSkill(a.id)).toBe(false);
  });

  it("holds at most 100 skills", () => {
    const store = new Store(":memory:");
    for (let i = 0; i < 100; i++) store.createSkill(skill(`Skill ${i}`));
    expect(() => store.createSkill(skill("One more"))).toThrow("the library holds at most 100 skills");
  });
});

describe("what the agents know about the user", () => {
  it("keeps the user's facts at once, and holds an agent's for the user", () => {
    const store = new Store(":memory:");
    store.addFact({ text: "Lives in Lyon", source: "user" });
    const guess = store.addFact({ text: "Prefers short reports", source: "agent", agentId: "ada", taskId: "t1" });
    expect(guess).toMatchObject({ status: "proposed", agentId: "ada", taskId: "t1" });
    expect(store.keptFacts().map((f) => f.text)).toEqual(["Lives in Lyon"]);
    expect(store.facts().map((f) => `${f.status}:${f.text}`)).toEqual(["proposed:Prefers short reports", "kept:Lives in Lyon"]);
    expect(store.keepFact(guess.id)?.status).toBe("kept");
    expect(store.keptFacts().map((f) => f.text)).toEqual(["Lives in Lyon", "Prefers short reports"]);
  });

  it("does not add the same fact twice; the user writing an agent's guess keeps it", () => {
    const store = new Store(":memory:");
    const guess = store.addFact({ text: "Has a dog named Rex", source: "agent", agentId: "ada" });
    expect(store.addFact({ text: "has a dog named rex", source: "agent", agentId: "linus" }).id).toBe(guess.id);
    expect(store.addFact({ text: "HAS A DOG NAMED REX", source: "user" })).toMatchObject({ id: guess.id, status: "kept" });
    expect(store.facts()).toHaveLength(1);
  });

  it("lets agents' proposals push out the oldest, and refuses the user past the kept limit", () => {
    const store = new Store(":memory:");
    for (let i = 0; i < MAX_PROPOSED_FACTS + 3; i++) store.addFact({ text: `guess ${i}`, source: "agent", agentId: "ada" });
    const proposed = store.facts().filter((f) => f.status === "proposed").map((f) => f.text);
    expect(proposed).toHaveLength(MAX_PROPOSED_FACTS);
    expect(proposed).not.toContain("guess 0");
    expect(proposed).toContain(`guess ${MAX_PROPOSED_FACTS + 2}`);
    for (let i = 0; i < MAX_KEPT_FACTS; i++) store.addFact({ text: `fact ${i}`, source: "user" });
    expect(() => store.addFact({ text: "one more", source: "user" })).toThrow(LibraryError);
    expect(() => store.keepFact(store.facts().find((f) => f.status === "proposed")!.id)).toThrow(LibraryError);
    expect(store.deleteFact(store.keptFacts()[0]!.id)).toBe(true);
    expect(store.addFact({ text: "one more", source: "user" }).status).toBe("kept");
  });
});

describe("the operations and the policy", () => {
  it("lets any agent read a skill, and asks before saving one at every level", () => {
    const save = { op: "skill.save", args: { name: "Weekly report", description: "Every Monday", instructions: "1. Gather.\n2. Write." } } as const;
    for (const ruleLevel of [1, 2, 3, 4] as const) {
      expect(decide({ op: "skill.use", args: { name: "Weekly report" } }, { approvedDomains: [], ruleLevel }).verdict).toBe("allow");
      expect(decide(save, { approvedDomains: [], ruleLevel })).toEqual({
        verdict: "approve",
        reason: "saving a skill changes how agents work: it always needs the user's approval",
      });
    }
    expect(describeTarget(save)).toBe('Save skill "Weekly report": Every Monday\n\n1. Gather.\n2. Write.');
  });

  it("takes a one-line name and an aboutUser list with done", () => {
    expect(parseOperation("skill.use", { name: "Weekly report" }).ok).toBe(true);
    expect(parseOperation("skill.use", { name: "two\nlines" }).ok).toBe(false);
    expect(parseOperation("skill.save", { name: "x", description: "y", instructions: "z".repeat(8_001) }).ok).toBe(false);
    const decision = parseDecision({ kind: "done", summary: "ok", aboutUser: ["Works from Lyon"] });
    expect(decision.ok && decision.decision.kind === "done" && decision.decision.aboutUser).toEqual(["Works from Lyon"]);
    expect(parseDecision({ kind: "done", summary: "ok", aboutUser: ["a", "b", "c"] }).ok).toBe(false);
  });
});
