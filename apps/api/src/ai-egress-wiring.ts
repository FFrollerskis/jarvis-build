import { lookup as dnsLookup } from "node:dns/promises";
import type pg from "pg";
import {
  aiEgressConfigProblems, aiEgressMode, aiModelLooksRemote, type AiEgressConfigProblem, type AiEgressMode, type AiEgressPort
} from "@jarvis/contracts";
import { AiEgressGate, PgAiEgressAuditSink, PgAiEgressReader, assertAiEgressSchema, redactForLog } from "@jarvis/core";
import { embeddingEndpointFromEnv, type EmbeddingEnv } from "@jarvis/memory";
import { DEFAULT_PROFILES } from "@jarvis/model-gateway";
import type { LocalEndpointDnsLookup } from "./local-endpoint-guard.ts";
import { LOCAL_MODEL_URL_GUARD_FLAG, enforceLocalModelEndpoints, parseLocalModelEndpointGuard } from "./local-model-endpoints.ts";

/**
 * WP-MC6b (HF3 §7): oppstarten av AI-grensen (`JARVIS_MC_AI_EGRESS`) i api- og worker-prosessen. Flagget leses én gang per prosess, her (og i den rene kontrollen i kontrakten).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, ingen endring; `options` er et tomt objekt som spres inn i `ModelGateway`, `ToolGateway` og kodejobbene uten effekt.
 * UKJENT verdi (en skrivefeil): api og worker nekter å starte (kode 1); meldingen bærer kun problemkoden. PÅ: migrasjon 181-183 (og 176) MÅ være kjørt.
 *   - `observe`: porten beregner og reviderer `ai_egress.would_deny`, men blokkerer aldri. Er den lokale URL-vakten AV, logges i tillegg hvilke «lokale» identiteter som ville blitt regnet som sky (uten å endre noe).
 *   - `enforce`: porten nekter før nyttelasten sendes, og den lokale URL-vakten håndheves uansett flagg (se `local-model-endpoints.ts`): en «lokal» etikett med offentlig URL ville ellers gått rett forbi porten.
 * Registeret og org-policyen skrives av eier-CLI-en (`ops/nas/ai-egress.sh`) og eierruten; se docs/runbooks/WPMC6B_AI_EGRESS.md.
 */
export type AiEgressProcessKind = "api" | "worker";

type Env = Readonly<Record<string, string | undefined>>;

export interface AiEgressRuntime {
  readonly mode: AiEgressMode;
  /** Porten (`undefined` med flagget AV). */
  readonly port: AiEgressPort | undefined;
  /** Spres inn i opsjonene til ModelGateway, ToolGateway og kodejobbens håndterer: `{}` med flagget AV. (Ingen konstruktørkall som tekst her: naive kildevakter teller dem.) */
  readonly options: { readonly aiEgress?: AiEgressPort };
}

const OFF: AiEgressRuntime = Object.freeze({ mode: "off", port: undefined, options: Object.freeze({}) });

/** Kastes ved en ugyldig flaggverdi. Meldingen bærer kun problemkodene (aldri verdier). */
export class AiEgressStartupError extends Error {
  constructor(readonly problems: readonly AiEgressConfigProblem[]) {
    super(`ai_egress_config_invalid: ${problems.join(",")}`);
    this.name = "AiEgressStartupError";
  }
}

export interface AiEgressStartupArgs {
  pool: pg.Pool;
  processKind: AiEgressProcessKind;
  env?: Env;
  log?: (line: Record<string, unknown>) => void;
  /** DNS-oppslaget `observe` bruker for den lokale URL-kontrollen (tester setter et eget). */
  lookup?: LocalEndpointDnsLookup;
}

export async function startAiEgress(args: AiEgressStartupArgs): Promise<AiEgressRuntime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  const problems = aiEgressConfigProblems(env);
  if (problems.length > 0) throw new AiEgressStartupError(problems);
  const mode = aiEgressMode(env);
  if (mode === "off") return OFF;
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  await assertAiEgressSchema(args.pool);
  // Minne-embeddingen går utenom modellporten (kun lokale tjenere): et sky-modellnavn ville likevel sendt tekst ut, så `enforce` nekter å starte og `observe` sier fra.
  if (embeddingEndpointFromEnv(env as EmbeddingEnv) !== null && aiModelLooksRemote(env["JARVIS_EMBEDDING_MODEL"])) {
    if (mode === "enforce") throw new Error("ai_egress_embedding_model_remote: JARVIS_EMBEDDING_MODEL er et sky-modellnavn");
    log({ msg: "ai_egress_observe_would_stop_startup", code: "embedding_model_remote" });
  }
  if (mode === "observe") await observeLocalModelEndpoints(env, args.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true })), log);
  const port = new AiEgressGate({ mode, reader: new PgAiEgressReader(args.pool), audit: new PgAiEgressAuditSink(args.pool) });
  log({ msg: "mc_ai_egress_enabled", mode, process: args.processKind });
  return Object.freeze({ mode, port, options: Object.freeze({ aiEgress: port }) });
}

/** `observe` uten den lokale URL-vakten: kjør vakten på en KOPI av profilene og logg hva `enforce` ville gjort. Endrer ingenting og stopper aldri oppstarten. */
export async function observeLocalModelEndpoints(env: Env, lookup: LocalEndpointDnsLookup, log: (line: Record<string, unknown>) => void): Promise<void> {
  try {
    if (parseLocalModelEndpointGuard(env).enabled) return;
    await enforceLocalModelEndpoints({ ...env, [LOCAL_MODEL_URL_GUARD_FLAG]: "on" }, {
      lookup, profiles: structuredClone(DEFAULT_PROFILES),
      log: (line) => log({ ...line, msg: `ai_egress_observe_${String(line["msg"])}` })
    });
  } catch (err) {
    // Kun den stabile feilklassen/koden (aldri URL eller vert): en ikke-lokal minne-embedding ville stoppet oppstarten i `enforce`.
    log({ msg: "ai_egress_observe_would_stop_startup", code: (err as { code?: unknown }).code === undefined ? "local_endpoint_check_failed" : String((err as { code?: unknown }).code) });
  }
}

/** Prosess-inngangen (api og worker): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function aiEgressOrExit(pool: pg.Pool, processKind: AiEgressProcessKind, env: Env = process.env): Promise<AiEgressRuntime> {
  try {
    return await startAiEgress({ pool, processKind, env });
  } catch (err) {
    const hint = "JARVIS_MC_AI_EGRESS må være off, observe eller enforce; med observe/enforce må migrasjon 181-183 være kjørt (docs/runbooks/WPMC6B_AI_EGRESS.md)";
    if (err instanceof AiEgressStartupError) console.error(JSON.stringify({ msg: "mc_ai_egress_config_invalid_refusing_to_start", problems: err.problems, hint }));
    else console.error(JSON.stringify({ msg: "mc_ai_egress_startup_failed_refusing_to_start", detail: redactForLog(err, 200), hint }));
    process.exit(1);
  }
}
