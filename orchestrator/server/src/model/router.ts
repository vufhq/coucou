// Picks the adapter for a task's model profile, with an explicit fallback
// order. Only failures that another model could fix move to the next one:
// a malformed answer or a cancellation never does.

import { ModelError, type ModelAdapter, type ModelInput, type ModelOutput, type ModelProfile } from "./adapter.ts";

export interface RoutedProfile {
  profile: ModelProfile;
  adapter: ModelAdapter;
}

const FALLS_THROUGH: ReadonlySet<string> = new Set(["rate_limited", "unavailable"]);

export class ModelRouter {
  private readonly profiles = new Map<string, RoutedProfile>();
  private readonly fallbacks = new Map<string, string[]>();
  private defaultId: string | null = null;
  private readonly log: (line: string) => void;

  /** `log` hears each model that could not answer and the one tried next. */
  constructor(log: (line: string) => void = () => {}) {
    this.log = log;
  }

  register(profile: ModelProfile, adapter: ModelAdapter, fallbacks: string[] = []): void {
    this.profiles.set(profile.id, { profile, adapter });
    this.fallbacks.set(profile.id, fallbacks);
  }

  /** Where a task goes whose model is not here any more (its key was removed): the default's own order. */
  setDefault(id: string): void {
    this.defaultId = id;
  }

  has(id: string): boolean {
    return this.profiles.has(id);
  }

  list(): (ModelProfile & { fallbacks: string[] })[] {
    return [...this.profiles.values()].map((p) => ({ ...p.profile, fallbacks: this.fallbacks.get(p.profile.id) ?? [] }));
  }

  async generate(profileId: string, input: ModelInput): Promise<ModelOutput & { profileId: string }> {
    const start = this.profiles.has(profileId) || !this.defaultId ? profileId : this.defaultId;
    const order = [start, ...(this.fallbacks.get(start) ?? [])].filter((id) => this.profiles.has(id));
    let last: unknown = new ModelError("unavailable", `unknown model profile ${profileId}`);
    for (const [i, id] of order.entries()) {
      const routed = this.profiles.get(id)!;
      try {
        return { ...(await routed.adapter.generate(input)), profileId: id };
      } catch (err) {
        last = err;
        if (err instanceof ModelError) err.profileId ??= id;
        if (!(err instanceof ModelError) || !FALLS_THROUGH.has(err.code)) throw err;
        const next = order[i + 1];
        if (next) this.log(`model ${id} could not answer (${err.message}); trying ${next}`);
      }
    }
    throw last;
  }
}

export const CLAUDE_CLI_PROFILE: ModelProfile = {
  id: "claude-cli",
  provider: "claude-code-cli",
  model: "default",
  capabilities: { streaming: false, toolCalling: false, structuredOutput: true },
};

/** No schema flag: the schema travels in the prompt and the answer is parsed from text. */
export const CURSOR_CLI_PROFILE: ModelProfile = {
  id: "cursor-cli",
  provider: "cursor-agent-cli",
  model: "default",
  capabilities: { streaming: false, toolCalling: false, structuredOutput: false },
};
