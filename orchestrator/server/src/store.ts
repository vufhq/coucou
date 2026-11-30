// Durable state in one SQLite file (node:sqlite, no native build). The
// backend owns task state: vufh and the worker can both disappear and come
// back, and everything they need to carry on is here.

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  DEFAULT_BUDGET,
  DEFAULT_RULE_LEVEL,
  MAX_KEPT_FACTS,
  MAX_PROPOSED_FACTS,
  MAX_SKILLS,
  type ProfileFact,
  type Skill,
  type Agent,
  type AgentOutfit,
  type AgentLimits,
  type Budget,
  type Computer,
  type CreateTaskRequest,
  type FailureReason,
  type Goal,
  type JobOutcome,
  type Note,
  type OpName,
  type RuleLevel,
  type Schedule,
  type Task,
  type TaskAttachment,
  type TaskQuestion,
  type TaskStatus,
  type Team,
  type WorkerOpName,
  type WorkerHealth,
} from "@vufh-orchestrator/protocol";

/** A skill or a fact refused as asked (a name already taken, a full library): the user is told why. */
export class LibraryError extends Error {}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS computers (
  id TEXT PRIMARY KEY,
  vm_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  last_seen_at TEXT,
  health TEXT
);
CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  vm_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  model_profile_id TEXT NOT NULL,
  last_seen_at TEXT,
  approved_domains TEXT NOT NULL DEFAULT '[]',
  health TEXT,
  custom_name TEXT,
  color TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  tasks_per_day INTEGER NOT NULL DEFAULT 30,
  steps_per_day INTEGER NOT NULL DEFAULT 300,
  kind TEXT NOT NULL DEFAULT 'coworker',
  role TEXT,
  outfit TEXT,
  team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  computer_id TEXT,
  created_by TEXT NOT NULL DEFAULT 'system',
  persona TEXT,
  retired_at TEXT,
  rule_level INTEGER NOT NULL DEFAULT 2,
  github_allowed INTEGER NOT NULL DEFAULT 0,
  github_repos TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS agents_by_computer ON agents(computer_id, retired_at);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  model_profile_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  budget TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  error TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT NOT NULL UNIQUE,
  context TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  source TEXT NOT NULL DEFAULT 'user',
  parent_task_id TEXT,
  goal_id TEXT,
  question TEXT,
  question_count INTEGER NOT NULL DEFAULT 0,
  answers TEXT NOT NULL DEFAULT '[]',
  question_asked_at TEXT,
  waiting_reason TEXT,
  pause_requested INTEGER NOT NULL DEFAULT 0,
  paused_by_agent INTEGER NOT NULL DEFAULT 0,
  paused_from_status TEXT,
  inactive_ms INTEGER NOT NULL DEFAULT 0,
  inactive_since TEXT,
  computer_id TEXT,
  attachments TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks(agent_id, status, created_at);
CREATE INDEX IF NOT EXISTS tasks_by_parent ON tasks(parent_task_id, created_at);
CREATE TABLE IF NOT EXISTS steps (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  n INTEGER NOT NULL,
  note TEXT NOT NULL,
  op TEXT NOT NULL,
  args TEXT NOT NULL,
  approval_id TEXT,
  job_id TEXT,
  outcome TEXT,
  management_state TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, n)
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  agent_id TEXT NOT NULL,
  op TEXT NOT NULL,
  args TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  deadline_ms INTEGER NOT NULL,
  lease_until INTEGER,
  claimed_at INTEGER,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  outcome TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_by_status ON jobs(agent_id, status, created_at);
CREATE INDEX IF NOT EXISTS jobs_by_task ON jobs(task_id);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  agent_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  op TEXT NOT NULL,
  target TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  task_id TEXT,
  agent_id TEXT NOT NULL,
  sequence INTEGER,
  type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (task_id, sequence)
);
CREATE INDEX IF NOT EXISTS tasks_by_age ON tasks(status, updated_at);
CREATE INDEX IF NOT EXISTS tasks_by_goal ON tasks(goal_id, status);
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  schedule TEXT NOT NULL,
  model_profile_id TEXT,
  status TEXT NOT NULL,
  next_run_at TEXT,
  last_run_at TEXT,
  last_task_id TEXT,
  last_summary TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS goals_by_due ON goals(status, archived, next_run_at);
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  task_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_by_agent ON notes(agent_id, created_at);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT NOT NULL,
  instructions TEXT NOT NULL,
  agent_ids TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_facts (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  agent_id TEXT,
  task_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  task_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS uploads_by_task ON uploads(task_id);
`;

/** Columns added after a database was first created: added in place, data kept. */
const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "agents", column: "health", ddl: "ALTER TABLE agents ADD COLUMN health TEXT" },
  { table: "agents", column: "custom_name", ddl: "ALTER TABLE agents ADD COLUMN custom_name TEXT" },
  { table: "agents", column: "color", ddl: "ALTER TABLE agents ADD COLUMN color TEXT" },
  { table: "agents", column: "paused", ddl: "ALTER TABLE agents ADD COLUMN paused INTEGER NOT NULL DEFAULT 0" },
  { table: "agents", column: "tasks_per_day", ddl: "ALTER TABLE agents ADD COLUMN tasks_per_day INTEGER NOT NULL DEFAULT 30" },
  { table: "agents", column: "steps_per_day", ddl: "ALTER TABLE agents ADD COLUMN steps_per_day INTEGER NOT NULL DEFAULT 300" },
  { table: "agents", column: "kind", ddl: "ALTER TABLE agents ADD COLUMN kind TEXT NOT NULL DEFAULT 'coworker'" },
  { table: "agents", column: "role", ddl: "ALTER TABLE agents ADD COLUMN role TEXT" },
  { table: "agents", column: "outfit", ddl: "ALTER TABLE agents ADD COLUMN outfit TEXT" },
  { table: "agents", column: "team_id", ddl: "ALTER TABLE agents ADD COLUMN team_id TEXT" },
  { table: "agents", column: "sort_order", ddl: "ALTER TABLE agents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0" },
  { table: "agents", column: "computer_id", ddl: "ALTER TABLE agents ADD COLUMN computer_id TEXT" },
  { table: "agents", column: "created_by", ddl: "ALTER TABLE agents ADD COLUMN created_by TEXT NOT NULL DEFAULT 'system'" },
  { table: "agents", column: "persona", ddl: "ALTER TABLE agents ADD COLUMN persona TEXT" },
  { table: "agents", column: "retired_at", ddl: "ALTER TABLE agents ADD COLUMN retired_at TEXT" },
  { table: "agents", column: "rule_level", ddl: "ALTER TABLE agents ADD COLUMN rule_level INTEGER NOT NULL DEFAULT 2" },
  { table: "agents", column: "github_allowed", ddl: "ALTER TABLE agents ADD COLUMN github_allowed INTEGER NOT NULL DEFAULT 0" },
  { table: "agents", column: "github_repos", ddl: "ALTER TABLE agents ADD COLUMN github_repos TEXT NOT NULL DEFAULT '{}'" },
  { table: "tasks", column: "context", ddl: "ALTER TABLE tasks ADD COLUMN context TEXT" },
  { table: "tasks", column: "source", ddl: "ALTER TABLE tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'user'" },
  { table: "tasks", column: "parent_task_id", ddl: "ALTER TABLE tasks ADD COLUMN parent_task_id TEXT" },
  { table: "tasks", column: "goal_id", ddl: "ALTER TABLE tasks ADD COLUMN goal_id TEXT" },
  { table: "tasks", column: "question", ddl: "ALTER TABLE tasks ADD COLUMN question TEXT" },
  { table: "tasks", column: "question_count", ddl: "ALTER TABLE tasks ADD COLUMN question_count INTEGER NOT NULL DEFAULT 0" },
  { table: "tasks", column: "answers", ddl: "ALTER TABLE tasks ADD COLUMN answers TEXT NOT NULL DEFAULT '[]'" },
  { table: "tasks", column: "question_asked_at", ddl: "ALTER TABLE tasks ADD COLUMN question_asked_at TEXT" },
  { table: "tasks", column: "waiting_reason", ddl: "ALTER TABLE tasks ADD COLUMN waiting_reason TEXT" },
  { table: "tasks", column: "pause_requested", ddl: "ALTER TABLE tasks ADD COLUMN pause_requested INTEGER NOT NULL DEFAULT 0" },
  { table: "tasks", column: "paused_by_agent", ddl: "ALTER TABLE tasks ADD COLUMN paused_by_agent INTEGER NOT NULL DEFAULT 0" },
  { table: "tasks", column: "paused_from_status", ddl: "ALTER TABLE tasks ADD COLUMN paused_from_status TEXT" },
  { table: "tasks", column: "inactive_ms", ddl: "ALTER TABLE tasks ADD COLUMN inactive_ms INTEGER NOT NULL DEFAULT 0" },
  { table: "tasks", column: "inactive_since", ddl: "ALTER TABLE tasks ADD COLUMN inactive_since TEXT" },
  { table: "steps", column: "management_state", ddl: "ALTER TABLE steps ADD COLUMN management_state TEXT" },
  { table: "tasks", column: "attachments", ddl: "ALTER TABLE tasks ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'" },
  { table: "tasks", column: "computer_id", ddl: "ALTER TABLE tasks ADD COLUMN computer_id TEXT" },
];

/** A file the user attached, waiting in the backend until its task copies it to the computer. */
export interface UploadRow {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  taskId: string | null;
  createdAt: string;
}

/** A task's attachment as the backend keeps it: what vufh sees, plus the upload it comes from. */
export interface StoredAttachment extends TaskAttachment {
  upload?: string;
  sha256?: string;
}

export type JobStatus = "queued" | "claimed" | "succeeded" | "failed" | "cancelled";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";

export interface Step {
  taskId: string;
  n: number;
  note: string;
  op: OpName;
  args: Record<string, unknown>;
  approvalId: string | null;
  jobId: string | null;
  outcome: JobOutcome | null;
  managementState: Record<string, unknown> | null;
}

export interface JobRow {
  id: string;
  taskId: string;
  agentId: string;
  op: WorkerOpName;
  args: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  deadlineMs: number;
  leaseUntil: number | null;
  claimedAt: number | null;
  cancelRequested: boolean;
  outcome: JobOutcome | null;
}

export interface ApprovalRow {
  id: string;
  taskId: string;
  agentId: string;
  step: number;
  op: OpName;
  target: string;
  reason: string;
  status: ApprovalStatus;
  createdAt: string;
}

export interface EventRow {
  seq: number;
  id: string;
  taskId: string | null;
  agentId: string;
  sequence: number | null;
  type: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface AnswerRow {
  question: TaskQuestion;
  answer: string;
  /** Absent on answers stored before these were kept. */
  askedAt?: string;
  answeredAt?: string;
}

export interface ComputerRow {
  id: string;
  vmId: string;
  status: Computer["status"];
  lastSeenAt: string | null;
  health: Agent["health"];
  agentIds: string[];
}

type Row = Record<string, SQLInputValue>;

const now = () => new Date().toISOString();
const json = (v: unknown) => JSON.stringify(v);
function localDayRange(at = new Date()): [string, string] {
  const start = new Date(at.getFullYear(), at.getMonth(), at.getDate());
  const end = new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1);
  return [start.toISOString(), end.toISOString()];
}
function parse<T>(v: unknown): T {
  return JSON.parse(String(v)) as T;
}
function parseOrNull<T>(v: unknown): T | null {
  return v == null ? null : parse<T>(v);
}

export const AGENT_COLORS = [
  "#FF6B6B",
  "#4ECDC4",
  "#45B7D1",
  "#F7B731",
  "#A55EEA",
  "#26DE81",
  "#FD9644",
  "#2BCBBA",
  "#5F27CD",
  "#EC407A",
  "#7E57C2",
  "#42A5F5",
] as const;

export class Store {
  readonly db: DatabaseSync;
  /** The computers ORCH_AGENTS names, in order; null lists every known one. */
  private configured: string[] | null = null;
  /** When each computer's worker last called, in this run of the backend. */
  private readonly heard = new Map<string, number>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
    this.db.exec(SCHEMA);
  }

  private migrate(): void {
    for (const { table, column, ddl } of ADDED_COLUMNS) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
      if (cols.length > 0 && !cols.some((c) => c.name === column)) this.db.exec(ddl);
    }
    const agents = this.db.prepare("PRAGMA table_info(agents)").all() as Row[];
    if (agents.length > 0) {
      this.db.exec(`
        UPDATE agents SET computer_id = id WHERE computer_id IS NULL;
        CREATE INDEX IF NOT EXISTS agents_by_computer ON agents(computer_id, retired_at);
      `);
    }
    const tasks = this.db.prepare("PRAGMA table_info(tasks)").all() as Row[];
    if (tasks.length > 0) this.db.exec("CREATE INDEX IF NOT EXISTS tasks_by_parent ON tasks(parent_task_id, created_at)");
  }

  close(): void {
    this.db.close();
  }

  /** Runs `fn` in one transaction: all of it lands, or none of it. */
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ── Agents ────────────────────────────────────────────────────────────────

  ensureComputer(computer: { id: string; vmId: string }): void {
    this.db
      .prepare(
        `INSERT INTO computers (id, vm_id) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET vm_id = excluded.vm_id`,
      )
      .run(computer.id, computer.vmId);
  }

  computer(id: string): ComputerRow | null {
    const row = this.db.prepare("SELECT * FROM computers WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    const ids = this.db
      .prepare("SELECT id FROM agents WHERE computer_id = ? AND retired_at IS NULL ORDER BY sort_order, id")
      .all(id) as Row[];
    return {
      id,
      vmId: String(row.vm_id),
      status: String(row.status) as Computer["status"],
      lastSeenAt: (row.last_seen_at as string | null) ?? null,
      health: parseOrNull(row.health),
      agentIds: ids.map((item) => String(item.id)),
    };
  }

  /**
   * Startup: the configured computers become the only ones listed, and every
   * agent (retired ones too) on a computer that is no longer configured moves
   * to the first one. The old rows stay, since history may point at them.
   * Returns how many agents moved.
   */
  useComputers(computers: readonly { id: string; vmId: string }[]): number {
    const first = computers[0];
    if (!first) throw new Error("at least one computer is required");
    for (const computer of computers) this.ensureComputer(computer);
    this.configured = computers.map((computer) => computer.id);
    const marks = this.configured.map(() => "?").join(", ");
    const result = this.db
      .prepare(`UPDATE agents SET computer_id = ?, vm_id = ? WHERE computer_id IS NULL OR computer_id NOT IN (${marks})`)
      .run(first.id, first.vmId, ...this.configured);
    return Number(result.changes);
  }

  /** Whether the computer is one the user configured (any known one before startup). */
  isConfiguredComputer(id: string): boolean {
    return this.configured ? this.configured.includes(id) : this.computer(id) !== null;
  }

  /**
   * The computers that share a disk with this one. Every WSL computer mounts
   * the same Windows folder at /computer, so any of them finds an agent's
   * folder; a remote one (`ssh:…`) has its own disk and stands alone.
   */
  sameDisk(computerId: string | null | undefined): ComputerRow[] {
    const all = this.computers();
    const home = all.find((c) => c.id === computerId);
    if (!home) return all;
    const disk = (vmId: string) => (vmId.startsWith("ssh:") ? vmId : "shared");
    return all.filter((c) => disk(c.vmId) === disk(home.vmId));
  }

  /** Where new agents go: the first configured computer. */
  defaultComputerId(): string | null {
    return this.configured?.[0] ?? this.computers()[0]?.id ?? null;
  }

  computers(): ComputerRow[] {
    const ids = this.configured ??
      (this.db.prepare("SELECT id FROM computers ORDER BY rowid").all() as Row[]).map((row) => String(row.id));
    return ids
      .map((id) => this.computer(id))
      .filter((computer): computer is ComputerRow => computer !== null);
  }

  setComputerStatus(id: string, status: Computer["status"]): boolean {
    const result = this.db.prepare("UPDATE computers SET status = ? WHERE id = ? AND status != ?").run(status, id, status);
    return Number(result.changes) > 0;
  }

  setComputerHealth(id: string, health: WorkerHealth): void {
    this.db.prepare("UPDATE computers SET health = ? WHERE id = ?").run(json({ ...health, checkedAt: now() }), id);
  }

  touchComputer(id: string): void {
    this.db.prepare("UPDATE computers SET last_seen_at = ? WHERE id = ?").run(now(), id);
  }

  /**
   * A call from the computer's worker arrived. After a silence, what it was
   * running gets a new lease: the old one ran out because nobody could renew
   * it, and within the new one each job says for itself whether it still runs.
   * Half a lease is a silence: a worker with something to say calls more often.
   */
  heardFrom(id: string, leaseMs: number, at = Date.now()): void {
    const last = this.heard.get(id);
    this.heard.set(id, at);
    if (last !== undefined && at - last <= leaseMs / 2) return;
    this.db.prepare("UPDATE jobs SET lease_until = ? WHERE agent_id = ? AND status = 'claimed'").run(at + leaseMs, id);
  }

  /**
   * When the computer's worker last called: a call that arrived, not a poll
   * left waiting on a connection that may be dead. 0 when it has not called
   * since the backend started.
   */
  heardAt(id: string): number {
    return this.heard.get(id) ?? 0;
  }

  /**
   * Compatibility helper for old tests and migrations. New startup code only
   * ensures computers and then one chief.
   */
  ensureAgent(a: { id: string; name: string; vmId: string; modelProfileId: string }): void {
    this.ensureComputer({ id: a.id, vmId: a.vmId });
    const color = this.nextColor();
    this.db
      .prepare(
        `INSERT INTO agents (
           id, name, vm_id, model_profile_id, computer_id, color, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, 'system')
         ON CONFLICT(id) DO UPDATE SET model_profile_id = excluded.model_profile_id`,
      )
      .run(a.id, a.name, a.vmId, a.modelProfileId, a.id, color);
  }

  ensureChief(input: { id: string; vmId: string; modelProfileId: string }): Agent {
    const existing = this.db.prepare("SELECT id FROM agents WHERE id = ?").get(input.id) as Row | undefined;
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO agents (
             id, name, vm_id, model_profile_id, kind, computer_id, color, created_by
           ) VALUES (?, 'Tofu', ?, ?, 'chief', ?, ?, 'system')`,
        )
        .run(input.id, input.vmId, input.modelProfileId, input.id, this.nextColor());
    }
    // The chief's default name from before the rename.
    this.db.prepare("UPDATE agents SET name = 'Tofu' WHERE id = ? AND name = 'Mochi'").run(input.id);
    this.db.prepare("UPDATE agents SET kind = 'coworker' WHERE kind = 'chief' AND id != ?").run(input.id);
    this.db
      .prepare(
        `UPDATE agents
         SET kind = 'chief', retired_at = NULL,
             computer_id = CASE WHEN computer_id IN (SELECT id FROM computers) THEN computer_id ELSE ? END
         WHERE id = ?`,
      )
      .run(input.id, input.id);
    this.assignMissingColors();
    return this.agent(input.id)!;
  }

  agents(): Agent[] {
    return (this.db.prepare("SELECT * FROM agents WHERE retired_at IS NULL ORDER BY sort_order, id").all() as Row[]).map(
      (row) => this.agentFromRow(row),
    );
  }

  agentsIncludingRetired(): Agent[] {
    return (this.db.prepare("SELECT * FROM agents ORDER BY rowid").all() as Row[]).map((row) => this.agentFromRow(row));
  }

  agent(id: string): Agent | null {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ? AND retired_at IS NULL").get(id) as Row | undefined;
    return row ? this.agentFromRow(row) : null;
  }

  agentIncludingRetired(id: string): Agent | null {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as Row | undefined;
    return row ? this.agentFromRow(row) : null;
  }

  agentsOnComputer(computerId: string): Agent[] {
    return (this.db
      .prepare("SELECT * FROM agents WHERE computer_id = ? AND retired_at IS NULL ORDER BY sort_order, id")
      .all(computerId) as Row[]).map((row) => this.agentFromRow(row));
  }

  private agentFromRow(row: Row): Agent {
    const id = String(row.id);
    const computer = this.computer(String(row.computer_id ?? id));
    // Any computer on the agent's disk can run it: it is reachable while one is.
    const online = this.sameDisk(computer?.id).some((c) => c.status === "ready" || c.status === "busy");
    const computerStatus = online ? "ready" : (computer?.status ?? "offline");
    const status: Agent["status"] =
      computerStatus === "offline" || computerStatus === "starting" || computerStatus === "error"
        ? computerStatus
        : this.agentBusy(id)
          ? "busy"
          : "ready";
    return toAgent(row, this.agentUsage(id), computer, status);
  }

  private nextColor(requested?: string | null, exceptId?: string): string {
    const used = new Set(
      (this.db
        .prepare("SELECT id, color FROM agents WHERE retired_at IS NULL AND color IS NOT NULL")
        .all() as Row[])
        .filter((row) => String(row.id) !== exceptId)
        .map((row) => String(row.color).toUpperCase()),
    );
    const wanted = requested?.toUpperCase();
    if (wanted && !used.has(wanted)) return wanted;
    return AGENT_COLORS.find((color) => !used.has(color)) ?? AGENT_COLORS[0];
  }

  private assignMissingColors(): void {
    const rows = this.db
      .prepare("SELECT id, color FROM agents WHERE retired_at IS NULL ORDER BY rowid")
      .all() as Row[];
    const used = new Set<string>();
    for (const row of rows) {
      const existing = row.color ? String(row.color).toUpperCase() : null;
      const color = existing && !used.has(existing) ? existing : AGENT_COLORS.find((item) => !used.has(item)) ?? AGENT_COLORS[0];
      used.add(color);
      if (color !== existing) this.db.prepare("UPDATE agents SET color = ? WHERE id = ?").run(color, String(row.id));
    }
  }

  makeAgentId(name: string): string {
    const base =
      name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24)
        .replace(/-+$/g, "") || "agent";
    const safe = base === "claude" ? "claude-agent" : base;
    let candidate = safe;
    for (let suffix = 2; this.db.prepare("SELECT 1 FROM agents WHERE id = ?").get(candidate); suffix++) {
      const tail = `-${suffix}`;
      candidate = `${safe.slice(0, 24 - tail.length).replace(/-+$/g, "")}${tail}`;
    }
    return candidate;
  }

  createAgent(input: {
    name: string;
    role?: string | null;
    color?: string | null;
    outfit?: AgentOutfit | null;
    teamId?: string | null;
    computerId: string;
    persona?: string | null;
    createdBy: Agent["createdBy"];
    modelProfileId: string;
  }): Agent {
    const id = this.makeAgentId(input.name);
    const computer = this.computer(input.computerId);
    if (!computer) throw new Error("unknown computer");
    if (input.teamId && !this.team(input.teamId)) throw new Error("unknown team");
    this.db
      .prepare(
        `INSERT INTO agents (
           id, name, vm_id, model_profile_id, kind, role, outfit, team_id,
           sort_order, computer_id, color, created_by, persona
         ) VALUES (?, ?, ?, ?, 'coworker', ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        computer.vmId,
        input.modelProfileId,
        input.role ?? null,
        input.outfit ?? null,
        input.teamId ?? null,
        input.computerId,
        this.nextColor(input.color),
        input.createdBy,
        input.persona ?? null,
      );
    return this.agent(id)!;
  }

  setAgentIdentity(
    id: string,
    identity: {
      name?: string | null;
      color?: string | null;
      role?: string | null;
      outfit?: AgentOutfit | null;
      teamId?: string | null;
      order?: number;
      computerId?: string;
      persona?: string | null;
      modelProfileId?: string;
    },
  ): void {
    if (identity.name !== undefined) this.db.prepare("UPDATE agents SET custom_name = ? WHERE id = ?").run(identity.name, id);
    if (identity.color !== undefined) {
      this.db.prepare("UPDATE agents SET color = ? WHERE id = ?").run(this.nextColor(identity.color, id), id);
    }
    if (identity.role !== undefined) this.db.prepare("UPDATE agents SET role = ? WHERE id = ?").run(identity.role, id);
    if (identity.outfit !== undefined) this.db.prepare("UPDATE agents SET outfit = ? WHERE id = ?").run(identity.outfit, id);
    if (identity.teamId !== undefined) this.db.prepare("UPDATE agents SET team_id = ? WHERE id = ?").run(identity.teamId, id);
    if (identity.order !== undefined) this.db.prepare("UPDATE agents SET sort_order = ? WHERE id = ?").run(identity.order, id);
    if (identity.modelProfileId !== undefined) {
      this.db.prepare("UPDATE agents SET model_profile_id = ? WHERE id = ?").run(identity.modelProfileId, id);
    }
    if (identity.computerId !== undefined) {
      const computer = this.computer(identity.computerId);
      this.db
        .prepare("UPDATE agents SET computer_id = ?, vm_id = ? WHERE id = ?")
        .run(identity.computerId, computer?.vmId ?? "", id);
    }
    if (identity.persona !== undefined) this.db.prepare("UPDATE agents SET persona = ? WHERE id = ?").run(identity.persona, id);
  }

  retireAgent(id: string): boolean {
    const result = this.db
      .prepare("UPDATE agents SET retired_at = ?, team_id = NULL WHERE id = ? AND retired_at IS NULL AND kind != 'chief'")
      .run(now(), id);
    return Number(result.changes) > 0;
  }

  setAgentPaused(id: string, paused: boolean): void {
    this.db.prepare("UPDATE agents SET paused = ? WHERE id = ?").run(paused ? 1 : 0, id);
  }

  /** Only the user's API call sets it: no model operation reaches here. */
  setAgentRuleLevel(id: string, level: RuleLevel): void {
    this.db.prepare("UPDATE agents SET rule_level = ? WHERE id = ?").run(level, id);
  }

  /** Only the user's API call sets it, like the rule level. */
  setAgentGithub(id: string, allowed: boolean): void {
    this.db.prepare("UPDATE agents SET github_allowed = ? WHERE id = ?").run(allowed ? 1 : 0, id);
  }

  /** Repos the agent cloned with git.clone → their default branch at the time. */
  githubRepos(id: string): Record<string, string> {
    const row = this.db.prepare("SELECT github_repos FROM agents WHERE id = ?").get(id) as Row | undefined;
    return row ? parse<Record<string, string>>(row.github_repos) : {};
  }

  addGithubRepo(id: string, repo: string, defaultBranch: string): void {
    const repos = { ...this.githubRepos(id), [repo]: defaultBranch };
    this.db.prepare("UPDATE agents SET github_repos = ? WHERE id = ?").run(json(repos), id);
  }

  /** git.push steps the agent started (or that wait for the user) today. */
  githubPushesToday(id: string, at = new Date()): number {
    const [start, end] = localDayRange(at);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM steps
         JOIN tasks ON tasks.id = steps.task_id
         WHERE tasks.agent_id = ? AND steps.op = 'git.push' AND steps.job_id IS NOT NULL
           AND steps.created_at >= ? AND steps.created_at < ?`,
      )
      .get(id, start, end) as Row;
    return Number(row.n);
  }

  /** Clicks and key presses this agent started today that it declared send something on a website. */
  browserSubmitsToday(id: string, at = new Date()): number {
    const [start, end] = localDayRange(at);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM steps
         JOIN tasks ON tasks.id = steps.task_id
         WHERE tasks.agent_id = ? AND steps.op IN ('browser.click', 'browser.press') AND steps.job_id IS NOT NULL
           AND json_extract(steps.args, '$.effect') = 'submit'
           AND steps.created_at >= ? AND steps.created_at < ?`,
      )
      .get(id, start, end) as Row;
    return Number(row.n);
  }

  setAgentLimits(id: string, limits: AgentLimits): void {
    this.db
      .prepare("UPDATE agents SET tasks_per_day = ?, steps_per_day = ? WHERE id = ?")
      .run(limits.tasksPerDay, limits.stepsPerDay, id);
  }

  agentUsage(id: string, at = new Date()): Agent["usage"] {
    const [start, end] = localDayRange(at);
    const tasks = this.db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE agent_id = ? AND started_at >= ? AND started_at < ?")
      .get(id, start, end) as Row;
    const steps = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM steps
         JOIN tasks ON tasks.id = steps.task_id
         WHERE tasks.agent_id = ? AND steps.created_at >= ? AND steps.created_at < ?`,
      )
      .get(id, start, end) as Row;
    return { tasksToday: Number(tasks.n), stepsToday: Number(steps.n) };
  }

  setAgentHealth(id: string, health: WorkerHealth): void {
    const agent = this.agent(id);
    if (!agent) return;
    if (this.computer(agent.computerId)) this.setComputerHealth(agent.computerId, health);
    else this.db.prepare("UPDATE agents SET health = ? WHERE id = ?").run(json({ ...health, checkedAt: now() }), id);
  }

  touchAgent(id: string): void {
    const agent = this.agent(id);
    if (!agent) return;
    if (this.computer(agent.computerId)) this.touchComputer(agent.computerId);
    else this.db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(now(), id);
  }

  approvedDomains(id: string): string[] {
    const row = this.db.prepare("SELECT approved_domains FROM agents WHERE id = ?").get(id) as Row | undefined;
    return row ? parse<string[]>(row.approved_domains) : [];
  }

  approveDomain(id: string, domain: string): void {
    const domains = new Set(this.approvedDomains(id));
    domains.add(domain);
    this.db.prepare("UPDATE agents SET approved_domains = ? WHERE id = ?").run(json([...domains].sort()), id);
  }

  // ── Teams ─────────────────────────────────────────────────────────────────

  teams(): Team[] {
    return (this.db.prepare("SELECT * FROM teams ORDER BY sort_order, created_at").all() as Row[]).map(toTeam);
  }

  team(id: string): Team | null {
    const row = this.db.prepare("SELECT * FROM teams WHERE id = ?").get(id) as Row | undefined;
    return row ? toTeam(row) : null;
  }

  createTeam(name: string): Team {
    const base =
      name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "team";
    let id = base;
    for (let suffix = 2; this.team(id); suffix++) id = `${base.slice(0, 28)}-${suffix}`;
    const order = Number((this.db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM teams").get() as Row).n);
    this.db.prepare("INSERT INTO teams (id, name, sort_order, created_at) VALUES (?, ?, ?, ?)").run(id, name, order, now());
    return this.team(id)!;
  }

  updateTeam(id: string, patch: { name?: string; order?: number }): Team | null {
    if (!this.team(id)) return null;
    if (patch.name !== undefined) this.db.prepare("UPDATE teams SET name = ? WHERE id = ?").run(patch.name, id);
    if (patch.order !== undefined) this.db.prepare("UPDATE teams SET sort_order = ? WHERE id = ?").run(patch.order, id);
    return this.team(id);
  }

  deleteTeam(id: string): boolean {
    return this.tx(() => {
      this.db.prepare("UPDATE agents SET team_id = NULL WHERE team_id = ?").run(id);
      return Number(this.db.prepare("DELETE FROM teams WHERE id = ?").run(id).changes) > 0;
    });
  }

  // ── Tasks ─────────────────────────────────────────────────────────────────

  /**
   * Creates the task, or returns the one already created with this key.
   * `created` tells the caller which, so it only announces new tasks.
   */
  createTask(
    req: Omit<CreateTaskRequest, "agentId" | "source" | "attachments" | "links"> & {
      agentId: string;
      source?: Task["source"];
      parentTaskId?: string | null;
      goalId?: string | null;
      /** Copied into the task folder before the first step; their uploads become the task's. */
      attachments?: StoredAttachment[];
    },
    modelProfileId: string,
  ): { task: Task; created: boolean } {
    return this.tx(() => {
      const existing = this.db.prepare("SELECT * FROM tasks WHERE idempotency_key = ?").get(req.idempotencyKey) as
        | Row
        | undefined;
      if (existing) return { task: toTask(existing), created: false };
      const id = randomUUID();
      const attachments = req.attachments ?? [];
      const budget: Budget = { ...DEFAULT_BUDGET, ...req.budget };
      // Copying them takes steps the model did not choose.
      budget.maxSteps = Math.min(100, budget.maxSteps + attachments.length);
      const t = now();
      this.db
        .prepare(
          `INSERT INTO tasks (
             id, agent_id, prompt, status, source, parent_task_id, goal_id, model_profile_id, workspace,
             budget, idempotency_key, context, attachments, created_at, updated_at
           ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id, req.agentId, req.prompt, req.source ?? "user", req.parentTaskId ?? null, req.goalId ?? null, modelProfileId,
          `/workspace/tasks/${id}`, json(budget), req.idempotencyKey,
          req.context?.trim() || null, json(attachments), t, t,
        );
      for (const item of attachments) {
        if (item.upload) this.db.prepare("UPDATE uploads SET task_id = ? WHERE id = ?").run(id, item.upload);
      }
      return { task: this.task(id)!, created: true };
    });
  }

  task(id: string): Task | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return row ? toTask(row) : null;
  }

  taskByIdempotencyKey(key: string): Task | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE idempotency_key = ?").get(key) as Row | undefined;
    return row ? toTask(row) : null;
  }

  /** The task's attachments with the uploads they come from (`Task.attachments` leaves those out). */
  taskAttachments(id: string): StoredAttachment[] {
    const row = this.db.prepare("SELECT attachments FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return parse<StoredAttachment[]>(row?.attachments ?? "[]");
  }

  // ── Uploads ───────────────────────────────────────────────────────────────

  addUpload(u: { id: string; name: string; bytes: number; sha256: string }): UploadRow {
    this.db
      .prepare("INSERT INTO uploads (id, name, bytes, sha256, task_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
      .run(u.id, u.name, u.bytes, u.sha256, now());
    return this.upload(u.id)!;
  }

  upload(id: string): UploadRow | null {
    const row = this.db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as Row | undefined;
    return row
      ? {
          id: String(row.id),
          name: String(row.name),
          bytes: Number(row.bytes),
          sha256: String(row.sha256),
          taskId: (row.task_id as string | null) ?? null,
          createdAt: String(row.created_at),
        }
      : null;
  }

  /** Uploads no task took before `before`, and every upload of a task that has ended. */
  disposableUploads(before: Date): string[] {
    const rows = this.db
      .prepare(
        `SELECT u.id FROM uploads u LEFT JOIN tasks t ON t.id = u.task_id
         WHERE (u.task_id IS NULL AND u.created_at < ?)
            OR (u.task_id IS NOT NULL AND t.id IS NULL)
            OR t.status IN ('succeeded','failed','cancelled')`,
      )
      .all(before.toISOString()) as Row[];
    return rows.map((r) => String(r.id));
  }

  uploadsOfTask(taskId: string): string[] {
    return (this.db.prepare("SELECT id FROM uploads WHERE task_id = ?").all(taskId) as Row[]).map((r) => String(r.id));
  }

  deleteUpload(id: string): void {
    this.db.prepare("DELETE FROM uploads WHERE id = ?").run(id);
  }

  /** The chat this task came from, if any. */
  taskContext(id: string): string | null {
    const row = this.db.prepare("SELECT context FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return (row?.context as string | null) ?? null;
  }

  taskStartedAt(id: string): string | null {
    const row = this.db.prepare("SELECT started_at FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return (row?.started_at as string | null) ?? null;
  }

  tasks(
    filter: {
      active?: boolean;
      limit?: number;
      agentId?: string;
      source?: Task["source"] | Task["source"][];
      goalId?: string;
      parentTaskId?: string;
    } = {},
  ): Task[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (filter.active) clauses.push("status NOT IN ('succeeded','failed','cancelled')");
    if (filter.agentId) {
      clauses.push("agent_id = ?");
      values.push(filter.agentId);
    }
    if (filter.source) {
      const sources = Array.isArray(filter.source) ? filter.source : [filter.source];
      clauses.push(`source IN (${sources.map(() => "?").join(",")})`);
      values.push(...sources);
    }
    if (filter.goalId) {
      clauses.push("goal_id = ?");
      values.push(filter.goalId);
    }
    if (filter.parentTaskId) {
      clauses.push("parent_task_id = ?");
      values.push(filter.parentTaskId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...values, filter.limit ?? 50) as Row[];
    return rows.map(toTask);
  }

  /** Tasks the runner has to drive: started and not finished. */
  inFlightTasks(): Task[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM tasks WHERE status IN ('starting','running','waiting_for_approval','waiting_for_answer','waiting_for_agents') ORDER BY created_at",
        )
        .all() as Row[]
    ).map(toTask);
  }

  /** Tasks waiting for this agent. */
  queuedCount(agentId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE agent_id = ? AND status = 'queued'").get(agentId) as Row;
    return Number(row.n);
  }

  /** How many tasks are being worked on, all agents together. */
  inFlightCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('starting','running','waiting_for_approval')")
      .get() as Row;
    return Number(row.n);
  }

  nextQueued(agentId: string): Task | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE agent_id = ? AND status = 'queued' ORDER BY created_at LIMIT 1")
      .get(agentId) as Row | undefined;
    return row ? toTask(row) : null;
  }

  /** How many tasks are being worked on on this computer. */
  computerLoad(computerId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM tasks WHERE computer_id = ? AND status IN ('starting','running','waiting_for_approval')",
      )
      .get(computerId) as Row;
    return Number(row.n);
  }

  /** Hands a job no worker has claimed yet to another computer. */
  moveJob(jobId: string, computerId: string): void {
    this.db
      .prepare("UPDATE jobs SET agent_id = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(computerId, now(), jobId);
  }

  /** The computer that runs the task's operations from now on. */
  setTaskComputer(taskId: string, computerId: string): void {
    this.db.prepare("UPDATE tasks SET computer_id = ? WHERE id = ?").run(computerId, taskId);
  }

  agentBusy(agentId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 FROM tasks WHERE agent_id = ? AND status IN ('starting','running','waiting_for_approval') LIMIT 1",
      )
      .get(agentId);
    return row !== undefined;
  }

  setTaskStatus(id: string, status: TaskStatus): void {
    const row = this.db
      .prepare("SELECT status, inactive_since, inactive_ms, waiting_reason FROM tasks WHERE id = ?")
      .get(id) as Row | undefined;
    if (!row) return;
    const t = now();
    const wasInactive = row.status === "paused" || row.status === "waiting_for_answer" ||
      row.status === "waiting_for_agents" || row.waiting_reason === "computer_offline";
    const isInactive = status === "paused" || status === "waiting_for_answer" || status === "waiting_for_agents";
    let inactiveMs = Number(row.inactive_ms ?? 0);
    if (wasInactive && !isInactive && row.inactive_since) {
      inactiveMs += Math.max(0, Date.parse(t) - Date.parse(String(row.inactive_since)));
    }
    const inactiveSince = isInactive ? (wasInactive ? (row.inactive_since ?? t) : t) : null;
    const startedAt = status === "starting" ? t : null;
    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?, updated_at = ?, started_at = COALESCE(started_at, ?),
             inactive_ms = ?, inactive_since = ?,
             waiting_reason = CASE WHEN waiting_reason = 'computer_offline' THEN NULL ELSE waiting_reason END
         WHERE id = ?`,
      )
      .run(status, t, startedAt, inactiveMs, inactiveSince, id);
  }

  /**
   * A running task whose pending operation waits for an offline computer.
   * That time is not active time, like a pause. Idempotent.
   */
  setWaitingForComputer(id: string, waiting: boolean): void {
    const row = this.db
      .prepare("SELECT status, waiting_reason, inactive_ms, inactive_since FROM tasks WHERE id = ?")
      .get(id) as Row | undefined;
    if (!row || row.status !== "running") return;
    const was = row.waiting_reason === "computer_offline";
    if (was === waiting) return;
    const t = now();
    let inactiveMs = Number(row.inactive_ms ?? 0);
    if (was && row.inactive_since) inactiveMs += Math.max(0, Date.parse(t) - Date.parse(String(row.inactive_since)));
    this.db
      .prepare("UPDATE tasks SET waiting_reason = ?, inactive_ms = ?, inactive_since = ?, updated_at = ? WHERE id = ?")
      .run(waiting ? "computer_offline" : null, inactiveMs, waiting ? t : null, t, id);
  }

  setWaitingReason(id: string, reason: Task["waitingReason"]): void {
    const row = this.db
      .prepare("SELECT status, started_at, inactive_ms, inactive_since FROM tasks WHERE id = ?")
      .get(id) as Row | undefined;
    if (!row) return;
    const t = now();
    let inactiveMs = Number(row.inactive_ms ?? 0);
    let inactiveSince = row.inactive_since ?? null;
    const waitingAfterStart = row.status === "queued" && row.started_at != null;
    if (reason && waitingAfterStart && !inactiveSince) inactiveSince = t;
    if (!reason && waitingAfterStart && inactiveSince) {
      inactiveMs += Math.max(0, Date.parse(t) - Date.parse(String(inactiveSince)));
      inactiveSince = null;
    }
    this.db
      .prepare(
        `UPDATE tasks
         SET waiting_reason = ?, inactive_ms = ?, inactive_since = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(reason, inactiveMs, inactiveSince, t, id);
  }

  requestPause(id: string, byAgent: boolean): void {
    const row = this.db
      .prepare("SELECT pause_requested, paused_by_agent FROM tasks WHERE id = ?")
      .get(id) as Row | undefined;
    const userAlreadyRequested =
      Number(row?.pause_requested ?? 0) === 1 && Number(row?.paused_by_agent ?? 0) === 0;
    this.db
      .prepare("UPDATE tasks SET pause_requested = 1, paused_by_agent = ?, updated_at = ? WHERE id = ?")
      .run(byAgent && !userAlreadyRequested ? 1 : 0, now(), id);
  }

  clearPauseRequest(id: string): void {
    this.db
      .prepare("UPDATE tasks SET pause_requested = 0, paused_by_agent = 0, updated_at = ? WHERE id = ?")
      .run(now(), id);
  }

  pauseTask(id: string, from: TaskStatus, byAgent: boolean): void {
    this.db
      .prepare(
        `UPDATE tasks
         SET paused_from_status = ?, paused_by_agent = ?, pause_requested = 0,
             waiting_reason = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(from, byAgent ? 1 : 0, now(), id);
    this.setTaskStatus(id, "paused");
    // Approval wait already excludes this interval. If it resolves while the
    // task remains paused, inactivity starts at that boundary instead.
    if (from === "waiting_for_approval") {
      this.db.prepare("UPDATE tasks SET inactive_since = NULL WHERE id = ?").run(id);
    }
  }

  resumeTask(id: string): TaskStatus {
    const row = this.db.prepare("SELECT question, paused_from_status FROM tasks WHERE id = ?").get(id) as Row;
    const restore =
      row.question != null
        ? "waiting_for_answer"
        : row.paused_from_status === "waiting_for_agents"
          ? "waiting_for_agents"
          : "queued";
    this.db
      .prepare(
        "UPDATE tasks SET pause_requested = 0, paused_by_agent = 0, paused_from_status = NULL, waiting_reason = NULL WHERE id = ?",
      )
      .run(id);
    this.setTaskStatus(id, restore);
    return restore;
  }

  pauseRequested(id: string): boolean {
    const row = this.db.prepare("SELECT pause_requested FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return Number(row?.pause_requested ?? 0) === 1;
  }

  pausedByAgent(id: string): boolean {
    const row = this.db.prepare("SELECT paused_by_agent FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return Number(row?.paused_by_agent ?? 0) === 1;
  }

  pausedFromStatus(id: string): TaskStatus | null {
    const row = this.db.prepare("SELECT paused_from_status FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return (row?.paused_from_status as TaskStatus | null) ?? null;
  }

  startTaskInactivity(id: string): void {
    this.db
      .prepare("UPDATE tasks SET inactive_since = COALESCE(inactive_since, ?), updated_at = ? WHERE id = ?")
      .run(now(), now(), id);
  }

  activeTasksForAgent(agentId: string): Task[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM tasks
           WHERE agent_id = ? AND status NOT IN ('succeeded','failed','cancelled')
           ORDER BY created_at`,
        )
        .all(agentId) as Row[]
    ).map(toTask);
  }

  childTasks(parentTaskId: string): Task[] {
    return (this.db
      .prepare("SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at")
      .all(parentTaskId) as Row[]).map(toTask);
  }

  tasksWithPendingQuestions(): Task[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM tasks
           WHERE question IS NOT NULL AND status NOT IN ('succeeded','failed','cancelled')
           ORDER BY question_asked_at`,
        )
        .all() as Row[]
    ).map(toTask);
  }

  setQuestion(id: string, question: TaskQuestion): void {
    const t = now();
    this.db
      .prepare(
        `UPDATE tasks
         SET question = ?, question_count = question_count + 1, question_asked_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(json(question), t, t, id);
    this.setTaskStatus(id, "waiting_for_answer");
  }

  questionCount(id: string): number {
    const row = this.db.prepare("SELECT question_count FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return Number(row?.question_count ?? 0);
  }

  questionAskedAt(id: string): string | null {
    const row = this.db.prepare("SELECT question_asked_at FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return (row?.question_asked_at as string | null) ?? null;
  }

  answerQuestion(id: string, answer: string): TaskQuestion | null {
    return this.tx(() => {
      const row = this.db.prepare("SELECT question, question_asked_at, answers FROM tasks WHERE id = ?").get(id) as Row | undefined;
      if (!row?.question) return null;
      const question = parse<TaskQuestion>(row.question);
      const answers = parse<AnswerRow[]>(row.answers ?? "[]");
      const at = now();
      answers.push({ question, answer, askedAt: (row.question_asked_at as string | null) ?? at, answeredAt: at });
      this.db
        .prepare("UPDATE tasks SET question = NULL, question_asked_at = NULL, answers = ?, updated_at = ? WHERE id = ?")
        .run(json(answers), at, id);
      return question;
    });
  }

  taskAnswers(id: string): AnswerRow[] {
    const row = this.db.prepare("SELECT answers FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return row ? parse<AnswerRow[]>(row.answers ?? "[]") : [];
  }

  /**
   * Time nothing ran at all (the PC asleep) comes off no task's budget. Tasks
   * already waiting for someone or something count that wait themselves.
   */
  addInactiveTime(ms: number): void {
    this.db
      .prepare(
        "UPDATE tasks SET inactive_ms = COALESCE(inactive_ms, 0) + ? WHERE status IN ('starting','running') AND inactive_since IS NULL",
      )
      .run(Math.round(ms));
  }

  taskInactiveMs(id: string, at = Date.now()): number {
    const row = this.db
      .prepare("SELECT inactive_ms, inactive_since FROM tasks WHERE id = ?")
      .get(id) as Row | undefined;
    if (!row) return 0;
    return Number(row.inactive_ms ?? 0) +
      (row.inactive_since ? Math.max(0, at - Date.parse(String(row.inactive_since))) : 0);
  }

  finishTask(
    id: string,
    status: "succeeded" | "failed" | "cancelled",
    detail: { result?: { summary: string; artifacts: string[] }; error?: { reason: FailureReason; message: string } },
  ): void {
    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?, result = ?, error = ?, question = NULL, question_asked_at = NULL,
             waiting_reason = NULL, inactive_since = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(status, detail.result ? json(detail.result) : null, detail.error ? json(detail.error) : null, now(), id);
  }

  requestCancel(id: string): boolean {
    const r = this.db
      .prepare(
        "UPDATE tasks SET cancel_requested = 1, updated_at = ? WHERE id = ? AND status NOT IN ('succeeded','failed','cancelled')",
      )
      .run(now(), id);
    return Number(r.changes) > 0;
  }

  // ── Steps ─────────────────────────────────────────────────────────────────

  addStep(s: { taskId: string; note: string; op: OpName; args: Record<string, unknown> }): Step {
    return this.tx(() => {
      const row = this.db.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM steps WHERE task_id = ?").get(s.taskId) as Row;
      const n = Number(row.n) + 1;
      this.db
        .prepare("INSERT INTO steps (task_id, n, note, op, args, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(s.taskId, n, s.note, s.op, json(s.args), now());
      this.db.prepare("UPDATE tasks SET steps = ?, updated_at = ? WHERE id = ?").run(n, now(), s.taskId);
      return this.step(s.taskId, n)!;
    });
  }

  step(taskId: string, n: number): Step | null {
    const row = this.db.prepare("SELECT * FROM steps WHERE task_id = ? AND n = ?").get(taskId, n) as Row | undefined;
    return row ? toStep(row) : null;
  }

  steps(taskId: string): Step[] {
    return (this.db.prepare("SELECT * FROM steps WHERE task_id = ? ORDER BY n").all(taskId) as Row[]).map(toStep);
  }

  lastStep(taskId: string): Step | null {
    const row = this.db.prepare("SELECT * FROM steps WHERE task_id = ? ORDER BY n DESC LIMIT 1").get(taskId) as
      | Row
      | undefined;
    return row ? toStep(row) : null;
  }

  setStepApproval(taskId: string, n: number, approvalId: string): void {
    this.db.prepare("UPDATE steps SET approval_id = ? WHERE task_id = ? AND n = ?").run(approvalId, taskId, n);
  }

  setStepJob(taskId: string, n: number, jobId: string): void {
    this.db.prepare("UPDATE steps SET job_id = ? WHERE task_id = ? AND n = ?").run(jobId, taskId, n);
  }

  setStepOutcome(taskId: string, n: number, outcome: JobOutcome): void {
    this.db.prepare("UPDATE steps SET outcome = ? WHERE task_id = ? AND n = ?").run(json(outcome), taskId, n);
  }

  setStepManagementState(taskId: string, n: number, state: Record<string, unknown>): void {
    this.db.prepare("UPDATE steps SET management_state = ? WHERE task_id = ? AND n = ?").run(json(state), taskId, n);
  }

  // ── Jobs ──────────────────────────────────────────────────────────────────

  createJob(j: { taskId: string; agentId: string; op: WorkerOpName; args: Record<string, unknown>; deadlineMs: number }): JobRow {
    const id = randomUUID();
    const t = now();
    this.db
      .prepare(
        `INSERT INTO jobs (id, task_id, agent_id, op, args, status, deadline_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(id, j.taskId, j.agentId, j.op, json(j.args), j.deadlineMs, t, t);
    return this.job(id)!;
  }

  job(id: string): JobRow | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Row | undefined;
    return row ? toJob(row) : null;
  }

  /** Hands the oldest queued job to a worker, under a lease. */
  claimJob(agentId: string, leaseMs: number): JobRow | null {
    return this.tx(() => {
      const row = this.db
        .prepare("SELECT id FROM jobs WHERE agent_id = ? AND status = 'queued' ORDER BY created_at LIMIT 1")
        .get(agentId) as Row | undefined;
      if (!row) return null;
      const t = Date.now();
      this.db
        .prepare(
          "UPDATE jobs SET status = 'claimed', attempts = attempts + 1, claimed_at = ?, lease_until = ?, updated_at = ? WHERE id = ?",
        )
        .run(t, t + leaseMs, now(), String(row.id));
      return this.job(String(row.id));
    });
  }

  /** Renews the leases of the jobs a worker says it is running; returns the ones to cancel. */
  renewLeases(agentId: string, jobIds: string[], leaseMs: number): string[] {
    const cancel: string[] = [];
    for (const id of jobIds) {
      const job = this.job(id);
      if (!job || job.agentId !== agentId) continue;
      if (job.status !== "claimed" || job.cancelRequested) {
        cancel.push(id);
        continue;
      }
      this.db.prepare("UPDATE jobs SET lease_until = ? WHERE id = ?").run(Date.now() + leaseMs, id);
    }
    return cancel;
  }

  /** Records a job's end. False when it had already ended (a duplicate report). */
  finishJob(id: string, outcome: JobOutcome): boolean {
    const status: JobStatus = outcome.status;
    const r = this.db
      .prepare(
        "UPDATE jobs SET status = ?, outcome = ?, lease_until = NULL, updated_at = ? WHERE id = ? AND status IN ('queued','claimed')",
      )
      .run(status, json(outcome), now(), id);
    return Number(r.changes) > 0;
  }

  requeueJob(id: string): void {
    this.db
      .prepare("UPDATE jobs SET status = 'queued', lease_until = NULL, claimed_at = NULL, updated_at = ? WHERE id = ?")
      .run(now(), id);
  }

  requestJobCancel(id: string): void {
    this.db.prepare("UPDATE jobs SET cancel_requested = 1, updated_at = ? WHERE id = ?").run(now(), id);
  }

  cancelRequestedJobs(agentId: string): string[] {
    return (
      this.db
        .prepare("SELECT id FROM jobs WHERE agent_id = ? AND status = 'claimed' AND cancel_requested = 1")
        .all(agentId) as Row[]
    ).map((r) => String(r.id));
  }

  /** Claimed jobs whose lease ran out: the worker stopped renewing them. */
  expiredLeases(at = Date.now()): JobRow[] {
    return (
      this.db.prepare("SELECT * FROM jobs WHERE status = 'claimed' AND lease_until < ?").all(at) as Row[]
    ).map(toJob);
  }

  // ── Approvals ─────────────────────────────────────────────────────────────

  createApproval(a: { taskId: string; agentId: string; step: number; op: OpName; target: string; reason: string }): ApprovalRow {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO approvals (id, task_id, agent_id, step, op, target, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, a.taskId, a.agentId, a.step, a.op, a.target, a.reason, now());
    return this.approval(id)!;
  }

  approval(id: string): ApprovalRow | null {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return row ? toApproval(row) : null;
  }

  pendingApprovals(agentId?: string): ApprovalRow[] {
    const rows = agentId
      ? this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND agent_id = ? ORDER BY created_at").all(agentId)
      : this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at").all();
    return (rows as Row[]).map(toApproval);
  }

  /** Settles a pending approval. False when it was already settled. */
  decideApproval(id: string, status: Exclude<ApprovalStatus, "pending">): boolean {
    const r = this.db
      .prepare("UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, now(), id);
    return Number(r.changes) > 0;
  }

  // ── Goals ─────────────────────────────────────────────────────────────────

  createGoal(input: {
    agentId: string;
    title: string;
    instructions: string;
    schedule: Schedule;
    modelProfileId?: string | null;
    nextRunAt: string | null;
  }): Goal {
    const id = randomUUID();
    const t = now();
    this.db
      .prepare(
        `INSERT INTO goals (
           id, agent_id, title, instructions, schedule, model_profile_id, status,
           next_run_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        id, input.agentId, input.title, input.instructions, json(input.schedule),
        input.modelProfileId ?? null, input.nextRunAt, t, t,
      );
    return this.goal(id)!;
  }

  goal(id: string): Goal | null {
    const row = this.db.prepare("SELECT * FROM goals WHERE id = ? AND archived = 0").get(id) as Row | undefined;
    return row ? toGoal(row) : null;
  }

  goalIncludingArchived(id: string): Goal | null {
    const row = this.db.prepare("SELECT * FROM goals WHERE id = ?").get(id) as Row | undefined;
    return row ? toGoal(row) : null;
  }

  goals(agentId?: string): Goal[] {
    const rows = agentId
      ? this.db.prepare("SELECT * FROM goals WHERE archived = 0 AND agent_id = ? ORDER BY created_at DESC").all(agentId)
      : this.db.prepare("SELECT * FROM goals WHERE archived = 0 ORDER BY created_at DESC").all();
    return (rows as Row[]).map(toGoal);
  }

  updateGoal(
    id: string,
    patch: Partial<Pick<Goal, "title" | "instructions" | "schedule" | "modelProfileId" | "status" | "nextRunAt">>,
  ): Goal | null {
    const fields: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (name: string, value: SQLInputValue) => {
      fields.push(`${name} = ?`);
      values.push(value);
    };
    if (patch.title !== undefined) add("title", patch.title);
    if (patch.instructions !== undefined) add("instructions", patch.instructions);
    if (patch.schedule !== undefined) add("schedule", json(patch.schedule));
    if (patch.modelProfileId !== undefined) add("model_profile_id", patch.modelProfileId);
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.nextRunAt !== undefined) add("next_run_at", patch.nextRunAt);
    if (fields.length === 0) return this.goal(id);
    fields.push("updated_at = ?");
    values.push(now(), id);
    this.db.prepare(`UPDATE goals SET ${fields.join(", ")} WHERE id = ? AND archived = 0`).run(...values);
    return this.goal(id);
  }

  archiveGoal(id: string): boolean {
    const r = this.db
      .prepare("UPDATE goals SET archived = 1, next_run_at = NULL, updated_at = ? WHERE id = ? AND archived = 0")
      .run(now(), id);
    return Number(r.changes) > 0;
  }

  archiveGoalsForAgent(agentId: string): number {
    const result = this.db
      .prepare(
        "UPDATE goals SET archived = 1, next_run_at = NULL, updated_at = ? WHERE agent_id = ? AND archived = 0",
      )
      .run(now(), agentId);
    return Number(result.changes);
  }

  dueGoals(at = new Date()): Goal[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM goals
           WHERE archived = 0 AND status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
           ORDER BY next_run_at`,
        )
        .all(at.toISOString()) as Row[]
    ).map(toGoal);
  }

  activeGoalTask(goalId: string): Task | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE goal_id = ? AND status NOT IN ('succeeded','failed','cancelled')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(goalId) as Row | undefined;
    return row ? toTask(row) : null;
  }

  recordGoalRun(goalId: string, taskId: string, nextRunAt: string | null): void {
    const t = now();
    this.db
      .prepare(
        `UPDATE goals
         SET last_run_at = ?, last_task_id = ?, next_run_at = ?, updated_at = ?
         WHERE id = ? AND archived = 0`,
      )
      .run(t, taskId, nextRunAt, t, goalId);
  }

  completeGoalRun(goalId: string, summary: string, achieved: boolean): Goal | null {
    const t = now();
    this.db
      .prepare(
        `UPDATE goals
         SET last_summary = ?, status = CASE WHEN ? THEN 'achieved' ELSE status END,
             next_run_at = CASE WHEN ? THEN NULL ELSE next_run_at END, updated_at = ?
         WHERE id = ?`,
      )
      .run(summary, achieved ? 1 : 0, achieved ? 1 : 0, t, goalId);
    const row = this.db.prepare("SELECT * FROM goals WHERE id = ?").get(goalId) as Row | undefined;
    return row ? toGoal(row) : null;
  }

  // ── Memory ────────────────────────────────────────────────────────────────

  notes(agentId: string): Note[] {
    return (
      this.db.prepare("SELECT * FROM notes WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC").all(agentId) as Row[]
    ).map(toNote);
  }

  addNote(input: { agentId: string; text: string; source: Note["source"]; taskId?: string | null }): Note | null {
    if (input.source === "agent") {
      const duplicate = this.db
        .prepare("SELECT * FROM notes WHERE agent_id = ? AND text = ? ORDER BY created_at DESC LIMIT 1")
        .get(input.agentId, input.text) as Row | undefined;
      if (duplicate) return toNote(duplicate);
    }
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO notes (id, agent_id, text, source, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, input.agentId, input.text, input.source, input.taskId ?? null, now());
    const count = Number(
      (this.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE agent_id = ?").get(input.agentId) as Row).n,
    );
    if (count > 50) {
      const excess = count - 50;
      this.db
        .prepare(
          `DELETE FROM notes WHERE id IN (
             SELECT id FROM notes WHERE agent_id = ?
             ORDER BY CASE WHEN source = 'agent' THEN 0 ELSE 1 END, created_at, rowid
             LIMIT ?
           )`,
        )
        .run(input.agentId, excess);
    }
    const kept = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as Row | undefined;
    return kept ? toNote(kept) : null;
  }

  deleteNote(agentId: string, noteId: string): boolean {
    const r = this.db.prepare("DELETE FROM notes WHERE id = ? AND agent_id = ?").run(noteId, agentId);
    return Number(r.changes) > 0;
  }

  // ── Skills ────────────────────────────────────────────────────────────────

  skills(): Skill[] {
    return (this.db.prepare("SELECT * FROM skills ORDER BY name COLLATE NOCASE").all() as Row[]).map(toSkill);
  }

  skill(id: string): Skill | null {
    const row = this.db.prepare("SELECT * FROM skills WHERE id = ?").get(id) as Row | undefined;
    return row ? toSkill(row) : null;
  }

  /** By name, whatever its case. */
  skillByName(name: string): Skill | null {
    const row = this.db.prepare("SELECT * FROM skills WHERE name = ? COLLATE NOCASE").get(name.trim()) as Row | undefined;
    return row ? toSkill(row) : null;
  }

  /** The skills this agent may use: the ones for every agent, and the ones naming it. */
  skillsFor(agentId: string): Skill[] {
    return this.skills().filter((skill) => skill.agentIds.length === 0 || skill.agentIds.includes(agentId));
  }

  createSkill(input: {
    name: string;
    description: string;
    instructions: string;
    agentIds?: readonly string[];
    source: Skill["source"];
    createdBy?: string | null;
  }): Skill {
    const name = input.name.trim();
    if (this.skillByName(name)) throw new LibraryError(`a skill named "${name}" already exists`);
    const count = Number((this.db.prepare("SELECT COUNT(*) AS n FROM skills").get() as Row).n);
    if (count >= MAX_SKILLS) throw new LibraryError(`the library holds at most ${MAX_SKILLS} skills`);
    const id = randomUUID();
    const t = now();
    this.db
      .prepare(
        `INSERT INTO skills (id, name, description, instructions, agent_ids, source, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, input.description.trim(), input.instructions.trim(), JSON.stringify(uniqueIds(input.agentIds)), input.source, input.createdBy ?? null, t, t);
    return this.skill(id)!;
  }

  updateSkill(id: string, changes: { name?: string; description?: string; instructions?: string; agentIds?: readonly string[] }): Skill | null {
    const skill = this.skill(id);
    if (!skill) return null;
    const name = changes.name?.trim() ?? skill.name;
    const other = this.skillByName(name);
    if (other && other.id !== id) throw new LibraryError(`a skill named "${name}" already exists`);
    this.db
      .prepare("UPDATE skills SET name = ?, description = ?, instructions = ?, agent_ids = ?, updated_at = ? WHERE id = ?")
      .run(
        name,
        changes.description?.trim() ?? skill.description,
        changes.instructions?.trim() ?? skill.instructions,
        JSON.stringify(changes.agentIds ? uniqueIds(changes.agentIds) : skill.agentIds),
        now(),
        id,
      );
    return this.skill(id);
  }

  deleteSkill(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM skills WHERE id = ?").run(id).changes) > 0;
  }

  // ── What the agents know about the user ──────────────────────────────────

  /** Proposed first (they wait for the user), then kept; newest first within each. */
  facts(): ProfileFact[] {
    return (
      this.db
        .prepare("SELECT * FROM profile_facts ORDER BY CASE status WHEN 'proposed' THEN 0 ELSE 1 END, created_at DESC, rowid DESC")
        .all() as Row[]
    ).map(toFact);
  }

  /** What goes into every agent's prompt, oldest first. */
  keptFacts(): ProfileFact[] {
    return (this.db.prepare("SELECT * FROM profile_facts WHERE status = 'kept' ORDER BY created_at, rowid").all() as Row[]).map(toFact);
  }

  fact(id: string): ProfileFact | null {
    const row = this.db.prepare("SELECT * FROM profile_facts WHERE id = ?").get(id) as Row | undefined;
    return row ? toFact(row) : null;
  }

  /**
   * The user's fact is kept at once; an agent's waits for the user. The same
   * text (whatever its case) is not added twice. An agent's proposals past
   * the limit push out its oldest; the user's past the limit are refused.
   */
  addFact(input: { text: string; source: ProfileFact["source"]; agentId?: string | null; taskId?: string | null }): ProfileFact {
    const text = input.text.trim();
    const same = this.db.prepare("SELECT * FROM profile_facts WHERE lower(text) = lower(?) LIMIT 1").get(text) as Row | undefined;
    if (same) {
      if (input.source === "user" && same.status === "proposed") return this.keepFact(String(same.id))!;
      return toFact(same);
    }
    const status: ProfileFact["status"] = input.source === "user" ? "kept" : "proposed";
    if (status === "kept" && this.countFacts("kept") >= MAX_KEPT_FACTS) {
      throw new LibraryError(`at most ${MAX_KEPT_FACTS} facts are kept; remove one first`);
    }
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO profile_facts (id, text, status, source, agent_id, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, text, status, input.source, input.agentId ?? null, input.taskId ?? null, now());
    const excess = this.countFacts("proposed") - MAX_PROPOSED_FACTS;
    if (excess > 0) {
      this.db
        .prepare("DELETE FROM profile_facts WHERE id IN (SELECT id FROM profile_facts WHERE status = 'proposed' ORDER BY created_at, rowid LIMIT ?)")
        .run(excess);
    }
    // The newest proposal is never the one pushed out.
    return this.fact(id)!;
  }

  /** The user keeps a proposed fact. */
  keepFact(id: string): ProfileFact | null {
    const fact = this.fact(id);
    if (!fact) return null;
    if (fact.status === "kept") return fact;
    if (this.countFacts("kept") >= MAX_KEPT_FACTS) throw new LibraryError(`at most ${MAX_KEPT_FACTS} facts are kept; remove one first`);
    this.db.prepare("UPDATE profile_facts SET status = 'kept' WHERE id = ?").run(id);
    return this.fact(id);
  }

  deleteFact(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM profile_facts WHERE id = ?").run(id).changes) > 0;
  }

  private countFacts(status: ProfileFact["status"]): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM profile_facts WHERE status = ?").get(status) as Row).n);
  }

  // ── Events ────────────────────────────────────────────────────────────────

  /** Appends an event; the per-task sequence is assigned in the same transaction. */
  appendEvent(e: { taskId: string | null; agentId: string; type: string; payload: Record<string, unknown> }): EventRow {
    return this.tx(() => {
      let sequence: number | null = null;
      if (e.taskId) {
        const row = this.db
          .prepare("SELECT COALESCE(MAX(sequence), 0) AS s FROM events WHERE task_id = ?")
          .get(e.taskId) as Row;
        sequence = Number(row.s) + 1;
      }
      const id = randomUUID();
      const r = this.db
        .prepare("INSERT INTO events (id, task_id, agent_id, sequence, type, timestamp, payload) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, e.taskId, e.agentId, sequence, e.type, now(), json(e.payload));
      return this.eventBySeq(Number(r.lastInsertRowid))!;
    });
  }

  eventBySeq(seq: number): EventRow | null {
    const row = this.db.prepare("SELECT * FROM events WHERE seq = ?").get(seq) as Row | undefined;
    return row ? toEvent(row) : null;
  }

  eventsAfter(seq: number, filter: { taskId?: string; limit?: number } = {}): EventRow[] {
    const limit = filter.limit ?? 500;
    const rows = filter.taskId
      ? this.db.prepare("SELECT * FROM events WHERE seq > ? AND task_id = ? ORDER BY seq LIMIT ?").all(seq, filter.taskId, limit)
      : this.db.prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?").all(seq, limit);
    return (rows as Row[]).map(toEvent);
  }

  // ── Retention ─────────────────────────────────────────────────────────────

  /**
   * Removes finished tasks last changed before `before`, with everything they
   * own, and agent-level events as old. Never touches a task still in flight.
   * Returns how many tasks went.
   */
  pruneBefore(before: Date): number {
    const cutoff = before.toISOString();
    return this.tx(() => {
      const old = `SELECT id FROM tasks WHERE status IN ('succeeded','failed','cancelled') AND updated_at < ?`;
      for (const table of ["events", "approvals", "jobs", "steps"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE task_id IN (${old})`).run(cutoff);
      }
      this.db.prepare("DELETE FROM events WHERE task_id IS NULL AND timestamp < ?").run(cutoff);
      return Number(this.db.prepare(`DELETE FROM tasks WHERE id IN (${old})`).run(cutoff).changes);
    });
  }

  artifacts(taskId: string): string[] {
    const rows = this.db
      .prepare("SELECT payload FROM events WHERE task_id = ? AND type = 'artifact.created' ORDER BY seq")
      .all(taskId) as Row[];
    return [...new Set(rows.map((r) => String(parse<{ path: string }>(r.payload).path)))];
  }
}

function toAgent(r: Row, usage: Agent["usage"], computer: ComputerRow | null, status: Agent["status"]): Agent {
  return {
    id: String(r.id),
    name: String(r.custom_name ?? r.name),
    vmId: computer?.vmId ?? String(r.vm_id),
    kind: String(r.kind ?? "coworker") as Agent["kind"],
    role: (r.role as string | null) ?? null,
    outfit: (r.outfit as AgentOutfit | null) ?? null,
    teamId: (r.team_id as string | null) ?? null,
    order: Number(r.sort_order ?? 0),
    computerId: String(r.computer_id ?? r.id),
    createdBy: String(r.created_by ?? "system") as Agent["createdBy"],
    persona: (r.persona as string | null) ?? null,
    status,
    paused: Number(r.paused ?? 0) === 1,
    ruleLevel: Number(r.rule_level ?? DEFAULT_RULE_LEVEL) as RuleLevel,
    githubAllowed: Number(r.github_allowed ?? 0) === 1,
    limits: {
      tasksPerDay: Number(r.tasks_per_day ?? 30),
      stepsPerDay: Number(r.steps_per_day ?? 300),
    },
    usage,
    color: (r.color as string | null) ?? null,
    modelProfileId: String(r.model_profile_id),
    lastSeenAt: computer?.lastSeenAt ?? (r.last_seen_at as string | null) ?? null,
    health: computer?.health ?? parseOrNull(r.health),
  };
}

function toTeam(r: Row): Team {
  return {
    id: String(r.id),
    name: String(r.name),
    order: Number(r.sort_order),
    createdAt: String(r.created_at),
  };
}

function toTask(r: Row): Task {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    prompt: String(r.prompt),
    status: String(r.status) as TaskStatus,
    source: String(r.source ?? "user") as Task["source"],
    parentTaskId: (r.parent_task_id as string | null) ?? null,
    goalId: (r.goal_id as string | null) ?? null,
    question: parseOrNull(r.question),
    answers: parse<AnswerRow[]>(r.answers ?? "[]"),
    waitingReason: (r.waiting_reason as Task["waitingReason"]) ?? null,
    computerId: (r.computer_id as string | null) ?? null,
    attachments: parse<StoredAttachment[]>(r.attachments ?? "[]").map(({ kind, name, path, bytes, url }) => ({
      kind,
      name,
      path,
      bytes,
      url,
    })),
    modelProfileId: String(r.model_profile_id),
    workspace: String(r.workspace),
    budget: parse<Budget>(r.budget),
    steps: Number(r.steps),
    result: parseOrNull(r.result),
    error: parseOrNull(r.error),
    cancelRequested: Number(r.cancel_requested) === 1,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toGoal(r: Row): Goal {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    title: String(r.title),
    instructions: String(r.instructions),
    schedule: parse<Schedule>(r.schedule),
    modelProfileId: (r.model_profile_id as string | null) ?? null,
    status: String(r.status) as Goal["status"],
    nextRunAt: (r.next_run_at as string | null) ?? null,
    lastRunAt: (r.last_run_at as string | null) ?? null,
    lastTaskId: (r.last_task_id as string | null) ?? null,
    lastSummary: (r.last_summary as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toSkill(r: Row): Skill {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description),
    instructions: String(r.instructions),
    agentIds: parse<string[]>(r.agent_ids ?? "[]"),
    source: String(r.source) as Skill["source"],
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toFact(r: Row): ProfileFact {
  return {
    id: String(r.id),
    text: String(r.text),
    status: String(r.status) as ProfileFact["status"],
    source: String(r.source) as ProfileFact["source"],
    agentId: (r.agent_id as string | null) ?? null,
    taskId: (r.task_id as string | null) ?? null,
    createdAt: String(r.created_at),
  };
}

/** Each agent once, in the order given. */
function uniqueIds(ids: readonly string[] | undefined): string[] {
  return [...new Set(ids ?? [])];
}

function toNote(r: Row): Note {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    text: String(r.text),
    source: String(r.source) as Note["source"],
    taskId: (r.task_id as string | null) ?? null,
    createdAt: String(r.created_at),
  };
}

function toStep(r: Row): Step {
  return {
    taskId: String(r.task_id),
    n: Number(r.n),
    note: String(r.note),
    op: String(r.op) as OpName,
    args: parse(r.args),
    approvalId: (r.approval_id as string | null) ?? null,
    jobId: (r.job_id as string | null) ?? null,
    outcome: parseOrNull(r.outcome),
    managementState: parseOrNull(r.management_state),
  };
}

function toJob(r: Row): JobRow {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    agentId: String(r.agent_id),
    op: String(r.op) as WorkerOpName,
    args: parse(r.args),
    status: String(r.status) as JobStatus,
    attempts: Number(r.attempts),
    deadlineMs: Number(r.deadline_ms),
    leaseUntil: r.lease_until == null ? null : Number(r.lease_until),
    claimedAt: r.claimed_at == null ? null : Number(r.claimed_at),
    cancelRequested: Number(r.cancel_requested) === 1,
    outcome: parseOrNull(r.outcome),
  };
}

function toApproval(r: Row): ApprovalRow {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    agentId: String(r.agent_id),
    step: Number(r.step),
    op: String(r.op) as OpName,
    target: String(r.target),
    reason: String(r.reason),
    status: String(r.status) as ApprovalStatus,
    createdAt: String(r.created_at),
  };
}

function toEvent(r: Row): EventRow {
  return {
    seq: Number(r.seq),
    id: String(r.id),
    taskId: (r.task_id as string | null) ?? null,
    agentId: String(r.agent_id),
    sequence: r.sequence == null ? null : Number(r.sequence),
    type: String(r.type),
    timestamp: String(r.timestamp),
    payload: parse(r.payload),
  };
}
