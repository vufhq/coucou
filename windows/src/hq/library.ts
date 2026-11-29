// vufh HQ: what every agent shares.
// - Skills: ways of working the agents read before a task that fits. The user
//   writes, edits and deletes them here, and says which agents use each; an
//   agent that wants to save one asks first (an approval card).
// - About you: what the agents know about the user. What the user keeps here
//   goes into every agent's prompt; what an agent noticed waits here for Keep
//   or Dismiss, and the sidebar's entry shows a dot while something waits.
// Both fetch when they open, then again (debounced) on the backend's
// skills.updated / profile.updated events while they show. The profile is also
// read once at start and on those events, for the sidebar's dot: no polling.

import { onEvent } from "../core/bridge";
import { OrchestratorBridge, type OrchAgent, type OrchEvent, type OrchSkill, type ProfileFact } from "../core/orchestrator";
import { t, tl } from "../i18n/i18n";
import { HUB_ICONS } from "../hub/ui";
import { clear, h, svg } from "../views/dom";
import { originLine, skillScope } from "./library-model";
import type { HqStore } from "./types";

const REFETCH_MS = 300;
const reason = (err: unknown) => String(err).replace(/^Error:\s*/, "");

// ── The profile, shared by the About you view and the sidebar's dot ──────────

export interface ProfileWatch {
  facts(): ProfileFact[] | null;
  error(): string;
  /** Facts an agent proposed that wait for the user. */
  waiting(): number;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
  start(): void;
}

export function createProfileWatch(): ProfileWatch {
  let facts: ProfileFact[] | null = null;
  let error = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((fn) => fn());

  async function refresh() {
    try {
      facts = (await OrchestratorBridge.profile()).facts ?? [];
      error = "";
    } catch (err) {
      error = reason(err);
    }
    notify();
  }

  return {
    facts: () => facts,
    error: () => error,
    waiting: () => (facts ?? []).filter((f) => f.status === "proposed").length,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    start() {
      void onEvent<OrchEvent>("orchestrator-event", (e) => {
        if (e.type !== "profile.updated") return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          void refresh();
        }, REFETCH_MS);
      });
      void refresh();
    },
  };
}

// ── Shared bits ───────────────────────────────────────────────────────────────

function iconButton(icon: SVGSVGElement, label: string, onClick: () => void): HTMLButtonElement {
  const b = h("button", { class: "hq-icon-btn hq-pnl-icon small ghost", title: label, "aria-label": label }, icon);
  b.addEventListener("click", onClick);
  return b;
}

function header(title: ReturnType<typeof tl>, intro: ReturnType<typeof tl>, action?: HTMLElement): HTMLElement[] {
  const head = h("header", { class: "hq-act-header" }, h("h1", { class: "hq-act-title", text: title }));
  if (action) head.append(h("span", { class: "hq-lib-spacer" }), action);
  return [head, h("p", { class: "hq-lib-intro", text: intro })];
}

// ── Skills ────────────────────────────────────────────────────────────────────

interface SkillDraft {
  /** The skill being edited; null for a new one. */
  id: string | null;
  name: string;
  description: string;
  instructions: string;
  everyone: boolean;
  agentIds: string[];
}

const draftOf = (skill: OrchSkill | null): SkillDraft => ({
  id: skill?.id ?? null,
  name: skill?.name ?? "",
  description: skill?.description ?? "",
  instructions: skill?.instructions ?? "",
  everyone: !skill || skill.agentIds.length === 0,
  agentIds: [...(skill?.agentIds ?? [])],
});

export function mountSkills(root: HTMLElement, store: HqStore): void {
  let skills: OrchSkill[] | null = null;
  let error = "";
  let draft: SkillDraft | null = null;
  /** The form was just opened: its name box takes the focus once. */
  let focusForm = false;
  let open = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const add = h("button", { class: "hq-pnl-btn accent", text: `+ ${t("New skill")}` });
  add.addEventListener("click", () => {
    draft = draftOf(null);
    focusForm = true;
    render();
  });
  const body = h("div", { class: "hq-lib-body" });
  const scroller = h("div", { class: "hq-act-list hq-scroll" }, body);
  root.append(
    ...header(tl("Skills"), tl("Ways of working your agents follow when a task fits. An agent may offer to save one; you approve each."), add),
    scroller,
  );

  function render() {
    // A form being typed in, or a list being picked from, is never pulled away by a refetch.
    const focused = document.activeElement;
    if (draft && focused && body.contains(focused) && focused.matches("input, textarea, select")) return;
    clear(body);
    const agents = store.snapshot().agents;
    if (error && !skills) body.append(h("div", { class: "hq-pnl-error", role: "status", text: error }));
    else if (!skills) body.append(h("div", { class: "hq-act-note", text: t("Loading…") }));
    if (draft && draft.id === null) body.append(skillForm(draft, agents));
    if (skills) {
      if (error) body.append(h("div", { class: "hq-pnl-error", role: "status", text: error }));
      if (!skills.length && !draft) {
        body.append(h("div", { class: "hq-act-note", text: t("No skill yet. Write one here, or show an agent how you like something done: it will offer to save it as a skill.") }));
      }
      for (const skill of skills) body.append(draft?.id === skill.id ? skillForm(draft, agents) : skillCard(skill, agents));
    }
  }

  function skillCard(skill: OrchSkill, agents: OrchAgent[]): HTMLElement {
    const edit = h("button", { class: "hq-pnl-btn", text: t("Edit") });
    edit.addEventListener("click", () => {
      draft = draftOf(skill);
      focusForm = true;
      render();
    });
    return h("div", { class: "hq-pnl-card hq-lib-card" },
      h("div", { class: "hq-lib-card-top" },
        h("div", { class: "hq-lib-card-text" },
          h("div", { class: "hq-lib-name", text: skill.name }),
          h("div", { class: "hq-pnl-note-meta", text: skill.description }),
        ),
        edit,
      ),
      h("div", { class: "hq-lib-instructions", text: skill.instructions }),
      h("div", { class: "hq-pnl-note-meta", text: `${skillScope(skill, agents)} · ${originLine(skill, agents)}` }),
    );
  }

  function skillForm(d: SkillDraft, agents: OrchAgent[]): HTMLElement {
    const note = h("div", { class: "hq-pnl-error", role: "status" });
    const name = h("input", { class: "hq-pnl-input", placeholder: t("Skill name"), "aria-label": t("Skill name"), maxlength: "60" }) as HTMLInputElement;
    name.value = d.name;
    name.addEventListener("input", () => (d.name = name.value));
    const description = h("input", {
      class: "hq-pnl-input",
      placeholder: t("When should agents use it?"),
      "aria-label": t("When should agents use it?"),
      maxlength: "200",
    }) as HTMLInputElement;
    description.value = d.description;
    description.addEventListener("input", () => (d.description = description.value));
    const instructions = h("textarea", {
      class: "hq-pnl-input hq-pnl-textarea hq-lib-textarea",
      placeholder: t("How, step by step (Markdown)"),
      "aria-label": t("How, step by step (Markdown)"),
      maxlength: "8000",
      rows: "8",
    }) as HTMLTextAreaElement;
    instructions.value = d.instructions;
    instructions.addEventListener("input", () => (d.instructions = instructions.value));

    // Who uses it: every agent, or the ones ticked.
    const ticks = h("div", { class: "hq-lib-agents" });
    const drawTicks = () => {
      clear(ticks);
      if (d.everyone) return;
      for (const agent of agents) {
        const box = h("input", { type: "checkbox" }) as HTMLInputElement;
        box.checked = d.agentIds.includes(agent.id);
        box.addEventListener("change", () => {
          d.agentIds = box.checked ? [...d.agentIds, agent.id] : d.agentIds.filter((id) => id !== agent.id);
        });
        ticks.append(h("label", { class: "hq-lib-agent" }, box, h("span", { text: agent.name })));
      }
    };
    const scope = h("select", { class: "hq-pnl-input hq-pnl-select", "aria-label": t("Who uses it") }) as HTMLSelectElement;
    scope.append(h("option", { value: "all", text: t("Every agent") }), h("option", { value: "some", text: t("Only these agents") }));
    scope.value = d.everyone ? "all" : "some";
    scope.addEventListener("change", () => {
      d.everyone = scope.value === "all";
      drawTicks();
    });
    drawTicks();

    const save = h("button", { class: "hq-pnl-btn accent", text: t("Save") });
    save.addEventListener("click", () => {
      const fields = {
        name: d.name.trim(),
        description: d.description.trim(),
        instructions: d.instructions.trim(),
        agentIds: d.everyone ? [] : d.agentIds,
      };
      if (!fields.name) return name.focus();
      if (!fields.description) return description.focus();
      if (!fields.instructions) return instructions.focus();
      if (!d.everyone && !d.agentIds.length) {
        note.textContent = t("Choose at least one agent");
        return;
      }
      save.disabled = true;
      note.textContent = "";
      const done = d.id ? OrchestratorBridge.updateSkill(d.id, fields) : OrchestratorBridge.createSkill(fields);
      void done.then(() => {
        if (draft === d) draft = null;
        void load();
      }, (err) => {
        save.disabled = false;
        note.textContent = reason(err);
      });
    });
    const cancel = h("button", { class: "hq-pnl-btn", text: t("Cancel") });
    cancel.addEventListener("click", () => {
      draft = null;
      render();
    });
    const actions = h("div", { class: "hq-pnl-actions split" }, h("span", {}, save, cancel));
    if (d.id) {
      const id = d.id;
      const remove = iconButton(svg(HUB_ICONS.trash!, 14, { stroke: 1.8 }), t("Delete"), () => {
        remove.disabled = true;
        void OrchestratorBridge.deleteSkill(id).then(() => {
          if (draft === d) draft = null;
          void load();
        }, (err) => {
          remove.disabled = false;
          note.textContent = reason(err);
        });
      });
      actions.append(remove);
    }
    const form = h("div", { class: "hq-pnl-card hq-pnl-form" },
      name, description, instructions,
      h("div", { class: "hq-lib-scope" }, scope),
      ticks, note, actions,
    );
    form.addEventListener("keydown", (e) => {
      if (e.key === "Escape") cancel.click();
    });
    if (focusForm) {
      focusForm = false;
      queueMicrotask(() => name.focus());
    }
    return form;
  }

  async function load() {
    try {
      skills = (await OrchestratorBridge.skills()).skills ?? [];
      error = "";
    } catch (err) {
      error = reason(err);
    }
    if (open) render();
  }

  void onEvent<OrchEvent>("orchestrator-event", (e) => {
    if (e.type !== "skills.updated" || !open) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (open) void load();
    }, REFETCH_MS);
  });

  store.subscribe(() => {
    const isOpen = store.snapshot().view === "skills";
    if (isOpen && !open) {
      open = true;
      draft = null;
      void load();
      render();
    } else if (!isOpen) {
      open = false;
    } else {
      render(); // Agents' names follow the store.
    }
  });
}

// ── About you ─────────────────────────────────────────────────────────────────

export function mountProfile(root: HTMLElement, store: HqStore, profile: ProfileWatch): void {
  let open = false;
  let actionError = "";
  let typed = "";

  const input = h("input", {
    class: "hq-pnl-input hq-pnl-note-input",
    placeholder: t("Add something about you"),
    "aria-label": t("Add something about you"),
    maxlength: "300",
  }) as HTMLInputElement;
  input.addEventListener("input", () => (typed = input.value));
  const addBtn = h("button", { class: "hq-pnl-btn accent", text: t("Add") });
  const submit = () => {
    const text = input.value.trim();
    if (!text) return;
    addBtn.disabled = input.disabled = true;
    void OrchestratorBridge.addFact(text).then(() => {
      typed = input.value = "";
      actionError = "";
      return profile.refresh();
    }, (err) => {
      actionError = reason(err);
      render();
    }).finally(() => {
      addBtn.disabled = input.disabled = false;
      input.focus();
    });
  };
  addBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
  const form = h("div", { class: "hq-pnl-note-form" }, input, addBtn);

  const body = h("div", { class: "hq-lib-body" });
  const scroller = h("div", { class: "hq-act-list hq-scroll" }, body);
  root.append(...header(tl("About you"), tl("What your agents know about you. Every agent reads what you keep here, in every task.")), scroller);

  const act = (run: () => Promise<unknown>, button: HTMLButtonElement) => {
    button.disabled = true;
    void run().then(() => {
      actionError = "";
      return profile.refresh();
    }, (err) => {
      button.disabled = false;
      actionError = reason(err);
      render();
    });
  };

  function factRow(fact: ProfileFact, agents: OrchAgent[]): HTMLElement {
    const row = h("div", { class: "hq-pnl-note hq-lib-fact" },
      h("div", { class: "hq-pnl-note-text" },
        h("div", { text: fact.text }),
        h("div", { class: "hq-pnl-note-meta", text: originLine(fact, agents) }),
      ),
    );
    if (fact.status === "proposed") {
      const keep = h("button", { class: "hq-pnl-btn accent", text: t("Keep") }) as HTMLButtonElement;
      keep.addEventListener("click", () => act(() => OrchestratorBridge.keepFact(fact.id), keep));
      const dismiss = h("button", { class: "hq-pnl-btn", text: t("Dismiss") }) as HTMLButtonElement;
      dismiss.addEventListener("click", () => act(() => OrchestratorBridge.deleteFact(fact.id), dismiss));
      row.append(h("div", { class: "hq-lib-fact-actions" }, keep, dismiss));
    } else {
      const remove = iconButton(svg(HUB_ICONS.trash!, 14, { stroke: 1.8 }), t("Delete"), () => {
        act(() => OrchestratorBridge.deleteFact(fact.id), remove);
      });
      row.append(remove);
    }
    return row;
  }

  let redrawOnBlur = false;
  function render() {
    if (!open) return;
    // Don't take the box away while the user types in it: redraw once they leave it.
    if (document.activeElement === input) {
      if (!redrawOnBlur) {
        redrawOnBlur = true;
        input.addEventListener("blur", () => {
          redrawOnBlur = false;
          queueMicrotask(render);
        }, { once: true });
      }
      return;
    }
    clear(body);
    const facts = profile.facts();
    const agents = store.snapshot().agents;
    if (profile.error() && !facts) body.append(h("div", { class: "hq-pnl-error", role: "status", text: profile.error() }));
    else if (!facts) body.append(h("div", { class: "hq-act-note", text: t("Loading…") }));
    if (actionError) body.append(h("div", { class: "hq-pnl-error", role: "status", text: actionError }));
    if (facts) {
      const waiting = facts.filter((f) => f.status === "proposed");
      const kept = facts.filter((f) => f.status === "kept");
      if (waiting.length) {
        const list = h("div", { class: "hq-pnl-list" });
        for (const fact of waiting) list.append(factRow(fact, agents));
        body.append(h("section", { class: "hq-lib-section" }, h("div", { class: "hq-pnl-label", text: t("Your agents noticed") }), list));
      }
      const list = h("div", { class: "hq-pnl-list" });
      if (!kept.length) {
        list.append(h("div", { class: "hq-pnl-muted", text: t("Nothing yet. Add something about you, or let your agents notice it: you decide what they keep.") }));
      }
      for (const fact of kept) list.append(factRow(fact, agents));
      input.value = typed;
      body.append(h("section", { class: "hq-lib-section" }, h("div", { class: "hq-pnl-label", text: t("What they know") }), list, form));
    }
  }

  profile.subscribe(render);
  store.subscribe(() => {
    const isOpen = store.snapshot().view === "you";
    if (isOpen && !open) {
      open = true;
      actionError = "";
      render();
      void profile.refresh();
    } else if (!isOpen) {
      open = false;
    } else {
      render();
    }
  });
}
