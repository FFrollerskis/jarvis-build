import type { FakeWorld } from "../fake-world.ts";
import type { Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Modell-leverandøren: OpenAI-kompatibelt `POST /v1/chat/completions` (OpenAI, Kimi, Hermes og de lokale adapterne
 * `LocalOpenAiCompatibleAdapter`/gemma_local), med og uten SSE-strøm. Formen er tatt fra adapterkoden
 * (packages/provider-adapters/src/local-llm.ts, openai.ts, kimi.ts, hermes.ts), ikke gjettet.
 *
 * Lokale URL-er peker rett hit med prefikset `/model/<identitet>` (f.eks. `JARVIS_GEMMA_LOCAL_URL=<world>/model/gemma-local`); hostede
 * leverandører rutes via preloaden på vertsnavnet. Ikke dekket ennå (SYS1b): Anthropic `/v1/messages`, Gemini `:generateContent`, Ollama `/api/chat`.
 */
export const MODEL_PATH_PREFIX = "/model/";

export type ModelStep =
  | { readonly kind: "reply"; readonly text: string; readonly promptTokens?: number; readonly completionTokens?: number; readonly delayMs?: number }
  | { readonly kind: "error"; readonly status: number; readonly message?: string; readonly delayMs?: number }
  /** Strøm som kuttes midt i uten finish_reason og uten [DONE] (avbrutt strøm). Uten strøm: forbindelsen ødelegges. */
  | { readonly kind: "interrupted"; readonly partial: string };

export interface ModelCall {
  readonly seq: number;
  /** Segmentet etter `/model/` for lokale URL-er, ellers null. */
  readonly identity: string | null;
  readonly host: string | null;
  readonly model: string;
  readonly stream: boolean;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly maxTokens: number | undefined;
}

const DEFAULT_STEP: ModelStep = { kind: "reply", text: "sys-fake-model-reply" };

export class ModelFake {
  readonly calls: ModelCall[] = [];
  #queue: ModelStep[] = [];
  #default: ModelStep = DEFAULT_STEP;

  /** Legger steg i køen; hvert kall bruker neste steg, og når køen er tom brukes standardsvaret. */
  script(...steps: readonly ModelStep[]): this {
    this.#queue.push(...steps);
    return this;
  }

  setDefault(step: ModelStep): this {
    this.#default = step;
    return this;
  }

  reset(): void {
    this.calls.length = 0;
    this.#queue = [];
    this.#default = DEFAULT_STEP;
  }

  get callCount(): number {
    return this.calls.length;
  }

  next(): ModelStep {
    return this.#queue.shift() ?? this.#default;
  }
}

const sseData = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const estimateTokens = (text: string): number => Math.max(1, Math.ceil(text.length / 4));

function promptText(messages: ModelCall["messages"]): string {
  return messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
}

function respond(request: WorldRequest, call: ModelCall, step: ModelStep): WorldResponse {
  const id = `chatcmpl-sys-${call.seq}`;
  const created = Math.floor(Date.now() / 1000);
  if (step.kind === "error") {
    return { status: step.status, ...(step.delayMs !== undefined ? { delayMs: step.delayMs } : {}), body: JSON.stringify({ error: { message: step.message ?? "sys_fake_model_error", type: "server_error" } }) };
  }
  if (step.kind === "interrupted") {
    if (!call.stream) return { status: 200, destroy: true };
    return {
      status: 200,
      sse: {
        chunks: [
          sseData({ id, object: "chat.completion.chunk", created, model: call.model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
          sseData({ id, object: "chat.completion.chunk", created, model: call.model, choices: [{ index: 0, delta: { content: step.partial }, finish_reason: null }] })
        ],
        abortAfter: true
      }
    };
  }
  const promptTokens = step.promptTokens ?? estimateTokens(promptText(call.messages));
  const completionTokens = step.completionTokens ?? estimateTokens(step.text);
  const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
  const delay = step.delayMs !== undefined ? { delayMs: step.delayMs } : {};
  if (!call.stream) {
    return {
      status: 200,
      ...delay,
      body: JSON.stringify({ id, object: "chat.completion", created, model: call.model, choices: [{ index: 0, message: { role: "assistant", content: step.text }, finish_reason: "stop" }], usage })
    };
  }
  const words = step.text.split(/(?<= )/);
  const pieces = words.length <= 3 ? words : [words.slice(0, Math.ceil(words.length / 2)).join(""), words.slice(Math.ceil(words.length / 2)).join("")];
  void request;
  return {
    status: 200,
    ...delay,
    sse: {
      chunks: [
        sseData({ id, object: "chat.completion.chunk", created, model: call.model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
        ...pieces.map((piece) => sseData({ id, object: "chat.completion.chunk", created, model: call.model, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })),
        sseData({ id, object: "chat.completion.chunk", created, model: call.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        sseData({ id, object: "chat.completion.chunk", created, model: call.model, choices: [], usage }),
        "data: [DONE]\n\n"
      ]
    }
  };
}

/** `register(world)` for modell-leverandøren: returnerer styringsflaten (`script`, `calls`, `reset`). */
export function registerModel(world: FakeWorld): ModelFake {
  const fake = new ModelFake();
  const vendor: Vendor = {
    id: "model",
    hosts: ["api.openai.com", "api.moonshot.ai", "inference-api.nousresearch.com"],
    pathPrefixes: [MODEL_PATH_PREFIX],
    handle(request) {
      if (request.method !== "POST" || !request.path.endsWith("/v1/chat/completions")) return undefined;
      const body = request.json as { model?: unknown; messages?: unknown; stream?: unknown; max_tokens?: unknown } | undefined;
      if (body === undefined || typeof body.model !== "string" || !Array.isArray(body.messages)) {
        return { status: 400, body: JSON.stringify({ error: { message: "sys_fake_model_bad_request", type: "invalid_request_error" } }) };
      }
      const afterPrefix = request.path.startsWith(MODEL_PATH_PREFIX) ? request.path.slice(MODEL_PATH_PREFIX.length).split("/")[0] ?? null : null;
      const call: ModelCall = {
        seq: request.seq,
        identity: afterPrefix === "" ? null : afterPrefix,
        host: request.originalHost,
        model: body.model,
        stream: body.stream === true,
        messages: (body.messages as { role?: unknown; content?: unknown }[]).map((m) => ({ role: String(m.role), content: m.content })),
        maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined
      };
      fake.calls.push(call);
      return respond(request, call, fake.next());
    }
  };
  world.addVendor(vendor);
  return fake;
}
