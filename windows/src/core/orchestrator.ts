// The orchestrator backend as the Tasks page sees it (src-tauri/src/orchestrator.rs).
// Tasks run in the backend and the agent's VM; the page only asks and shows.
// The access key never reaches the webview: Rust adds it to every request.

import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n/i18n";

const IS_TAURI = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function callOrThrow<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!IS_TAURI) throw new Error("not running inside vufh");
  return invoke<T>(cmd, args);
}

export type TaskStatus =
  | "queued"
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_answer"
  | "waiting_for_agents"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled";

export type TaskSource = "user" | "chat" | "goal" | "delegated";

export interface OrchTask {
  id: string;
  agentId: string;
  prompt: string;
  modelProfileId: string;
  status: TaskStatus;
  steps: number;
  result: { summary: string; artifacts: string[] } | null;
  error: { reason: string; message: string } | null;
  source: TaskSource;
  parentTaskId: string | null;
  goalId: string | null;
  question: { id: string; text: string; options: string[] } | null;
  /** Questions already answered, oldest first. Absent from an older backend. */
  answers?: OrchAnswer[];
  waitingReason: "agent_paused" | "daily_limit" | "computer_offline" | null;
  /** Files and repositories the user sent with the message. Absent from an older backend. */
  attachments?: OrchAttachment[];
  /** The computer the task runs on (any computer runs any agent). Absent from an older backend. */
  computerId?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A file the user attached, or a GitHub repository cloned for the task; `path` is in the task folder. */
export interface OrchAttachment {
  kind: "file" | "repo";
  name: string;
  path: string;
  bytes: number | null;
  url: string | null;
}

export interface OrchAnswer {
  question: { id: string; text: string; options: string[] };
  answer: string;
  /** Absent on answers given before the backend kept them. */
  askedAt?: string;
  answeredAt?: string;
}

export interface OrchApproval {
  id: string;
  taskId: string;
  agentId: string;
  op: string;
  target: string;
  reason: string;
}

/** What the backend found wrong with an agent's computer (AgentProblem in the protocol). */
export type AgentProblem = "vm_stopped" | "worker_down" | "low_disk" | "no_browser" | "daily_limit";

/** The backend's GitHub sign-in (Settings → Tasks). The tokens never come to vufh. */
export interface OrchGithub {
  configured: boolean;
  connected: boolean;
  login: string | null;
  pending: { userCode: string; verificationUri: string; expiresAt: string } | null;
  error: string | null;
}

export interface OrchAgent {
  id: string;
  name: string;
  status: "offline" | "starting" | "ready" | "busy" | "error";
  /** The user's colour for it, or null for the default. */
  color?: string | null;
  /** Absent from a backend older than the health checks. */
  problems?: AgentProblem[];
  paused: boolean;
  /** 1 asks before everything … 4 fully trusted; absent from a backend older than Phase 11. */
  ruleLevel?: 1 | 2 | 3 | 4;
  /** The user let it use their GitHub account; absent from an older backend. */
  githubAllowed?: boolean;
  limits: { tasksPerDay: number; stepsPerDay: number };
  usage: { tasksToday: number; stepsToday: number };
  kind: "chief" | "coworker";
  role: string | null;
  outfit: OrchOutfit | null;
  teamId: string | null;
  order: number;
  computerId: string;
  createdBy: "system" | "user" | "chief";
  persona: string | null;
  /** The model it thinks with, one of `models()`. */
  modelProfileId?: string;
}

export type OrchOutfit =
  | "none"
  | "partyHat"
  | "beanie"
  | "crown"
  | "sunglasses"
  | "roundGlasses"
  | "bow"
  | "scarf"
  | "witchHat"
  | "pumpkin"
  | "santaHat"
  | "bunnyEars";

export interface OrchTeam {
  id: string;
  name: string;
  order: number;
  createdAt: string;
}

export interface OrchComputer {
  id: string;
  vmId: string;
  status: OrchAgent["status"];
  lastSeenAt: string | null;
  health: Record<string, unknown> | null;
  problems: AgentProblem[];
  agentIds: string[];
  /** How many tasks it works on at once. Absent from an older backend, which ran one. */
  capacity?: number;
}

/**
 * Where a computer is, from its vmId: a WSL distro on this PC (`wsl:agent-01`),
 * or a machine the backend reaches over SSH (`ssh:203.0.113.7:22`), with its
 * address as you would type it (the port only when it is not 22).
 */
export function computerPlace(vmId: string): { cloud: boolean; address: string | null } {
  if (!vmId.startsWith("ssh:")) return { cloud: false, address: null };
  const rest = vmId.slice(4);
  const cut = rest.lastIndexOf(":");
  const host = cut > 0 ? rest.slice(0, cut) : rest;
  const port = cut > 0 ? rest.slice(cut + 1) : "";
  if (!host) return { cloud: true, address: null };
  return { cloud: true, address: port && port !== "22" ? `${host}:${port}` : host };
}

/** Where a task runs: its own computer, or (older backend) its agent's. */
export function taskComputerId(task: Pick<OrchTask, "computerId">, agent: Pick<OrchAgent, "computerId">): string {
  return task.computerId ?? agent.computerId;
}

export type GoalSchedule =
  | { kind: "manual" }
  | { kind: "every"; hours: number }
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string };

export interface OrchGoal {
  id: string;
  agentId: string;
  title: string;
  instructions: string;
  schedule: GoalSchedule;
  modelProfileId: string | null;
  status: "active" | "paused" | "achieved";
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastTaskId: string | null;
  lastSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryNote {
  id: string;
  agentId: string;
  text: string;
  source: "agent" | "user";
  taskId: string | null;
  createdAt: string;
}

/** A way of working every agent it names may read and follow (the backend's Skill). */
export interface OrchSkill {
  id: string;
  name: string;
  /** When to use it. */
  description: string;
  /** How, in Markdown. */
  instructions: string;
  /** The agents that may use it; empty for every agent. */
  agentIds: string[];
  source: "user" | "agent";
  /** The agent that saved it, when one did. */
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One thing the agents know about the user; "proposed" ones wait for Keep or Dismiss. */
export interface ProfileFact {
  id: string;
  text: string;
  status: "kept" | "proposed";
  source: "user" | "agent";
  agentId: string | null;
  taskId: string | null;
  createdAt: string;
}

export interface OrchEvent {
  seq: number;
  taskId: string | null;
  agentId: string;
  type: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface OrchStatus {
  prefs: { enabled: boolean; url: string; startBackend: boolean; backendDir: string };
  status: { state: "off" | "connecting" | "connected" | "noToken" | "unreachable"; error: string | null };
  hasToken: boolean;
  /** The orchestrator folder vufh starts the backend from, or null when there is none. */
  backendDir: string | null;
}

export const OrchestratorBridge = {
  status: () => callOrThrow<OrchStatus>("orchestrator_status"),
  /** `backend` left out keeps whether and where vufh starts the backend. */
  setPrefs: (enabled: boolean, url: string, backend: { startBackend?: boolean; backendDir?: string } = {}) =>
    callOrThrow<void>("orchestrator_set_prefs", {
      enabled, url, startBackend: backend.startBackend ?? null, backendDir: backend.backendDir ?? null,
    }),
  tasks: () => callOrThrow<{
    tasks: OrchTask[] | null;
    agents: OrchAgent[] | null;
    teams: OrchTeam[] | null;
    computers: OrchComputer[] | null;
    approvals: OrchApproval[] | null;
  }>("orchestrator_tasks"),
  task: (taskId: string) =>
    callOrThrow<{ task: OrchTask; approvals: OrchApproval[]; events: OrchEvent[] }>("orchestrator_task", { taskId }),
  /** `agentId` null: the backend picks a free agent. */
  submit: (
    prompt: string,
    idempotencyKey: string,
    modelProfileId: string | null,
    agentId: string | null = null,
    context: string | null = null,
    source: "user" | "chat" = "user",
    /** Ids from `attach`. */
    attachments: string[] = [],
    /** GitHub repository links, cloned for the task. */
    links: string[] = [],
  ) =>
    callOrThrow<{ task: OrchTask; created: boolean }>("orchestrator_submit", {
      prompt, idempotencyKey, modelProfileId, agentId, context, source, attachments, links,
    }),
  /** Sends a file just dropped or picked in HQ to the backend, for the next message. */
  attach: (path: string) =>
    callOrThrow<{ attachment: { id: string; name: string; bytes: number } }>("orchestrator_attach", { path }),
  models: () => callOrThrow<{ profiles: { id: string }[]; default: string | null }>("orchestrator_models"),
  cancel: (taskId: string) => callOrThrow<{ task: OrchTask }>("orchestrator_cancel", { taskId }),
  answer: (taskId: string, questionId: string, answer: string) =>
    callOrThrow<{ task: OrchTask }>("orchestrator_answer", { taskId, questionId, answer }),
  pauseTask: (taskId: string) => callOrThrow<{ task: OrchTask }>("orchestrator_pause_task", { taskId }),
  resumeTask: (taskId: string) => callOrThrow<{ task: OrchTask }>("orchestrator_resume_task", { taskId }),
  agents: () => callOrThrow<{
    agents: OrchAgent[] | null;
    teams: OrchTeam[] | null;
    computers: OrchComputer[] | null;
  }>("orchestrator_agents"),
  pauseAgent: (agentId: string) => callOrThrow<{ agent: OrchAgent }>("orchestrator_pause_agent", { agentId }),
  resumeAgent: (agentId: string) => callOrThrow<{ agent: OrchAgent }>("orchestrator_resume_agent", { agentId }),
  setLimits: (agentId: string, tasksPerDay: number, stepsPerDay: number) =>
    callOrThrow<{ agent: OrchAgent }>("orchestrator_set_limits", { agentId, tasksPerDay, stepsPerDay }),
  setRules: (agentId: string, rules: { level?: 1 | 2 | 3 | 4; github?: boolean }) =>
    callOrThrow<{ agent: OrchAgent }>("orchestrator_set_rules", { agentId, level: rules.level ?? null, github: rules.github ?? null }),
  /** null from a backend older than Phase 11. */
  github: () => callOrThrow<{ github: OrchGithub | null }>("orchestrator_github"),
  githubConnect: () => callOrThrow<{ pending: NonNullable<OrchGithub["pending"]>; github: OrchGithub }>("orchestrator_github_connect"),
  githubDisconnect: () => callOrThrow<{ github: OrchGithub }>("orchestrator_github_disconnect"),
  /** Changes an agent; null puts the default back, a missing field is left alone. */
  updateAgent: (agentId: string, identity: Partial<Pick<
    OrchAgent,
    "name" | "color" | "role" | "outfit" | "teamId" | "order" | "computerId" | "persona" | "modelProfileId"
  >>) =>
    callOrThrow<{ agent: OrchAgent }>("orchestrator_update_agent", { agentId, identity }),
  createAgent: (identity: Pick<OrchAgent, "name"> & Partial<Pick<
    OrchAgent,
    "role" | "color" | "outfit" | "teamId" | "computerId" | "persona"
  >>) => callOrThrow<{ agent: OrchAgent }>("orchestrator_create_agent", { identity }),
  retireAgent: (agentId: string) =>
    callOrThrow<{ ok: boolean }>("orchestrator_retire_agent", { agentId }),
  createTeam: (name: string) =>
    callOrThrow<{ team: OrchTeam }>("orchestrator_create_team", { name }),
  updateTeam: (teamId: string, changes: Partial<Pick<OrchTeam, "name" | "order">>) =>
    callOrThrow<{ team: OrchTeam }>("orchestrator_update_team", { teamId, changes }),
  deleteTeam: (teamId: string) =>
    callOrThrow<{ ok: boolean }>("orchestrator_delete_team", { teamId }),
  decide: (agentId: string, approvalId: string, approve: boolean) =>
    callOrThrow<unknown>("orchestrator_decide", { agentId, approvalId, approve }),
  files: (agentId: string, taskId: string) =>
    callOrThrow<{ files: { path: string; bytes: number }[] }>("orchestrator_files", { agentId, taskId }),
  saveFile: (agentId: string, taskId: string, path: string) =>
    callOrThrow<string>("orchestrator_save_file", { agentId, taskId, path }),
  chatHistory: (agentId: string) =>
    callOrThrow<{ tasks: OrchTask[] | null }>("orchestrator_chat_history", { agentId }),
  /** Tasks filtered by agent, source ("chat", "delegated", "goal", "user", comma separated) and parent. */
  listTasks: (q: { agentId?: string | null; source?: string | null; parentTaskId?: string | null; limit?: number | null }) =>
    callOrThrow<{ tasks: OrchTask[] | null }>("orchestrator_list_tasks", {
      agentId: q.agentId ?? null,
      source: q.source ?? null,
      parentTaskId: q.parentTaskId ?? null,
      limit: q.limit ?? null,
    }),
  goals: (agentId: string) =>
    callOrThrow<{ goals: OrchGoal[] | null }>("orchestrator_goals", { agentId }),
  createGoal: (
    agentId: string,
    title: string,
    instructions: string,
    schedule: GoalSchedule,
    modelProfileId: string | null = null,
  ) => callOrThrow<{ goal: OrchGoal }>("orchestrator_create_goal", {
    agentId, title, instructions, schedule, modelProfileId,
  }),
  updateGoal: (
    goalId: string,
    changes: Partial<Pick<OrchGoal, "title" | "instructions" | "schedule" | "modelProfileId" | "status">>,
  ) => callOrThrow<{ goal: OrchGoal }>("orchestrator_update_goal", { goalId, changes }),
  deleteGoal: (goalId: string) => callOrThrow<{ ok: boolean }>("orchestrator_delete_goal", { goalId }),
  runGoal: (goalId: string, idempotencyKey: string) =>
    callOrThrow<{ task: OrchTask; created: boolean }>("orchestrator_run_goal", { goalId, idempotencyKey }),
  memory: (agentId: string) =>
    callOrThrow<{ notes: MemoryNote[] | null }>("orchestrator_memory", { agentId }),
  addMemory: (agentId: string, text: string) =>
    callOrThrow<{ note: MemoryNote }>("orchestrator_add_memory", { agentId, text }),
  deleteMemory: (agentId: string, noteId: string) =>
    callOrThrow<{ ok: boolean }>("orchestrator_delete_memory", { agentId, noteId }),
  skills: () => callOrThrow<{ skills: OrchSkill[] | null }>("orchestrator_skills"),
  createSkill: (skill: Pick<OrchSkill, "name" | "description" | "instructions" | "agentIds">) =>
    callOrThrow<{ skill: OrchSkill }>("orchestrator_create_skill", { skill }),
  updateSkill: (skillId: string, changes: Partial<Pick<OrchSkill, "name" | "description" | "instructions" | "agentIds">>) =>
    callOrThrow<{ skill: OrchSkill }>("orchestrator_update_skill", { skillId, changes }),
  deleteSkill: (skillId: string) => callOrThrow<{ ok: boolean }>("orchestrator_delete_skill", { skillId }),
  profile: () => callOrThrow<{ facts: ProfileFact[] | null }>("orchestrator_profile"),
  addFact: (text: string) => callOrThrow<{ fact: ProfileFact }>("orchestrator_add_fact", { text }),
  /** Only from the user's click on Keep. */
  keepFact: (factId: string) => callOrThrow<{ fact: ProfileFact }>("orchestrator_keep_fact", { factId }),
  deleteFact: (factId: string) => callOrThrow<{ ok: boolean }>("orchestrator_delete_fact", { factId }),
};

/** What a model profile is called on the page: the subscription it runs on. */
export function modelLabel(profileId: string): string {
  switch (profileId) {
    case "claude-cli":
      return "Claude";
    case "cursor-cli":
      return "Cursor";
    case "codex-cli":
      return "ChatGPT";
    case "openai":
      return "OpenAI API";
    default:
      return profileId;
  }
}

/** A fresh idempotency key: a retried click sends the same one and gets the same task. */
export function newTaskKey(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `vufh-${Date.now().toString(36)}-${rand}`;
}

/**
 * How an agent's computer is doing, in one line: its state, then whatever is
 * wrong. `cloud`: the computer is not on this PC, so "not running" means the
 * backend's connection to it is down.
 */
export function agentLine(
  agent: Pick<OrchAgent, "status"> & Partial<Pick<OrchAgent, "paused" | "problems">>,
  cloud = false,
): string {
  const state = agent.paused
    ? t("Paused")
    : agent.status === "offline"
      ? t("Offline")
      : agent.status === "busy"
        ? t("Busy")
        : agent.status === "starting"
          ? t("Starting…")
          : agent.status === "error"
            ? t("Error")
            : t("Ready");
  const problems = (agent.problems ?? []).map((p) => {
    switch (p) {
      case "vm_stopped":
        return cloud ? t("The connection to it is down.") : t("Its Linux computer is not running.");
      case "worker_down":
        return t("Its Linux computer is running, but the worker in it does not answer.");
      case "low_disk":
        return t("Its disk is almost full.");
      case "no_browser":
        return t("Chromium is missing: web steps will fail.");
      case "daily_limit":
        return t("Daily limit reached");
    }
  });
  return [state, ...problems].join(" · ");
}

export const ACTIVE: ReadonlySet<TaskStatus> = new Set([
  "queued", "starting", "running", "waiting_for_approval", "waiting_for_answer", "waiting_for_agents", "paused",
]);
export const PAUSABLE: ReadonlySet<TaskStatus> = new Set([
  "queued", "starting", "running", "waiting_for_approval", "waiting_for_answer", "waiting_for_agents",
]);

export function statusLabel(status: TaskStatus): string {
  switch (status) {
    case "queued":
      return t("Queued");
    case "starting":
    case "running":
      return t("Running");
    case "waiting_for_approval":
      return t("Waiting for approval");
    case "waiting_for_answer":
      return t("Waiting for answer");
    case "waiting_for_agents":
      return t("Waiting for agents");
    case "paused":
      return t("Paused");
    case "succeeded":
      return t("Done");
    case "failed":
      return t("Failed");
    case "cancelled":
      return t("Cancelled");
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** One line of a task's timeline, or null for events the timeline leaves out. */
export function eventLine(e: OrchEvent): string | null {
  const p = e.payload;
  switch (e.type) {
    case "task.queued":
      return t("Queued");
    case "task.started":
      return t("Running");
    case "tool.started":
      return `▸ ${str(p.target) || str(p.op)}`;
    case "tool.completed":
      return `${p.ok === false ? "✗" : "✓"} ${str(p.summary)}`;
    case "browser.navigation":
      return `↗ ${str(p.title) || str(p.url)}`;
    case "artifact.created":
      return `＋ ${str(p.path)}`;
    case "approval.requested":
      return `? ${str(p.op)} · ${str(p.target)}`;
    case "approval.resolved":
      return p.decision === "approve" ? t("Approved") : t("Rejected");
    case "task.question":
      return `? ${str(p.question)}`;
    case "task.answered":
      return t("Answered");
    case "task.paused":
      return t("Paused");
    case "task.resumed":
      return t("Resumed");
    case "agent.delegated":
      return t("Asked {name}: {message}", { name: str(p.toAgentId), message: str(p.message) });
    case "agent.reported":
      return `${str(p.fromAgentId)}: ${str(p.summary)}`;
    case "task.waiting_for_agents":
      return t("Waiting for agents");
    case "goal.checkin":
      return `${t("Goal: {title}", { title: str(p.title) })} · ${str(p.summary)}`;
    case "task.completed":
      return t("Done");
    case "task.failed":
      return `${t("Failed")} · ${str(p.message)}`;
    case "task.cancelled":
      return t("Cancelled");
    default:
      return null;
  }
}

export function approvalLabel(op: string): string {
  if (op === "team.propose") return t("Create team");
  if (op === "team.retire") return t("Retire agent");
  return op;
}
