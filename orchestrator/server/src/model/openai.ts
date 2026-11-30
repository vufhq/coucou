// OpenAI's models through its Responses API, with the key the user saved in
// vufh (Credential Manager, "openai-api-key", the one the island's chat uses).
//
// It works like the Claude CLI: the model gets the task and gives back the next
// step as JSON, and has no tool of its own. Every step still goes through the
// policy, the approval cards and the computer's own check. The key stays in the
// backend, and OpenAI is asked not to store the answers (`store: false`).

import { redactText } from "../redact.ts";
import { ModelError, extractJson, type ModelAdapter, type ModelInput, type ModelOutput, type ModelProfile } from "./adapter.ts";

export const OPENAI_DEFAULT_MODEL = "gpt-6.2-sol";
export const OPENAI_KEY = "openai-api-key";

export const OPENAI_PROFILE: ModelProfile = {
  id: "openai",
  provider: "openai-api",
  model: OPENAI_DEFAULT_MODEL,
  capabilities: { streaming: false, toolCalling: false, structuredOutput: true },
};

export interface OpenAIOptions {
  model: string;
  /** Read at every call: a key changed or removed in vufh's settings counts at once. */
  apiKey: () => string | null;
  /** Tests only. */
  baseUrl?: string;
}

interface ResponseBody {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string; refusal?: string }> }>;
}

/** The request: no tools, the schema as guidance (`args` is free-form, which strict mode cannot express). */
export function openaiRequest(input: ModelInput, model: string): object {
  return {
    model,
    instructions: input.system,
    input: input.prompt,
    store: false,
    ...(input.jsonSchema
      ? { text: { format: { type: "json_schema", name: "decision", schema: input.jsonSchema, strict: false } } }
      : {}),
  };
}

export function readResponse(body: ResponseBody): ModelOutput {
  const parts = (body.output ?? []).filter((item) => item.type === "message").flatMap((item) => item.content ?? []);
  const text = parts.filter((p) => p.type === "output_text").map((p) => p.text ?? "").join("");
  if (body.status === "incomplete") {
    throw new ModelError("malformed_output", `OpenAI cut the answer short (${body.incomplete_details?.reason ?? "incomplete"})`);
  }
  if (!text) {
    const refusal = parts.find((p) => p.type === "refusal")?.refusal;
    throw new ModelError("malformed_output", refusal ? `OpenAI declined: ${oneLine(refusal)}` : "OpenAI returned no answer");
  }
  return { text, json: extractJson(text) };
}

/** A refused request: limits and an empty account let the next model try, like a service that is down. */
export function httpError(status: number, bodyText: string): ModelError {
  let code: unknown;
  let message: unknown;
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
    code = parsed.error?.code ?? parsed.error?.type;
    message = parsed.error?.message;
  } catch {
    // Not JSON: the text itself says it.
  }
  const said = oneLine(typeof message === "string" && message ? message : bodyText);
  if (status === 429 && code === "insufficient_quota") return new ModelError("rate_limited", `OpenAI: the account has no credit left (${said})`);
  if (status === 429) return new ModelError("rate_limited", `OpenAI rate limit: ${said}`);
  if (status === 401 || status === 403) return new ModelError("unavailable", `OpenAI refused the API key: ${said}`);
  return new ModelError("unavailable", `OpenAI HTTP ${status}${said ? `: ${said}` : ""}`);
}

function oneLine(text: string): string {
  return redactText(text.replace(/\s+/g, " ").trim()).slice(0, 300);
}

export class OpenAIAdapter implements ModelAdapter {
  private readonly options: OpenAIOptions;

  constructor(options: OpenAIOptions) {
    this.options = options;
  }

  async generate(input: ModelInput): Promise<ModelOutput> {
    const key = this.options.apiKey();
    if (!key) throw new ModelError("unavailable", "no OpenAI API key is saved in vufh");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs);
    const onAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetch(`${(this.options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "")}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(openaiRequest(input, this.options.model)),
        signal: controller.signal,
      });
      if (!response.ok) throw httpError(response.status, await response.text());
      return readResponse((await response.json()) as ResponseBody);
    } catch (err) {
      if (err instanceof ModelError) throw err;
      if (input.signal?.aborted) throw new ModelError("cancelled", "cancelled");
      if (controller.signal.aborted) throw new ModelError("timeout", `no answer within ${Math.round(input.timeoutMs / 1000)} s`);
      if (err instanceof TypeError) throw new ModelError("unavailable", `could not reach OpenAI: ${err.message}`);
      throw new ModelError("unavailable", err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    }
  }
}
