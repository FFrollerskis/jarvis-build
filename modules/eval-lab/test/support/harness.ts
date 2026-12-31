import { randomUUID } from "node:crypto";
import { DEFAULT_PRICING, MemoryTraceSink, ModelGateway, type GatewayOptions, type PricingTable } from "@jarvis/model-gateway";
import { ProviderError, type ModelProviderAdapter, type ModelRequest, type ModelResult } from "@jarvis/provider-adapters";
import { EvalLabService, type EvalActor, type EvalLabDeps } from "../../src/index.ts";
import type { EvalDb } from "./db.ts";

/** Spion-adapter: ekte ModelGateway, ingen nettverkskall. Registrerer HVER forespørsel som faktisk når leverandøren. */
export class SpyAdapter implements ModelProviderAdapter {
  readonly calls: ModelRequest[] = [];
  /** Standard: ekko av siste brukermelding. */
  responder: (prompt: string) => string = (prompt) => `svar: ${prompt}`;
  failure: ProviderError | Error | undefined;
  usage = { input_tokens: 10, output_tokens: 10 };
  /** Satt: svaret sier at en ANNEN modell enn den forespurte produserte det. */
  reportedModel: string | undefined;
  constructor(
    readonly name: string,
    readonly model: string = `${name}-model`
  ) {}
  available(): boolean {
    return true;
  }
  async complete(request: ModelRequest): Promise<ModelResult> {
    this.calls.push(request);
    if (this.failure !== undefined) throw this.failure;
    const prompt = String(request.messages.at(-1)?.content ?? "");
    return { text: this.responder(prompt), usage: { ...this.usage }, provider: this.name, model: this.reportedModel ?? request.model ?? this.model, finish_reason: "stop", latency_ms: 5 };
  }
  prompts(): string[] {
    return this.calls.map((call) => String(call.messages.at(-1)?.content ?? ""));
  }
}

/** Alle kjente leverandører må ha en eksplisitt rad (gatewayens egen oppstartssjekk); de to sky-satsene som brukes i testene er overstyrt med runde tall. */
export const TEST_PRICING: PricingTable = {
  ...DEFAULT_PRICING,
  version: "test",
  rates: {
    ...DEFAULT_PRICING.rates,
    ollama: { input_per_1k_ore: 0, output_per_1k_ore: 0, pricing_mode: "LOCAL" },
    anthropic: { input_per_1k_ore: 100, output_per_1k_ore: 200, pricing_mode: "PAID" },
    openai: { input_per_1k_ore: 100, output_per_1k_ore: 200, pricing_mode: "PAID" }
  },
  default_rate: { input_per_1k_ore: 1, output_per_1k_ore: 1 }
};

export interface Lab {
  readonly service: EvalLabService;
  readonly local: SpyAdapter;
  readonly local2: SpyAdapter;
  readonly cloud: SpyAdapter;
  readonly gateway: ModelGateway;
}

export function makeLab(db: EvalDb, overrides: Partial<EvalLabDeps> = {}, extra: ModelProviderAdapter[] = [], gatewayOptions: Partial<GatewayOptions> = {}): Lab {
  const local = new SpyAdapter("local_llm");
  const local2 = new SpyAdapter("ollama");
  const cloud = new SpyAdapter("anthropic");
  const gateway = new ModelGateway({
    pool: db.appPool,
    trace: new MemoryTraceSink(),
    providers: [local, local2, cloud, ...extra],
    pricing: TEST_PRICING,
    maxCallsPerMinute: 10_000,
    budget: { warn_ore: 100_000_000, approval_ore: 200_000_000, hard_limit_ore: 300_000_000, spend_approved: false },
    ...gatewayOptions
  });
  const service = new EvalLabService({ pool: db.appPool, models: gateway, pricing: TEST_PRICING, ...overrides });
  return { service, local, local2, cloud, gateway };
}

export const actorFor = (tenant: string, space = "business", person = "owner-ev4"): EvalActor => ({ tenant_id: tenant, person_id: person, memory_space_id: space, session_id: `ses_${randomUUID().slice(0, 12)}` });

export const requestId = (): string => `req-${randomUUID()}`;

/** Løfte som venter til `open()` (holder et modellkall «i gang»). */
export const gate = (): { wait: Promise<void>; open: () => void } => {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
};

/** Venter til betingelsen holder (maks ti sekunder). */
export const until = async (ready: () => Promise<boolean> | boolean): Promise<void> => {
  for (let i = 0; i < 500; i += 1) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("ventet forgjeves");
};

/** En hemmelighetslignende verdi settes sammen ved kjøring (ingen ekte-lignende verdi i kildekoden). */
export const fakeSecret = (): string => ["sk", "ant", "api03", "Q".repeat(12), "7".repeat(12), "z".repeat(16)].join("-");
