/**
 * WP-SECFIX7 (M1-M4): modellreléet for kodejobber, i WORKER-prosessen (der ModelGateway, databasen, pause/tilbakekall, nødbremsen og jobben finnes). Egress-proxyen på verten videresender kun `POST /v1/messages`
 * og `POST /relay/health` hit, med en billett. Her: billett -> jobb, smal innlesing, ModelGateway-portene, leverandørkallet, og kun tellere i logg og revisjon. Ingen kropp eller headerverdi logges, og
 * leverandørnøkkelen finnes ikke i denne filen (den settes av adapteren bak ModelGateway). `authorization` fra klienten leses aldri.
 */
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { registerSignalDrain, withTenantTransaction, writeAudit, type SignalDrainProc } from "@jarvis/core";
import {
  JOB_RELAY_DEFAULT_MAX_CALLS, JOB_RELAY_DEFAULT_MODEL, JOB_RELAY_PROVIDER, type JobRelayGuards, type JobRelayJob, type ModelGateway, type PricingTable
} from "@jarvis/model-gateway";
import { filterRelayBetas, sanitizeRelayBody } from "@jarvis/provider-adapters";
import { MODEL_RELAY_TICKET_PATTERN, type CodingModelRelay, type CodingModelRelaySession, type InProcessWorker } from "@jarvis/tasks";
import { readBrakeState, type BrakeReader } from "./kill-switch-brake.ts";
import { parseDailyCapOre } from "./tool-turn-route.ts";

export const JOB_MODEL_RELAY_DEFAULT_PORT = 8790;
/** Billettens levetid er et sikkerhetsnett: den trekkes normalt tilbake når agenten er ferdig. */
export const JOB_MODEL_RELAY_TICKET_TTL_MS = 30 * 60_000;
export const JOB_MODEL_RELAY_MAX_TICKETS = 64;
export const JOB_MODEL_RELAY_MAX_IN_FLIGHT = 4;
export const JOB_MODEL_RELAY_MAX_BODY_BYTES = 8 * 1024 * 1024;
const DRAIN_TIMEOUT_MS = 60_000;
const CLOSE_WAIT_MS = 10_000;
/** Ved nedstenging: ventetid på pågående kall (bokføring og revisjon), og fristen i den delte SIGTERM-koordinatoren - begge godt under dockers stopp-frist på 10 s. */
const SHUTDOWN_CLOSE_WAIT_MS = 5_000;
export const JOB_MODEL_RELAY_SHUTDOWN_DEADLINE_MS = 7_000;
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,80}$/;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const CONTENT_LENGTH = /^(?:0|[1-9][0-9]{0,8})$/;
const PATHS: ReadonlySet<string> = new Set(["/v1/messages", "/v1/messages?beta=true", "/relay/health"]);

export interface JobModelRelayConfig {
  model: string;
  port: number;
  /** `127.0.0.1`, eller `0.0.0.0` i en container der porten kun publiseres på vertens loopback. */
  bind: "127.0.0.1" | "0.0.0.0";
  maxCalls: number;
  /** Dagstaket (øre) som resten av verktøyturene; 0 = intet. */
  dailyCapOre: number;
}

function integer(raw: string | undefined, fallback: number, min: number, max: number, code: string): number {
  const value = (raw ?? "").trim();
  if (value === "") return fallback;
  if (!/^\d{1,9}$/.test(value) || Number(value) < min || Number(value) > max) throw new Error(code);
  return Number(value);
}

/**
 * `JARVIS_JOB_MODEL_RELAY`: tom/usatt/`off` = `null` (ingenting endres), `enforce` = relé. Alt annet KASTER (oppstarten stopper), og det samme gjør en ugyldig underinnstilling. Meldingene er faste koder, aldri verdier.
 */
export function jobModelRelayConfigFromEnv(env: Readonly<Record<string, string | undefined>>, pricing: PricingTable): JobModelRelayConfig | null {
  const mode = (env["JARVIS_JOB_MODEL_RELAY"] ?? "").trim();
  if (mode === "" || mode === "off") return null;
  if (mode !== "enforce") throw new Error("job_model_relay_mode_invalid");
  const model = (env["JARVIS_JOB_MODEL_RELAY_MODEL"] ?? "").trim() || JOB_RELAY_DEFAULT_MODEL;
  // Uten eksplisitt prisrad kan ikke kostnadstaket regnes: aldri en stille `default_rate`.
  if (!MODEL_ID.test(model) || !Object.hasOwn(pricing.rates, `${JOB_RELAY_PROVIDER}:${model}`)) throw new Error("job_model_relay_model_unpriced");
  const bind = (env["JARVIS_JOB_MODEL_RELAY_BIND"] ?? "").trim() || "127.0.0.1";
  if (bind !== "127.0.0.1" && bind !== "0.0.0.0") throw new Error("job_model_relay_bind_invalid");
  return {
    model, bind,
    port: integer(env["JARVIS_JOB_MODEL_RELAY_PORT"], JOB_MODEL_RELAY_DEFAULT_PORT, 1, 65_535, "job_model_relay_port_invalid"),
    maxCalls: integer(env["JARVIS_JOB_MODEL_RELAY_MAX_CALLS"], JOB_RELAY_DEFAULT_MAX_CALLS, 1, 500, "job_model_relay_max_calls_invalid"),
    dailyCapOre: parseDailyCapOre(env["JARVIS_TOOL_TURN_DAILY_CAP_ORE"])
  };
}

export interface JobModelRelayDeps {
  gateway: Pick<ModelGateway, "planJobModel" | "relayJobCall">;
  brake: BrakeReader;
  pool: pg.Pool;
  config: JobModelRelayConfig;
  /** Eierens egen jobb teller som `owner_task` i Claude-kreditten; andre jobber er bakgrunnsarbeid. */
  owner: { tenant_id: string; person_id: string };
  now?: () => number;
}

interface Grant {
  job: JobRelayJob;
  model: string;
  identity: IdentityContext;
  expiresAt: number;
  running: Map<AbortController, Promise<void>>;
  counters: { calls: number; cost_ore: number; refused: Record<string, number>; aborted: Record<string, number>; betas_dropped: number };
  /** Satt når lukkingen er i gang: billetten virker ikke lenger, og alle lukkere venter på det samme. */
  closing?: Promise<void>;
}

const digest = (ticket: string): string => createHash("sha256").update(ticket, "utf8").digest("hex");
const bump = (counts: Record<string, number>, key: string): void => { counts[key] = (counts[key] ?? 0) + 1; };

function errorTypeFor(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 529) return "overloaded_error";
  return status >= 500 ? "api_error" : "invalid_request_error";
}

/** Kroppen, eller `null` (for stor, avbrutt eller brutt). Avbrytes signalet mens den leses, slutter lesingen med en gang: en klient som henger kan aldri forsinke lukkingen. */
function readBody(req: IncomingMessage, limit: number, signal: AbortSignal): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (): void => {
      resolve(null);
      req.destroy();
    };
    const done = (value: Buffer | null): void => {
      signal.removeEventListener("abort", stop);
      resolve(value);
    };
    signal.addEventListener("abort", stop, { once: true });
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) return stop();
      chunks.push(chunk);
    });
    req.once("end", () => done(Buffer.concat(chunks)));
    req.once("error", () => done(null));
    req.once("close", () => done(null));
  });
}

export class JobModelRelay implements CodingModelRelay {
  readonly server: Server;
  private readonly grants = new Map<string, Grant>();
  private readonly guards: JobRelayGuards;
  private stopping = false;

  constructor(private readonly deps: JobModelRelayDeps) {
    this.guards = {
      brakeActive: async () => {
        const state = await readBrakeState(deps.brake);
        if (state === "unreadable") throw new Error("kill_switch_unreadable");
        return state === "active";
      }
    };
    this.server = createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
      void this.serve(req, res).catch(() => {
        this.log("failed", "internal");
        this.reply(res, 500, "internal");
      });
    });
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 60_000;
    this.server.maxHeadersCount = 64;
    this.server.maxConnections = 128;
    this.server.on("clientError", (_err, socket) => socket.destroy());
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Lytter og gir porten tilbake. Kan porten ikke åpnes, kaster den (oppstarten stopper). */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const failed = (err: NodeJS.ErrnoException): void => reject(new Error(`job_model_relay_listen_failed:${err.code ?? "unknown"}`));
      this.server.once("error", failed);
      this.server.listen(this.deps.config.port, this.deps.config.bind, () => {
        this.server.off("error", failed);
        this.server.on("error", () => this.log("failed", "server_error"));
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  /** Nedstenging (SIGTERM): ingen nye billetter eller kall, alle pågående kall avbrytes og bokføres PARALLELT, revisjonsradene skrives, og så lukkes lytteren. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    await Promise.all([...this.grants.keys()].map((key) => this.closeGrant(key, SHUTDOWN_CLOSE_WAIT_MS)));
    this.server.closeAllConnections();
    await closed;
  }

  async open(input: { task_id: string; identity: IdentityContext; budget_ore: number }): Promise<CodingModelRelaySession> {
    for (const [key, grant] of this.grants) if (grant.expiresAt <= this.now()) await this.closeGrant(key);
    if (this.grants.size >= JOB_MODEL_RELAY_MAX_TICKETS) throw new Error("job_model_relay_refused:ticket_capacity");
    const { identity } = input;
    // En delegat som handler på eierens vegne er ikke eieren selv (WP-SECFIX6 (C)): den får bakgrunnsbudsjettet, aldri `owner_task`.
    const ownerTask = identity.delegation_id === undefined && identity.tenant_id === this.deps.owner.tenant_id && identity.person_id === this.deps.owner.person_id;
    const job: JobRelayJob = {
      tenant_id: identity.tenant_id, task_id: input.task_id, session_id: identity.session_id, ...(ownerTask ? { budget_origin: "owner_task" as const } : {}),
      budget_ore: input.budget_ore, max_calls: this.deps.config.maxCalls, daily_cap_ore: this.deps.config.dailyCapOre
    };
    const plan = await this.deps.gateway.planJobModel(job, this.deps.config.model, this.guards);
    if (!plan.ok) {
      this.log("refused", plan.reason, input.task_id);
      throw new Error(`job_model_relay_refused:${plan.reason}`);
    }
    // Nedstengingen kan ha begynt mens portene ble sjekket: en billett utstedt nå ville aldri blitt lukket.
    if (this.stopping) throw new Error("job_model_relay_refused:shutting_down");
    const ticket = `jrt_${randomBytes(32).toString("base64url")}`;
    const key = digest(ticket);
    this.grants.set(key, {
      job, model: plan.model, identity, expiresAt: this.now() + JOB_MODEL_RELAY_TICKET_TTL_MS, running: new Map(),
      counters: { calls: 0, cost_ore: 0, refused: {}, aborted: {}, betas_dropped: 0 }
    });
    return { ticket, model: plan.model, close: () => this.closeGrant(key) };
  }

  /** Idempotent og kaster aldri: billetten slutter å virke, pågående kall avbrytes, og tellerne revideres. Alle lukkere av samme billett venter på det samme. */
  private closeGrant(key: string, waitMs: number = CLOSE_WAIT_MS): Promise<void> {
    const grant = this.grants.get(key);
    if (grant === undefined) return Promise.resolve();
    grant.closing ??= this.finishGrant(key, grant, waitMs);
    return grant.closing;
  }

  private async finishGrant(key: string, grant: Grant, waitMs: number): Promise<void> {
    const running = [...grant.running.values()];
    for (const controller of grant.running.keys()) controller.abort();
    if (running.length > 0) {
      const waited = AbortSignal.timeout(waitMs);
      await Promise.race([Promise.allSettled(running), once(waited, "abort")]);
    }
    try {
      await withTenantTransaction(this.deps.pool, grant.identity.tenant_id, (client) =>
        writeAudit(client, grant.identity, {
          type: "coding.model_relay", task_id: grant.job.task_id,
          payload: {
            model: grant.model, budget_ore: grant.job.budget_ore, calls: grant.counters.calls, cost_ore: grant.counters.cost_ore, refused: grant.counters.refused, aborted: grant.counters.aborted,
            betas_dropped: grant.counters.betas_dropped
          }
        }));
    } catch {
      this.log("failed", "audit_write_failed", grant.job.task_id);
    }
    // Sist: en nedstenging venter på alle billetter som fortsatt står her, også de som alt er i ferd med å lukkes.
    this.grants.delete(key);
  }

  private grantFor(presented: string | string[] | undefined): Grant | undefined {
    if (typeof presented !== "string" || !MODEL_RELAY_TICKET_PATTERN.test(presented)) return undefined;
    const grant = this.grants.get(digest(presented));
    return grant !== undefined && grant.closing === undefined && grant.expiresAt > this.now() ? grant : undefined;
  }

  private log(event: string, reason: string, taskId?: string): void {
    console.log(JSON.stringify({ msg: "job_model_relay", event, reason, ...(taskId !== undefined ? { task_id: taskId } : {}) }));
  }

  /** Feil i leverandørens form (CLI-en gir da opp eller venter riktig); meldingen er en fast kode, ev. med leverandørens rensede tekst. */
  private reply(res: ServerResponse, status: number, reason: string, extra: { retryAfterSeconds?: number; errorType?: string; vendorMessage?: string } = {}): void {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    const message = `jarvis_relay:${reason}${extra.vendorMessage !== undefined ? ` ${extra.vendorMessage}` : ""}`;
    const body = Buffer.from(JSON.stringify({ type: "error", error: { type: extra.errorType ?? errorTypeFor(status), message } }));
    res.writeHead(status, {
      "content-type": "application/json", "content-length": String(body.length), connection: "close",
      ...(extra.retryAfterSeconds !== undefined ? { "retry-after": String(extra.retryAfterSeconds) } : {})
    });
    res.end(body);
  }

  private refuse(res: ServerResponse, grant: Grant | undefined, status: number, reason: string, extra: { retryAfterSeconds?: number; errorType?: string; vendorMessage?: string } = {}): void {
    if (grant !== undefined) bump(grant.counters.refused, reason);
    this.log("refused", reason, grant?.job.task_id);
    this.reply(res, status, reason, extra);
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return this.refuse(res, undefined, 405, "method_not_allowed");
    const url = req.url ?? "";
    if (!PATHS.has(url)) return this.refuse(res, undefined, 404, "path_not_allowed");
    if (req.headers["transfer-encoding"] !== undefined) return this.refuse(res, undefined, 400, "transfer_encoding_refused");
    const grant = this.grantFor(req.headers["x-api-key"]);
    if (grant === undefined) return this.refuse(res, undefined, 401, "ticket_invalid");
    if (url === "/relay/health") {
      res.writeHead(204, { connection: "close" });
      res.end();
      return;
    }
    if (!JSON_TYPE.test(req.headers["content-type"] ?? "")) return this.refuse(res, grant, 415, "content_type_refused");
    const declared = req.headers["content-length"];
    if (declared === undefined || !CONTENT_LENGTH.test(declared)) return this.refuse(res, grant, 411, "content_length_required");
    if (Number(declared) > JOB_MODEL_RELAY_MAX_BODY_BYTES) return this.refuse(res, grant, 413, "body_too_large");
    if (grant.running.size >= JOB_MODEL_RELAY_MAX_IN_FLIGHT) return this.refuse(res, grant, 429, "too_many_in_flight", { retryAfterSeconds: 1 });

    const controller = new AbortController();
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    const work = this.forward(req, res, grant, controller.signal);
    grant.running.set(controller, work.then(() => undefined, () => undefined));
    try {
      await work;
    } finally {
      grant.running.delete(controller);
    }
  }

  private async forward(req: IncomingMessage, res: ServerResponse, grant: Grant, signal: AbortSignal): Promise<void> {
    const raw = await readBody(req, JOB_MODEL_RELAY_MAX_BODY_BYTES, signal);
    if (raw === null) {
      res.destroy();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      return this.refuse(res, grant, 400, "body_invalid_json");
    }
    const sanitized = sanitizeRelayBody(parsed);
    if (!sanitized.ok) return this.refuse(res, grant, 400, sanitized.reason.startsWith("body_") ? sanitized.reason : `body_${sanitized.reason}`);
    const header = (name: string): string | undefined => {
      const value = req.headers[name];
      return typeof value === "string" ? value : undefined;
    };
    const version = header("anthropic-version");
    const betas = filterRelayBetas(header("anthropic-beta"));
    const accept = header("accept");
    // Billetten kan være trukket tilbake mens kroppen ble lest.
    if (signal.aborted) {
      res.destroy();
      return;
    }
    grant.counters.calls += 1;
    grant.counters.betas_dropped += betas.dropped;
    const reply = await this.deps.gateway.relayJobCall(grant.job, grant.model, {
      request: sanitized.value, signal,
      ...(version !== undefined ? { anthropicVersion: version } : {}),
      ...(betas.value !== undefined ? { anthropicBeta: betas.value } : {}),
      ...(accept !== undefined ? { accept } : {})
    }, this.guards);
    if (reply.kind === "refused") {
      const { status, reason, retryAfterSeconds, errorType, vendorMessage } = reply;
      grant.counters.cost_ore += reply.cost_ore ?? 0;
      return this.refuse(res, grant, status, reason, {
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}), ...(errorType !== undefined ? { errorType } : {}), ...(vendorMessage !== undefined ? { vendorMessage } : {})
      });
    }
    let broken = false;
    try {
      res.writeHead(reply.status, { ...reply.headers, connection: "close" });
      res.flushHeaders();
      for await (const chunk of reply.body) {
        if (res.destroyed) break;
        // Mottrykk: en jobb som slutter å lese holder aldri strømmen åpen lenger enn fristen.
        if (!res.write(chunk)) await once(res, "drain", { signal: AbortSignal.any([signal, AbortSignal.timeout(DRAIN_TIMEOUT_MS)]) });
      }
    } catch {
      broken = true; // brems/pause/frist/brudd hos leverandøren eller en jobb som gikk: svaret er ikke ferdig
    }
    // Bokfør FØR forbindelsen lukkes, så jobbens neste kall ser forbruket.
    const settlement = await reply.settle();
    grant.counters.cost_ore += settlement.cost_ore;
    if (settlement.abort_reason !== null) {
      bump(grant.counters.aborted, settlement.abort_reason);
      this.log("aborted", settlement.abort_reason, grant.job.task_id);
    }
    if (res.destroyed) return;
    // Et ufullstendig svar må aldri se ferdig ut.
    if (broken || !settlement.complete) res.destroy();
    else res.end();
  }
}

/**
 * SIGTERM/SIGINT (docker stop, ny utrulling): reléet lukkes i den DELTE nedstengingskoordinatoren før prosessen avsluttes. Jobbkøen (`worker`) slutter å claime først: en ny jobb ville bare blitt avvist
 * (og brukt et forsøk). Returnerer en funksjon som melder det av igjen (tester).
 */
export function installJobModelRelayDrain(
  relay: Pick<JobModelRelay, "shutdown">, worker: Pick<InProcessWorker, "stopClaiming">, options: { proc?: SignalDrainProc; deadlineMs?: number } = {}
): () => void {
  return registerSignalDrain(
    {
      name: "job_model_relay",
      drain: () => {
        worker.stopClaiming();
        return relay.shutdown();
      },
      deadlineMs: options.deadlineMs ?? JOB_MODEL_RELAY_SHUTDOWN_DEADLINE_MS
    },
    options.proc !== undefined ? { proc: options.proc } : {}
  );
}

/** Worker-oppstarten: `undefined` når bryteren er av; ellers et relé som LYTTER. Kaster på ugyldig konfigurasjon eller opptatt port. */
export async function createJobModelRelayFromEnv(
  env: Readonly<Record<string, string | undefined>>, deps: Omit<JobModelRelayDeps, "config"> & { pricing: PricingTable }
): Promise<JobModelRelay | undefined> {
  const { pricing, ...rest } = deps;
  const config = jobModelRelayConfigFromEnv(env, pricing);
  if (config === null) return undefined;
  const relay = new JobModelRelay({ ...rest, config });
  const port = await relay.listen();
  console.log(JSON.stringify({ msg: "job_model_relay_listening", port, model: config.model }));
  return relay;
}
