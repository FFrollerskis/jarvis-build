import type { AddressInfo } from "node:net";
import type { IdentityContext } from "@jarvis/contracts";
import { LocalHashEmbedding } from "@jarvis/memory";
import { VisionCameraService, VisionCaptureService, VisionEmbeddingService, VisionInventoryService, VisionLastSeenService, VisionService, type VisionIngestPipeline } from "@jarvis/vision";
import { FeedbackService, SignalLogService, SimulationService, SituationSignalsTransport, situationSignalsToolDefinitions } from "@jarvis/situations";
import { OTHER, OWNER, startG4Db, TENANT_A, TENANT_B, type G4Db } from "../../../../modules/situations/test/support/wpg4-db.ts";
import { ownerPredicate } from "../../src/control-center/register.ts";
import { createExperienceLedger, type ExperienceLedger } from "../../src/experience-ledger-wiring.ts";
import { createOwnerUiWiring } from "../../src/owner-ui/wiring.ts";
import { createApiServer, type ApiDeps } from "../../src/server.ts";
import type { VisionApiDeps, VisionStatusReport } from "../../src/vision-routes.ts";
import type { FetchAnswer, ScriptedFetchRoute } from "./fake-dom.ts";

/**
 * WP-UI1: DELT testhjelper for eier-flatens api-tester (UI1a og senere økter). Den setter opp det de ekte rutene trenger: en ekte `createApiServer` med ekte situasjonstjenester mot en ekte embedded Postgres (app-rolle, FORCE RLS,
 * via `startG4Db`), falske grenser kun for det som er utenfor Jarvis (grant-verifisering, identitetsoppslag, eier-porten og nødbremsens durable lesing), og samme kobling av eier-flaten som `main.ts` (`createOwnerUiWiring`).
 * Flere tjenere (ulike flagg-/domenekombinasjoner) deler ÉN database per testfil. Hjelperen kjenner ingen enkeltflate: senere økter legger til sine domener i `ServerOptions` og i `listen()`.
 */
export { OTHER, OWNER, TENANT_A, TENANT_B };

export interface Grant { person_id: string; tenant_id: string; channel: string; auth_strength: string; session_id: string; memory_space: string; device_id: string }
export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet
export interface ApiReply { status: number; body: Json; headers: Headers; text: string }

export const OWNER_UI_ON_ENV: Readonly<Record<string, string>> = Object.freeze({ JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "situations" });
/** WP-UI1b: alle flater (UI1a + UI1b). */
export const OWNER_UI_ALL_ENV: Readonly<Record<string, string>> = Object.freeze({ JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "situations,vision,ledger" });
/** WP-CI1b: de samme pluss erfaringsflaten (`experience` må monteres med `experience: true`). */
export const OWNER_UI_EXPERIENCE_ENV: Readonly<Record<string, string>> = Object.freeze({ JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "situations,vision,ledger,experience" });

/** Ledger-testens registeroppslag: en klasse C-, D- og B-handling med kjent oppfølging; alt annet er ukjent (som klasse D). */
export const LEDGER_REGISTRY = {
  get: (toolId: string, action: string) =>
    action === "mutate" && (toolId === "rt_c" || toolId === "rt_d" || toolId === "rt_b")
      ? ({ capability_class: toolId === "rt_c" ? "C" : toolId === "rt_d" ? "D" : "B", rollback_procedure: `sjekk hos leverandøren (${toolId})` } as never)
      : undefined
};

/** Et helsebilde i rutens form (uten innhold). */
export const VISION_STATUS: VisionStatusReport = {
  poller: { enabled: false },
  maintenance: { light: null, full: null, light_run: { running_since: null, skipped_ticks: 0, abandoned_runs: 0 } },
  ingest: { inventory_label_invalid: 0, inventory_label_rejected: 0, last_inventory_skip_at: null },
  storage: { maintenance_enabled: true, writing_enabled: false },
  classifier: false,
  embeddings: true
};
/** Eier-porten som `main.ts` har den (`ownerPredicate(ownerAuthority)`): kun eieren selv i en eier-tenant, aldri en delegering og aldri en annen tenant. */
export const OWNER_GATE: (identity: IdentityContext) => boolean = ownerPredicate({ owner_person_id: OWNER, owner_tenants: [TENANT_A] });
/** En grant-økt-id som begynner slik gir identiteten en delegering (`delegation_id`), som den ekte eier-porten aldri godtar. */
export const DELEGATE_SESSION_PREFIX = "s-deleg";

export type KillSwitchState = "off" | "active" | "unreadable";
export interface ServerOptions {
  /** Miljøet eier-flaten kobles fra (som `stepUpGate.env` i `main.ts`). Standard: flagg PÅ med flaten `situations`. `undefined` verdi = flagget usatt. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Hvilke situasjonsruter som er montert: `full` (med tilbakemelding), `no_feedback`, `off` (ingen `deps.situationSignals`). Standard `full`. */
  situations?: "full" | "no_feedback" | "off";
  /** Nødbremsen: `off`/`active` leser den durable kilden, `unreadable` kaster (fail closed), `absent` kobler den ikke inn. Standard `off`. */
  killSwitch?: KillSwitchState | "absent";
  /** Utelat `deps.ownerUi` selv om wiringen ville bygget det (kun for paritetstester). Standard: wiringens eget resultat. */
  withoutOwner?: boolean;
  /** WP-UI1b: `/vision/*` (ekte tjenester mot samme database). `full` har status og retensjon, `minimal` mangler begge (rutene gir 503), `off` (standard) monterer ikke `deps.vision`. */
  vision?: "full" | "minimal" | "off";
  /** WP-UI1b: `/tool-ledger/*` (`deps.toolLedger`). Standard `false`. */
  ledger?: boolean;
  /** WP-CI1b: `/owner/experience-ledger*` (det EKTE erfaringsregisteret med flagget på; timerne startes aldri, prosjektoren kjøres av testen). Standard `false`. */
  experience?: boolean;
}
export interface LedgerSeed { tenant?: string; tool?: string; reason?: string | null; external?: string | null; action?: string }
export interface OwnerUiServer {
  base: string;
  deps: ApiDeps;
  /** Endrer nødbremsen mens tjeneren kjører (lesingen er per forespørsel). */
  setKillSwitch(state: KillSwitchState): void;
  /** Erfaringsregisteret tjeneren har montert (`experience: true`): prosjektoren kjøres med `projector.kick()`. */
  experience?: ExperienceLedger;
  close(): Promise<void>;
}

export interface OwnerUiWorld {
  db: G4Db;
  grants: Map<string, Grant>;
  grant(over?: Partial<Grant>): Grant;
  listen(options?: ServerOptions): Promise<OwnerUiServer>;
  call(base: string, path: string, token: string | null, body?: Record<string, unknown>): Promise<ApiReply>;
  post(base: string, path: string, body: unknown): Promise<ApiReply>;
  /** WP-UI1b: en rad i verktøyledgeren (`tool_executions`), `ageMinutes` gammel. */
  seedLedger(key: string, status: string, ageMinutes: number, over?: LedgerSeed): Promise<void>;
  /** Siste revisjonsrader for tenant A etter testens start (`audit_events` er append-only: hver test leser kun egne rader). */
  resetAuditBaseline(): Promise<void>;
  audit(typePrefix?: string): Promise<Array<{ type: string; person_id: string; session_id: string | null; task_id: string | null; decision: string | null; payload: Json }>>;
  stop(): Promise<void>;
}

export async function startOwnerUiWorld(label: string): Promise<OwnerUiWorld> {
  const db = await startG4Db(label);
  const grants = new Map<string, Grant>();
  const servers: OwnerUiServer[] = [];
  let auditBaseline = 0;
  const grant = (over: Partial<Grant> = {}): Grant => ({ person_id: OWNER, tenant_id: TENANT_A, channel: "web", auth_strength: "signed", session_id: "s-owner", memory_space: "home", device_id: "web-owner", ...over });
  const visionDeps = (full: boolean): VisionApiDeps => {
    const cameras = new VisionCameraService(db.appPool);
    const inventory = new VisionInventoryService(db.appPool);
    const embeddings = new VisionEmbeddingService(db.appPool, new LocalHashEmbedding());
    return {
      cameras,
      // Kun forespørselen (en rad) brukes her: bildepipelinen og enhetsregisteret er opplastingens (enhetsrutene er ikke eierflate).
      capture: new VisionCaptureService(db.appPool, cameras, {} as unknown as VisionIngestPipeline, { approverFor: async () => undefined }),
      lastSeen: new VisionLastSeenService(db.appPool, { embeddings, inventory }),
      inventory,
      maxUploadBytes: 64 * 1024,
      ...(full ? { status: () => VISION_STATUS, retention: new VisionService(db.appPool) } : {})
    };
  };

  const world: OwnerUiWorld = {
    db, grants, grant,
    async listen(options: ServerOptions = {}): Promise<OwnerUiServer> {
      const mode = options.situations ?? "full";
      const state = { kill: (options.killSwitch ?? "off") as KillSwitchState | "absent" };
      const feedbackOn = mode === "full";
      const logs = new SignalLogService(db.appPool);
      const simulation = new SimulationService(db.appPool);
      const runner = { status: () => ({ running: false, tick: 7, last: null }) };
      const feedback = feedbackOn ? new FeedbackService(db.appPool, { owner_person_id: OWNER }, true) : undefined;
      const situationSignals = { registry: db.registry, engine: db.engine, logs, simulation, runner, ...(feedback !== undefined ? { feedback } : {}) };
      // Verktøydefinisjonene bygges som i `situation-signals-wiring.ts`: klasse, angrebarhet og tillit i katalogen avledes derfra.
      const tools = situationSignalsToolDefinitions(new SituationSignalsTransport(situationSignals as never), { feedback: feedbackOn });
      const visionMode = options.vision ?? "off";
      const vision = visionMode === "off" ? undefined : visionDeps(visionMode === "full");
      // Nødbremsens durable lesing (samme objekt for rutebremsen og erfaringsregisterets prosjektor); `absent` kobler den ikke inn i rutene.
      const brake = { isActiveDurable: async (): Promise<boolean> => { if (state.kill === "unreadable") throw new Error("kill_switch_unreadable_in_test"); return state.kill === "active"; } };
      // Erfaringsregisteret trenger hele verktøydefinisjonen (verktøy og handling), ikke bare klassen ledgeren bruker.
      const experienceTools = {
        get: (toolId: string, action: string) => {
          const found = LEDGER_REGISTRY.get(toolId, action) as unknown as Record<string, unknown> | undefined;
          return found === undefined ? undefined : ({ ...found, tool_id: toolId, action } as never);
        }
      };
      const experience = options.experience === true
        ? createExperienceLedger({ pool: db.appPool, env: { JARVIS_CI_EXPERIENCE: "true" }, gateway: experienceTools, killSwitch: brake, tenantId: TENANT_A, log: () => {} })
        : undefined;
      const wiring = createOwnerUiWiring({
        env: options.env ?? OWNER_UI_ON_ENV, situations: mode === "off" ? null : { tools, feedback: feedbackOn },
        vision: vision === undefined ? null : { status: vision.status !== undefined, retention: vision.retention !== undefined }, ledger: options.ledger === true, experience: experience !== undefined
      });
      const deps = {
        grants: { verify: async (token: string) => (grants.has(token) ? { ok: true, grant: grants.get(token) } : { ok: false, reason: "grant_invalid" }) },
        identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"], ...(String(i["session_id"]).startsWith(DELEGATE_SESSION_PREFIX) ? { delegation_id: "deleg-test" } : {}) } }) },
        owner: { tenant_id: TENANT_A, person_id: OWNER },
        ownerGate: OWNER_GATE,
        incidents: { pool: db.appPool },
        ...(mode === "off" ? {} : { situationSignals }),
        ...(vision === undefined ? {} : { vision }),
        ...(options.ledger === true ? { toolLedger: { pool: db.appPool, gateway: LEDGER_REGISTRY } } : {}),
        ...(wiring.api !== null && options.withoutOwner !== true ? { ownerUi: wiring.api } : {}),
        ...(experience !== undefined ? { experienceLedger: experience.api } : {}),
        ...(state.kill === "absent" ? {} : { emergencyBrake: { killSwitch: brake, pool: db.appPool, readTimeoutMs: 2000 } })
      } as unknown as ApiDeps;
      const http = createApiServer(deps);
      await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
      const server: OwnerUiServer = {
        base: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, deps,
        setKillSwitch(next: KillSwitchState): void { state.kill = next; },
        ...(experience !== undefined ? { experience } : {}),
        close: async () => {
          await experience?.stop();
          await new Promise<void>((resolve) => { http.closeAllConnections(); http.close(() => resolve()); });
        }
      };
      servers.push(server);
      return server;
    },
    async post(base: string, path: string, body: unknown): Promise<ApiReply> {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const text = await res.text();
      let parsed: Json = {};
      try { parsed = JSON.parse(text) as Json; } catch { /* ikke JSON: kroppen står i `text` */ }
      return { status: res.status, body: parsed, headers: res.headers, text };
    },
    call(base: string, path: string, token: string | null, body: Record<string, unknown> = {}): Promise<ApiReply> {
      return world.post(base, path, token === null ? body : { grant_token: token, ...body });
    },
    async seedLedger(key: string, status: string, ageMinutes: number, over: LedgerSeed = {}): Promise<void> {
      await db.adminPool.query(
        `INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at, postcondition_reason, external_id)
         VALUES ($1, $2, $3, $4, $5, now() - make_interval(mins => $6::int), $7, $8)`,
        [over.tenant ?? TENANT_A, key, over.tool ?? "rt_c", over.action ?? "mutate", status, ageMinutes, over.reason ?? null, over.external ?? null]
      );
    },
    async resetAuditBaseline(): Promise<void> {
      auditBaseline = Number((await db.adminPool.query(`SELECT coalesce(max(audit_id), 0) AS id FROM audit_events`)).rows[0].id);
    },
    async audit(typePrefix = ""): Promise<Array<{ type: string; person_id: string; session_id: string | null; task_id: string | null; decision: string | null; payload: Json }>> {
      const rows = await db.adminPool.query(`SELECT type, person_id, session_id, task_id, decision, payload FROM audit_events WHERE tenant_id = $1 AND type LIKE $2 AND audit_id > $3 ORDER BY audit_id`, [TENANT_A, `${typePrefix}%`, auditBaseline]);
      return rows.rows as Array<{ type: string; person_id: string; session_id: string | null; task_id: string | null; decision: string | null; payload: Json }>;
    },
    async stop(): Promise<void> {
      for (const server of servers) await server.close();
      await db.stop();
    }
  };
  return world;
}

/**
 * Sidens fetch-svar for fake-DOM-flyten (`runPage`): enhetsbeviset, innrulleringen og `/session/authorize` besvares av testen (innrulleringen mot ekte `main.ts` bevises i den ekte nettleserflyten), og ALT annet sendes som en ekte
 * HTTP-forespørsel til den ekte tjeneren (ekte ruter, ekte database). `grantOver` lar en test gi grantet en annen autentiseringsstyrke/kanal; `intercept` svarer i stedet for tjeneren (utløpt grant, tapt svar m.m.).
 */
export interface PageRouteOptions {
  grantOver?: (space: string) => Partial<Grant>;
  intercept?: (call: { path: string; body: Record<string, unknown> }) => FetchAnswer | undefined | Promise<FetchAnswer | undefined>;
  /** Hvor lenge et utstedt grant varer (standard en time). */
  grantTtlMs?: number;
}
export interface PageRoute { route: ScriptedFetchRoute; issued: string[] }

export function pageRoute(world: OwnerUiWorld, server: OwnerUiServer, options: PageRouteOptions = {}): PageRoute {
  const issued: string[] = [];
  const route: ScriptedFetchRoute = async (call) => {
    const custom = await options.intercept?.(call);
    if (custom !== undefined) return custom;
    if (call.path === "/devices/challenge") return { body: { challenge: `utfordring-${issued.length + 1}` } };
    if (call.path === "/devices/register") return { body: { ok: true } };
    if (call.path === "/session/authorize") {
      const space = String(call.body["memory_space"]);
      const token = `tok-${issued.length + 1}-${space}`;
      issued.push(token);
      world.grants.set(token, world.grant({ memory_space: space, device_id: String(call.body["device_id"]), session_id: `s-page-${issued.length}`, ...(options.grantOver?.(space) ?? {}) }));
      return { body: { ok: true, grant: { grant_token: token, expires_at_ms: Date.now() + (options.grantTtlMs ?? 3_600_000) } } };
    }
    const reply = await world.post(server.base, call.path, call.body);
    return { status: reply.status, body: reply.body };
  };
  return { route, issued };
}
