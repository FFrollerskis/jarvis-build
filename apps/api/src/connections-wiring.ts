import type pg from "pg";
import {
  connectionsConfigProblems, connectionsMode, parseVaultEnvironment,
  type ConnectionSignal, type ConnectionSignalSink, type ConnectionsConfigProblem, type ConnectionsMode, type ConnectorCatalog, type VaultEnvironment
} from "@jarvis/contracts";
import {
  ConnectionAccessGate, ConnectionInvalidationPoller, ConnectionInvalidator, PgConnectionAuditSink, PgConnectionReader, PgConnectionStatusSource, redactForLog,
  type ConnectionGate, type ConnectionInvalidReport
} from "@jarvis/core";
import { invalidateAllAccessTokenCaches } from "@jarvis/tool-gateway";
import { connectorCatalogFromRegistry } from "./connections-catalog.ts";
import { sinksForCaches, type ProcessCaches } from "./connections-sinks.ts";

/**
 * WP-MC6a (HF3 MC-6 del a, K9): oppstarten av tilkoblingsregisteret (org-scopet frys/revoke i Tool Gateway, cache-invalidering via hendelseskøen, EV-17-kilden) i api- OG worker-prosessen, KUN med `JARVIS_MC_CONNECTIONS=observe` eller `enforce` (eksakt). Flagget leses ÉN gang per
 * prosess, her (og i den rene kontrollen i kontrakten).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, ingen endring, `gateway` er et tomt objekt (spres inn i `ToolGateway` uten effekt), ingen poller og ingen EV-17-kilde, så prosessen er identisk med main (ingen ny lesing, ingen ny avslagskode, samme SQL).
 * UKJENT verdi (en skrivefeil, `Enforce`, `true`): api OG worker nekter å starte (kode 1), og meldingen bærer kun problemkoden, aldri verdien. PÅ: `JARVIS_ENV` MÅ være et lukket miljø (`dev|staging|prod|recovery`; usatt/ukjent stopper oppstarten), og migrasjon 175 og 176 MÅ være kjørt.
 *   - `observe`: porten beregner og reviderer `connection.would_deny` (+ signal) men returnerer alltid `legacy`; atferden er uendret. Pollerne kjører likevel (en tilbakekalling eieren selv gjorde via CLI-en skal invalidere cacher uansett modus).
 *   - `enforce`: et kall som treffer en REGISTRERT tilkobling som ikke er tilgjengelig nektes med den ene koden `connection_unavailable`; uregistrerte tilkoblinger er legacy for alltid.
 * Registeret SKRIVES kun av admin-CLI-en i `migrate`-tjenesten (`ops/nas/connections.sh`); denne prosessen bruker runtime-poolen (kun lesing). Se docs/runbooks/WPMC6A_CONNECTIONS.md.
 */
export type ConnectionsProcessKind = "api" | "worker";

export interface ConnectionsRuntime {
  readonly mode: ConnectionsMode;
  readonly enabled: boolean;
  /** Prosessens validerte miljø (kun når flagget er PÅ). */
  readonly environment: VaultEnvironment | undefined;
  /** Valg til `new ToolGateway(..., { ...runtime.connections.gateway })`: `{}` med flagget AV. */
  readonly gateway: { connections?: ConnectionGate };
  /** EV-17-kilden for tilkoblingsstatus (observe/enforce); `undefined` med flagget AV (EV-17-seksjonen er da uendret). Kun lesing over registeret. */
  readonly connectionStatus: PgConnectionStatusSource | undefined;
  /** Kobler prosessens cacher til invalideringen (identitet, OAuth, helse, GitHub). Kalles ÉN gang etter at gatewayen er konstruert; en no-op med flagget AV. */
  attachCaches(caches: ProcessCaches): readonly string[];
  /** Starter hendelseskøen (poller). Idempotent; en no-op med flagget AV. */
  start(): void;
  /** Stopper pollerne (tester og nedstenging). En no-op med flagget AV. */
  dispose(): void;
  /** Én runde av hendelseskøen nå (tester og drift); en tom no-op med flagget AV. */
  pollOnce(): Promise<{ readonly events_seen: number; readonly invalidated: number; readonly partial: number; readonly failed: boolean }>;
}

const noop = (): void => undefined;
export const CONNECTIONS_OFF: ConnectionsRuntime = Object.freeze({
  mode: "off", enabled: false, environment: undefined, gateway: Object.freeze({}), connectionStatus: undefined, attachCaches: () => [], start: noop, dispose: noop,
  pollOnce: async () => ({ events_seen: 0, invalidated: 0, partial: 0, failed: false })
});

/**
 * Cachene en api-/worker-prosess faktisk har (K5 pkt. 3): OAuth-tokencachene (prosessbrede), `ToolGateway.health` og GitHub-installasjonstokenet (når App-autentisering er konfigurert). `identity` er maskinidentitetsleverandøren når prosessen har en
 * (ingen produksjonskilde ennå: BLOCKED_EXTERNAL/MC9 i MC5b; da er det ingen identitetscache å invalidere).
 */
export function standardProcessCaches(parts: { health: { delete(key: string): boolean; clear(): void }; github?: { invalidate(): void } | undefined; identity?: { invalidateTenant(tenantId: string, environment?: string): number } | undefined }): ProcessCaches {
  return { health: parts.health, github: parts.github, identity: parts.identity, oauth: invalidateAllAccessTokenCaches };
}

/** Høyst én logglinje per rad og time for en rad som ikke var fullt gyldig (en forgiftet rad leses ved hvert kall). */
const INVALID_ROW_LOG_INTERVAL_MS = 3_600_000;
const INVALID_ROW_LOG_MAX_KEYS = 256;

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class ConnectionsConfigError extends Error {
  constructor(readonly problems: readonly ConnectionsConfigProblem[]) {
    super(`connections_config_invalid: ${problems.join(",")}`);
    this.name = "ConnectionsConfigError";
  }
}

const CONFIG_HINT = "JARVIS_MC_CONNECTIONS må være off, observe eller enforce; med observe/enforce må JARVIS_ENV være dev, staging, prod eller recovery, og migrasjon 175/176 må være kjørt (docs/runbooks/WPMC6A_CONNECTIONS.md)";

/** Ren kontroll av miljøet (ingen database): kaster `ConnectionsConfigError` ved en ukjent modus eller et manglende/ukjent miljø (PÅ). AV og tom kaster aldri. */
export function assertConnectionsConfig(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const problems = connectionsConfigProblems(env);
  if (problems.length > 0) throw new ConnectionsConfigError(problems);
}

/** Signalmottakeren i produksjon: en strukturert loggline (kun faste koder og id-er; aldri verdi eller lokator). MC13a-kobling (Security Event Plane) kommer med hook-pakken; en feil i mottakeren kan aldri endre en avgjørelse. */
export function loggingConnectionSignalSink(log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line))): ConnectionSignalSink {
  return { emit: (signal: ConnectionSignal) => { log({ msg: "connection_signal", ...signal }); } };
}

export interface ConnectionsStartupArgs {
  pool: pg.Pool;
  processKind: ConnectionsProcessKind;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: Record<string, unknown>) => void;
  signals?: ConnectionSignalSink;
  /** Overstyrer katalogen (tester); i drift bygges den av `CONNECTOR_REGISTRY`. */
  catalog?: ConnectorCatalog;
  /** Pollintervall (standard 10 s; tester setter et annet). */
  pollIntervalMs?: number;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (`connectionsOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startConnections(args: ConnectionsStartupArgs): Promise<ConnectionsRuntime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  assertConnectionsConfig(env);
  const mode = connectionsMode(env);
  if (mode === "off") return CONNECTIONS_OFF;
  const environment = parseVaultEnvironment(env["JARVIS_ENV"]);
  if (environment === null) throw new ConnectionsConfigError(["connections_environment_invalid"]); // utilgjengelig etter assertConnectionsConfig, men aldri en stille antakelse
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  // Migrasjon 175/176: tabellene finnes? En feil her (42P01) betyr at `migrate` ikke er kjørt; aldri tolket som «alt i orden».
  await args.pool.query("SELECT connection_id, tenant_id, environment, mode, connector_id, status, verification_status FROM service_connections LIMIT 0");
  await args.pool.query("SELECT event_id, connection_id, to_status FROM service_connection_events LIMIT 0");
  await args.pool.query("SELECT verification_id, tenant_id, provider, status, blocks FROM provider_verifications LIMIT 0");
  await args.pool.query("SELECT event_id, verification_id, to_status FROM provider_verification_events LIMIT 0");
  // En rad som ikke var fullt gyldig leses som ukjent (aldri et kast); meldingen går til loggen (kun id, art og kolonnenavn), høyst én gang per rad og time.
  const invalidSeen = new Map<string, number>();
  const onInvalid = (report: ConnectionInvalidReport): void => {
    const key = report.connection_id ?? "-";
    const at = Date.now();
    const last = invalidSeen.get(key);
    if (last !== undefined && at - last < INVALID_ROW_LOG_INTERVAL_MS) return;
    if (invalidSeen.size >= INVALID_ROW_LOG_MAX_KEYS) {
      const oldest = invalidSeen.keys().next();
      if (oldest.done !== true) invalidSeen.delete(oldest.value);
    }
    invalidSeen.set(key, at);
    log({ msg: "mc_connections_row_invalid", connection_id: report.connection_id, kind: report.kind, columns: report.columns });
  };
  const catalog = args.catalog ?? connectorCatalogFromRegistry();
  const signals = args.signals ?? loggingConnectionSignalSink(log);
  const gate = new ConnectionAccessGate({
    mode, environment, catalog, reader: new PgConnectionReader(args.pool, { onInvalid }), audit: new PgConnectionAuditSink(args.pool), signals
  });
  const invalidator = new ConnectionInvalidator();
  const poller = new ConnectionInvalidationPoller(
    { pool: args.pool, invalidator, catalog, signals, processName: args.processKind, onInvalid, log },
    { ...(args.pollIntervalMs !== undefined ? { intervalMs: args.pollIntervalMs } : {}) }
  );
  log({ msg: "mc_connections_enabled", mode, environment, process: args.processKind, connectors: catalog.entries.size });
  return {
    mode, enabled: true, environment, gateway: { connections: gate }, connectionStatus: new PgConnectionStatusSource(args.pool, { environment, onInvalid }),
    attachCaches: (caches: ProcessCaches): readonly string[] => {
      const sinks = sinksForCaches(caches);
      for (const sink of sinks) invalidator.register(sink);
      log({ msg: "mc_connections_caches_attached", sinks: sinks.map((s) => s.name) });
      return sinks.map((s) => s.name);
    },
    start: () => poller.start(),
    dispose: () => poller.stop(),
    pollOnce: async () => {
      const round = await poller.pollOnce();
      return { events_seen: round.events_seen, invalidated: round.invalidated, partial: round.partial, failed: round.failed };
    }
  };
}

/** Prosess-inngangen (api og worker): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function connectionsOrExit(
  pool: pg.Pool, processKind: ConnectionsProcessKind, env: Readonly<Record<string, string | undefined>> = process.env, extra: Pick<ConnectionsStartupArgs, "signals" | "log" | "catalog"> = {}
): Promise<ConnectionsRuntime> {
  try {
    return await startConnections({ pool, processKind, env, ...extra });
  } catch (err) {
    if (err instanceof ConnectionsConfigError) {
      console.error(JSON.stringify({ msg: "mc_connections_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else {
      // Feilteksten kan komme fra databasedriveren (tilkoblingsstreng, vertsnavn): alltid gjennom den ene loggredaksjonen (skann først, kutt sist).
      console.error(JSON.stringify({ msg: "mc_connections_startup_failed_refusing_to_start", detail: redactForLog(err, 200), hint: "er migrasjon 175 og 176 kjørt? (docs/runbooks/WPMC6A_CONNECTIONS.md)" }));
    }
    process.exit(1);
  }
}
