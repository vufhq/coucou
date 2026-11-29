// What every agent shares: skills (named procedures an agent reads and
// follows when a task fits) and what they know about the user. Both change
// only with the user's click: the user writes them in HQ, approves a skill an
// agent wants to save, and keeps or dismisses a fact an agent proposes.

import { z } from "zod";
import { AgentId } from "./tasks.ts";

export const SkillName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\n\r<>]+$/, "one line, without < or >");
export const SkillDescription = z.string().trim().min(1).max(200);
export const SkillInstructions = z.string().trim().min(1).max(8_000);

/** The most skills one library holds. */
export const MAX_SKILLS = 100;

export const Skill = z.object({
  id: z.string(),
  name: SkillName,
  /** When to use it: what the agents read to choose a skill. */
  description: SkillDescription,
  /** How: Markdown the agent follows once it chose the skill. */
  instructions: SkillInstructions,
  /** The agents that may use it; empty for every agent. */
  agentIds: z.array(AgentId),
  source: z.enum(["user", "agent"]),
  /** The agent that saved it, when an agent did. */
  createdBy: AgentId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Skill = z.infer<typeof Skill>;

export const CreateSkillRequest = z
  .object({
    name: SkillName,
    description: SkillDescription,
    instructions: SkillInstructions,
    agentIds: z.array(AgentId).max(50).optional(),
  })
  .strict();
export type CreateSkillRequest = z.infer<typeof CreateSkillRequest>;

export const UpdateSkillRequest = z
  .object({
    name: SkillName.optional(),
    description: SkillDescription.optional(),
    instructions: SkillInstructions.optional(),
    agentIds: z.array(AgentId).max(50).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "at least one field is required");
export type UpdateSkillRequest = z.infer<typeof UpdateSkillRequest>;

export const FactText = z.string().trim().min(1).max(300);

/** The most facts kept about the user, and the most an agent may have waiting for the user's word. */
export const MAX_KEPT_FACTS = 60;
export const MAX_PROPOSED_FACTS = 20;

/**
 * One thing the agents know about the user: a preference, a goal, a person,
 * a project. "kept" ones go into every agent's prompt; "proposed" ones, from
 * an agent, wait for the user to keep or dismiss them.
 */
export const ProfileFact = z.object({
  id: z.string(),
  text: FactText,
  status: z.enum(["kept", "proposed"]),
  source: z.enum(["user", "agent"]),
  /** The agent that proposed it. */
  agentId: AgentId.nullable(),
  taskId: z.string().nullable(),
  createdAt: z.string(),
});
export type ProfileFact = z.infer<typeof ProfileFact>;

export const CreateFactRequest = z.object({ text: FactText }).strict();
