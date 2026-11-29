// vufh HQ: the words Skills and About you (library.ts) put under each item.
// Pure, so tests/hq.test.mjs can check them without a window.

import type { OrchAgent, OrchSkill } from "../core/orchestrator";
import { t } from "../i18n/i18n";

type Named = Pick<OrchAgent, "id" | "name">;

const nameOf = (id: string, agents: readonly Named[]) => agents.find((a) => a.id === id)?.name ?? id;

/** Who a skill is for: "For every agent", or the names of the agents it names. */
export function skillScope(skill: Pick<OrchSkill, "agentIds">, agents: readonly Named[]): string {
  if (!skill.agentIds.length) return t("For every agent");
  return t("For {names}", { names: skill.agentIds.map((id) => nameOf(id, agents)).join(", ") });
}

/** Where a skill (no status) or a fact (a status) came from, in a few words. */
export function originLine(
  item: { source: "user" | "agent"; createdBy?: string | null; agentId?: string | null; status?: "kept" | "proposed" },
  agents: readonly Named[],
): string {
  const id = item.createdBy ?? item.agentId ?? null;
  const name = id ? nameOf(id, agents) : "";
  if (item.status === "proposed") return t("Noticed by {name}", { name });
  if (item.source === "user") return item.status ? t("Added by you") : t("Written by you");
  return item.status ? t("Kept from {name}", { name }) : t("Saved by {name}", { name });
}
