// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { MC_SECEVENTS_ENV, SecurityEventsFlagInvalidError, securityEventsFlagState } from "@jarvis/contracts";
import { IndependentChannelAlertSink, NoopSecurityEventRecorder, SecurityEventRecorder, asSecurityStoreError, type SecurityEventRecorderPort } from "@jarvis/core";
import { createSecurityAlertChannel } from "./security-alert-channel.ts";

/**
 * WP-MC13a (HF3 MC-13 del a, K8): oppstarten av Security Event Plane i api-prosessen, KUN med `JARVIS_MC_SECEVENTS=true` (eksakt). Dette er den ENESTE lesingen av bryteren i apps/api/src (vakttest `wpmc13a-startup-wiring.test.ts`); worker er uendret.
 *
 * AV (usatt, tom eller `false`): ingenting skjer. Ingen databaselesing, ingen skriving, ingen kanal, ingen timer, ingen logglinje, ingen rute: runtime er den frosne no-op-fasaden, og prosessen er identisk med main (differensialtest).
 * UGYLDIG verdi (alt annet enn `true`, `false`, tom eller usatt, f.eks. `TRUE`, `1`, ` true`): oppstarten NEKTES med en kode (`security_events_flag_invalid`), aldri verdien: en sikkerhetskontroll skal ikke stille bli AV på grunn av en skrivefeil.
 * PÅ:
 *   1. Skjemavakten (fail closed): tabellene `security_events`/`security_alerts` finnes og runtime-rollen har akkurat de rettighetene recorderen trenger (migrasjon 164). Katalogspørring; ingen rad leses.
 *   2. `SecurityEventRecorder` over runtime-poolen, med den UAVHENGIGE kanalen (`IndependentChannelAlertSink`, miljø først og så hemmelighetsleverandøren) som levering. Plattform-scope-hendelser lagres i eierens systemtenant.
 *   3. Én statuslinje (kanalen er klar/ikke konfigurert/ugyldig; aldri verdier). En kanal som ikke er klar stopper IKKE oppstarten: hendelser og varsler lagres, og leveringen feiler synlig (`health_alert`, `channel_failure`) til kanalen er satt opp.
 *   4. Utboks-sveip hvert minutt (`dispatchPending`): leverer varsler som ikke kom ut (alvorsrang, lease, økende pause), melder utsatte (timebudsjett), oppgitte (kun lavalvor) og fastlåste (høy/kritisk: gis aldri opp, `health_alert`) varsler. Timeren er `unref` (holder aldri prosessen i live) og overlapper aldri seg selv.
 *
 * INGEN produsent er koblet i denne pakken (oppfølger-WP, docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md §HOOK POINTS): ingen hendelse skrives før en produsent kaller `recorder.record(...)`.
 */
export interface McSecurityEventsRuntime {
  readonly enabled: boolean;
  /** AV: no-op-fasaden (rører aldri databasen). PÅ: den ekte recorderen. */
  readonly recorder: SecurityEventRecorderPort;
  /** Stopper utboks-sveipet (nedstenging og tester). */
  readonly stop: () => void;
}

const NOOP_STOP = (): void => undefined;
export const MC_SECURITY_EVENTS_OFF: McSecurityEventsRuntime = Object.freeze({ enabled: false, recorder: new NoopSecurityEventRecorder(), stop: NOOP_STOP });

/** WP-SECFIX8 (H3): navn og effektiv modus til oversikten over vernebrytere (fortsatt den ENE lesingen av flagget; aldri verdien). */
export function securityEventsGuardMode(env: Readonly<Record<string, string | undefined>> = process.env): { name: string; mode: "on" | "off" | "invalid" } {
  return { name: MC_SECEVENTS_ENV, mode: securityEventsFlagState(env) };
}

/** Utboks-sveipets periode (ms). */
export const SECURITY_OUTBOX_SWEEP_MS = 60_000;

/** Skjemavakten feilet (migrasjon 164 mangler eller runtime-rollen har ikke rettighetene). Kun kode og NAVN (tabeller, `tabell:rettighet`), aldri en verdi. */
export class SecurityEventsStartupError extends Error {
  constructor(readonly code: "schema_missing" | "privilege_missing", readonly names: readonly string[]) {
    super(`security_events_startup_failed:${code}:${names.join(",")}`);
    this.name = "SecurityEventsStartupError";
  }
}

/** De rettighetene recorderen trenger, og ingen flere (hendelser er append-only; varsler har kun den vaktede UPDATE). */
const REQUIRED_PRIVILEGES: ReadonlyArray<readonly [string, string]> = [
  ["security_events", "SELECT"], ["security_events", "INSERT"], ["security_alerts", "SELECT"], ["security_alerts", "INSERT"], ["security_alerts", "UPDATE"]
];

/** Katalogspørring (ingen rad i tabellene leses): tabellene finnes, og runtime-rollen har de påkrevde rettighetene. Kaster `SecurityEventsStartupError`; en databasefeil kaster videre. */
export async function assertSecurityEventSchema(pool: Pick<pg.Pool, "query">): Promise<void> {
  const res = await pool.query(
    `SELECT p.tbl, p.priv, to_regclass('public.' || p.tbl) IS NOT NULL AS present,
            COALESCE(has_table_privilege(current_user, to_regclass('public.' || p.tbl), p.priv), false) AS granted
       FROM unnest($1::text[], $2::text[]) AS p(tbl, priv)`,
    [REQUIRED_PRIVILEGES.map((p) => p[0]), REQUIRED_PRIVILEGES.map((p) => p[1])]
  );
  const rows = res.rows as Array<{ tbl: string; priv: string; present: boolean; granted: boolean }>;
  if (rows.length !== REQUIRED_PRIVILEGES.length) throw new SecurityEventsStartupError("schema_missing", ["security_events", "security_alerts"]);
  const missing = [...new Set(rows.filter((r) => !r.present).map((r) => r.tbl))].sort();
  if (missing.length > 0) throw new SecurityEventsStartupError("schema_missing", missing);
  const denied = rows.filter((r) => !r.granted).map((r) => `${r.tbl}:${r.priv}`);
  if (denied.length > 0) throw new SecurityEventsStartupError("privilege_missing", denied);
}

export interface McSecurityEventsStartupArgs {
  pool: pg.Pool;
  /** Eierens SYSTEMTENANT: lagringsstedet for plattform-scope-hendelser (ekte plattformplan er MC9). */
  platformTenantId: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Valgfri hemmelighetsleverandør for kanalens mottaker og nøkkel (etter miljøet). */
  secretProvider?: { get(ref: string): Promise<string | null | undefined> };
  log?: (line: Record<string, unknown>) => void;
  /** Kun tester. */
  sweepIntervalMs?: number;
}

/** Kaster ved en ugyldig flaggverdi, en skjemafeil eller en databasefeil (kalleren avgjør hva det betyr; `mcSecurityEventsOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startMcSecurityEvents(args: McSecurityEventsStartupArgs): Promise<McSecurityEventsRuntime> {
  const env = args.env ?? process.env;
  const state = securityEventsFlagState(env);
  if (state === "off") return MC_SECURITY_EVENTS_OFF;
  if (state === "invalid") throw new SecurityEventsFlagInvalidError();

  await assertSecurityEventSchema(args.pool);
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const channel = createSecurityAlertChannel({ env, ...(args.secretProvider === undefined ? {} : { secretProvider: args.secretProvider }) });
  const recorder = new SecurityEventRecorder({ pool: args.pool, platformTenantId: args.platformTenantId, sink: new IndependentChannelAlertSink({ channel }), log });

  const status = await channel.status();
  log({ msg: "mc_security_events_enabled", channel: status.status, ...(status.status === "configured" ? { channel_kind: status.kind } : {}), ...(status.status === "invalid" || status.status === "unavailable" ? { channel_code: status.code } : {}) });
  if (status.status !== "configured") {
    log({ msg: "mc_security_events_channel_not_ready", effect: "hendelser og varsler lagres; leveringen feiler synlig (health_alert); høye og kritiske varsler gis aldri opp og sendes av utboks-sveipet (minst én gang) så snart kanalen er satt opp, mens lavalvor-varsler kan oppgis synlig etter 8 forsøk eller 24 timer", fix: "JARVIS_SECEVENTS_* og ops/nas/security-channel-selftest.sh (docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md)" });
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    recorder.dispatchPending().then(
      (summary) => {
        if (summary.attempted + summary.deferred + summary.abandoned + summary.stalled + summary.failed > 0) {
          log({ msg: "security_outbox_sweep", attempted: summary.attempted, delivered: summary.delivered, failed: summary.failed, deferred: summary.deferred, abandoned: summary.abandoned, stalled: summary.stalled, codes: summary.codes, intents: summary.intents });
        }
      },
      (err: unknown) => log({ msg: "security_outbox_sweep_failed", code: asSecurityStoreError(err).sqlstate ?? "unknown" })
    ).finally(() => {
      running = false;
    });
  }, args.sweepIntervalMs ?? SECURITY_OUTBOX_SWEEP_MS);
  timer.unref();
  return { enabled: true, recorder, stop: () => clearInterval(timer) };
}

/** Prosess-inngangen (api): en ugyldig flaggverdi, en skjemafeil eller en feil under oppstarten avslutter prosessen (kode 1) med en kode - aldri verdien, aldri en feiltekst. Ingen stille delvis oppstart. */
export async function mcSecurityEventsOrExit(
  pool: pg.Pool,
  platformTenantId: string,
  secretProvider?: { get(ref: string): Promise<string | null | undefined> },
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<McSecurityEventsRuntime> {
  try {
    return await startMcSecurityEvents({ pool, platformTenantId, env, ...(secretProvider === undefined ? {} : { secretProvider }) });
  } catch (err) {
    if (err instanceof SecurityEventsFlagInvalidError) {
      console.error(JSON.stringify({ msg: "security_events_flag_invalid_refusing_to_start", code: err.code, hint: "JARVIS_MC_SECEVENTS: kun true, false, tom eller usatt er gyldig" }));
    } else if (err instanceof SecurityEventsStartupError) {
      console.error(JSON.stringify({ msg: "mc_security_events_startup_failed_refusing_to_start", code: err.code, names: err.names, hint: "er migrasjon 164 kjørt? (docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md)" }));
    } else {
      console.error(JSON.stringify({ msg: "mc_security_events_startup_failed_refusing_to_start", code: asSecurityStoreError(err).sqlstate ?? "unknown", hint: "er migrasjon 164 kjørt? (docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md)" }));
    }
    process.exit(1);
  }
}
