import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations, type SignalDrainProc } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ErasureService } from "@jarvis/erasure";
import { IncidentService, ProducerRunStore, providerProducer, runIncidentProducers, schedulerProducer, type ProducerRunSummary } from "@jarvis/incidents";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { startDiagnosticIndexProjector } from "../src/diagnostic-index-wiring.ts";
import { connectorStatusesFromGateway } from "../src/incident-producers.ts";

/**
 * WP-DX3a FLYTTEST (flagg PÅ, ekte komposisjon, ekte Postgres som den begrensede app-rollen):
 * de EKTE produsentene (`runIncidentProducers` med `schedulerProducer` og `providerProducer` over den ekte statusavbildningen fra api-koblingen) åpner hendelser; prosjektoren startes gjennom den EKTE
 * koblingen (`startDiagnosticIndexProjector`) og kjører på sin egen timer (5 s, den laveste tillatte). Flagget AV: ingenting skrives og ingenting kobles. Til slutt slettes rommet med den ekte
 * `ErasureService`. Alt er syntetisk; ingen leverandør, ingen modell.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let incidents: IncidentService;
const A = "tenant-dx3fl-a";
const B = "tenant-dx3fl-b";
const OWNER = "person-dx3fl-owner";
const JOB = "business-events-sync";
const CONNECTION = "conn-dx3fl";
const TABLES = ["fault_fingerprints", "incident_fingerprint_matches", "incident_edges"] as const;
const health = new Map<string, { state: string; at: string; detail?: string }>();
const logLines: Array<Record<string, unknown>> = [];

/** Ett prosess-skall for signal-koordinatoren: lytterne kan utløses av testen, og ingenting dreper testprosessen. */
function fakeProc(): { proc: SignalDrainProc; signal: (name: "SIGTERM" | "SIGINT") => void; listeners: () => number; killed: string[] } {
  const handlers = new Map<string, () => void>();
  const killed: string[] = [];
  const proc = {
    pid: 4242,
    once: (name: string, fn: () => void) => { handlers.set(name, fn); return proc; },
    off: (name: string) => { handlers.delete(name); return proc; },
    kill: (_pid: number, name: string) => { killed.push(name); return true; },
    exit: () => undefined
  };
  return { proc: proc as unknown as SignalDrainProc, signal: (name) => handlers.get(name)?.(), listeners: () => handlers.size, killed };
}

const runProducers = (): Promise<ProducerRunSummary[]> => runIncidentProducers(
  { incidents, runs: new ProducerRunStore(app) }, A, "business",
  [schedulerProducer({ pool: app }), providerProducer({ readStatus: async () => connectorStatusesFromGateway({ health: health as never }) })]
);
const unavailable = () => { health.set(CONNECTION, { state: "unavailable", at: new Date().toISOString(), detail: "connection_error_503" }); };
const healthy = () => { health.set(CONNECTION, { state: "healthy", at: new Date().toISOString() }); };

async function until<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 40_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${what} (siste verdi ${JSON.stringify(value)})`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const totals = async (): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = ((await admin.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0] as { n: number }).n;
  return out;
};
const NONE = { fault_fingerprints: 0, incident_fingerprint_matches: 0, incident_edges: 0 };

const incidentOf = async (dedupeKey: string): Promise<string[]> =>
  ((await admin.query("SELECT incident_id FROM incidents WHERE tenant_id = $1 AND dedupe_key = $2 ORDER BY opened_at, incident_id", [A, dedupeKey])).rows as Array<{ incident_id: string }>).map((r) => r.incident_id);

/** Antall rader slik app-rollen SER dem med gitte tenant-/rom-GUC-er (RLS, ikke admin). */
async function visibleAs(tenantId: string, spaces: string): Promise<Record<string, number>> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', $2, true)", [tenantId, spaces]);
    const out: Record<string, number> = {};
    for (const t of TABLES) out[t] = ((await client.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0] as { n: number }).n;
    await client.query("COMMIT");
    return out;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx3fl-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_dx3fl LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_dx3fl");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}','A','business'), ('${B}','B','business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${A}'), ('${OWNER}','${B}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-dx3fl-a-business','${A}','business');
  `);
  await admin.query(
    `INSERT INTO scheduler_state (job_name, run_date, claimed_by, claimed_at, attempts, retry_after, last_error, completed_at)
     VALUES ($1, (now() AT TIME ZONE 'Europe/Oslo')::date, 'test', now() - interval '1 hour', 4, now() - interval '5 minutes', 'syntetisk feil', NULL)`,
    [JOB]
  );
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_dx3fl", password: "pw2" });
  incidents = new IncidentService(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("diagnoseindeksen ende til ende", () => {
  it("flagg AV (usatt, «false», «TRUE», «1»): koblingen returnerer ingenting, registrerer ingen lytter og skriver ingen rad - produsentene virker som før", async () => {
    unavailable();
    const summaries = await runProducers();
    expect(summaries.map((s) => [s.producer, s.status, s.opened])).toEqual([["scheduler", "ok", 1], ["provider", "ok", 1]]);
    const signals = fakeProc();
    for (const value of [undefined, "", "false", "TRUE", "1", "on", " true"]) {
      const handle = startDiagnosticIndexProjector({ pool: app, env: { JARVIS_DIAGNOSTIC_INDEX_ENABLED: value }, tenantId: A, proc: signals.proc, log: (l) => logLines.push(l) });
      expect(handle, String(value)).toBeUndefined();
    }
    expect(signals.listeners()).toBe(0);
    expect(logLines).toEqual([]);
    expect(await totals()).toEqual(NONE);
  });

  it("flagg PÅ: timeren projiserer de ekte hendelsene (avtrykk, treff, kant og revisjonsrad), og en ny feil etter løsning gir SAMME avtrykk, teller 2 og recurred_as", async () => {
    const signals = fakeProc();
    const handle = startDiagnosticIndexProjector({
      pool: app, env: { JARVIS_DIAGNOSTIC_INDEX_ENABLED: "true", JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS: "5000" }, tenantId: A, proc: signals.proc, log: (l) => logLines.push(l)
    });
    expect(handle).toBeDefined();
    try {
      await until("to treff fra timeren", totals, (t) => t["incident_fingerprint_matches"] === 2);
      const [first] = await incidentOf(`provider:${CONNECTION}`);
      const [scheduled] = await incidentOf(`scheduler:${JOB}`);
      const matches = (await admin.query("SELECT incident_id, outcome, fingerprint_id, signature_version FROM incident_fingerprint_matches WHERE tenant_id = $1 ORDER BY incident_id", [A])).rows as Array<{ incident_id: string; outcome: string; fingerprint_id: string; signature_version: number }>;
      expect(matches.map((m) => [m.incident_id, m.outcome, m.signature_version])).toEqual([first!, scheduled!].sort().map((id) => [id, "matched", 1]));
      const prints = (await admin.query("SELECT fingerprint_id, source_kind, subject_ref, dependency, occurrence_count, memory_space_id FROM fault_fingerprints WHERE tenant_id = $1 ORDER BY source_kind", [A])).rows;
      expect(prints).toMatchObject([
        { source_kind: "provider", subject_ref: CONNECTION, dependency: CONNECTION, occurrence_count: 1, memory_space_id: "business" },
        { source_kind: "scheduler", subject_ref: JOB, dependency: null, occurrence_count: 1, memory_space_id: "business" }
      ]);
      const edges = (await admin.query("SELECT from_incident_id, kind, to_kind, to_ref, basis, truth FROM incident_edges WHERE tenant_id = $1", [A])).rows;
      expect(edges).toEqual([{ from_incident_id: first, kind: "depends_on", to_kind: "component", to_ref: CONNECTION, basis: "same_dependency", truth: "PROVISIONAL" }]);
      const audit = (await admin.query("SELECT type, payload, person_id, actor_kind FROM audit_events WHERE tenant_id = $1 AND type LIKE 'diagnostic.%' AND payload->>'incident_id' = $2", [A, first])).rows as Array<{ type: string; payload: Record<string, unknown>; person_id: string; actor_kind: string }>;
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ type: "diagnostic.fingerprint_matched", person_id: "system", actor_kind: "system" });
      expect(Object.keys(audit[0]!.payload).sort()).toEqual(["edges", "fingerprint_id", "incident_id", "signature_version"]);
      expect(logLines.filter((l) => l["msg"] === "diagnostic_index_run")).toEqual([{ msg: "diagnostic_index_run", examined: 2, matched: 2, insufficient: 0, edges: 1, failed: 0 }]);

      // Tilkoblingen blir frisk (produsenten løser hendelsen), vinduet for gjenåpning går ut (simulert), og så svikter den igjen: nytt incident, samme feil.
      healthy();
      expect((await runProducers()).find((s) => s.producer === "provider")).toMatchObject({ resolved: 1 });
      await admin.query("UPDATE incidents SET updated_at = now() - interval '25 hours' WHERE incident_id = $1", [first]);
      unavailable();
      expect((await runProducers()).find((s) => s.producer === "provider")).toMatchObject({ opened: 1 });
      const ids = await incidentOf(`provider:${CONNECTION}`);
      expect(ids).toHaveLength(2);
      const second = ids.find((id) => id !== first)!;
      await until("treff for det nye incidentet", totals, (t) => t["incident_fingerprint_matches"] === 3);
      const provider = (await admin.query("SELECT fingerprint_id, occurrence_count FROM fault_fingerprints WHERE tenant_id = $1 AND source_kind = 'provider'", [A])).rows;
      expect(provider).toEqual([{ fingerprint_id: matches.find((m) => m.incident_id === first)!.fingerprint_id, occurrence_count: 2 }]);
      const newEdges = (await admin.query("SELECT from_incident_id, kind, to_kind, to_incident_id, basis, truth FROM incident_edges WHERE tenant_id = $1 AND from_incident_id = $2 AND kind = 'recurred_as'", [A, first])).rows;
      expect(newEdges).toEqual([{ from_incident_id: first, kind: "recurred_as", to_kind: "incident", to_incident_id: second, basis: "same_fingerprint", truth: "PROVISIONAL" }]);
      // Gjentatte runder gir ingen nye rader.
      const before = await totals();
      await handle!.tick();
      await handle!.tick();
      expect(await totals()).toEqual(before);
    } finally {
      await handle?.stop();
    }
    expect(signals.listeners()).toBe(0);
  }, 120_000);

  it("en hendelse som feiler ved lagring holdes tilbake mellom rundene (i koblingens minne); en omstart prøver den straks igjen", async () => {
    health.set("conn-dx3fl-stuck", { state: "unavailable", at: new Date().toISOString() });
    expect((await runProducers()).find((s) => s.producer === "provider")).toMatchObject({ opened: 1 });
    health.delete("conn-dx3fl-stuck");
    const [stuck] = await incidentOf("provider:conn-dx3fl-stuck");
    await admin.query(
      `CREATE FUNCTION dx3fl_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.incident_id = '${stuck}' THEN RAISE EXCEPTION 'syntetisk_feil'; END IF; RETURN NEW; END $$;
       CREATE TRIGGER dx3fl_fail BEFORE INSERT ON incident_fingerprint_matches FOR EACH ROW EXECUTE FUNCTION dx3fl_fail();`
    );
    // Lengste intervall: rundene kjøres kun av testen.
    const start = () => startDiagnosticIndexProjector({ pool: app, env: { JARVIS_DIAGNOSTIC_INDEX_ENABLED: "true", JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS: "600000" }, tenantId: A, proc: fakeProc().proc, log: () => undefined })!;
    const running = start();
    try {
      expect(await running.tick()).toMatchObject({ examined: 1, failed: 1 });
      expect(await running.tick()).toMatchObject({ examined: 0, failed: 0 });
    } finally {
      await running.stop();
      await admin.query("DROP TRIGGER dx3fl_fail ON incident_fingerprint_matches; DROP FUNCTION dx3fl_fail();");
    }
    const restarted = start();
    try {
      expect(await restarted.tick()).toMatchObject({ examined: 1, matched: 1, failed: 0 });
    } finally {
      await restarted.stop();
    }
  });

  it("en annen tenant og et annet rom ser ingenting (RLS), tenanten selv ser radene", async () => {
    const own = await visibleAs(A, "business");
    expect(Object.values(own).every((n) => n > 0), JSON.stringify(own)).toBe(true);
    expect(await visibleAs(B, "business")).toEqual(NONE);
    expect(await visibleAs(A, "personal")).toEqual(NONE);
  });

  it("nedstenging (SIGTERM) stopper timeren: en hendelse som kommer etterpå projiseres ikke", async () => {
    const signals = fakeProc();
    const handle = startDiagnosticIndexProjector({
      pool: app, env: { JARVIS_DIAGNOSTIC_INDEX_ENABLED: "true", JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS: "5000" }, tenantId: A, proc: signals.proc, log: (l) => logLines.push(l)
    });
    expect(signals.listeners()).toBe(2);
    signals.signal("SIGTERM");
    await until("signalet sendt videre", async () => signals.killed, (k) => k.length === 1, 10_000);
    expect(signals.killed).toEqual(["SIGTERM"]);
    const before = await totals();
    health.set("conn-dx3fl-after", { state: "unavailable", at: new Date().toISOString() });
    expect((await runProducers()).find((s) => s.producer === "provider")).toMatchObject({ opened: 1 });
    await new Promise((r) => setTimeout(r, 7_500));
    expect(await totals()).toEqual(before);
    health.delete("conn-dx3fl-after");
    await handle?.stop();
  }, 60_000);

  it("sletting av rommet (ekte ErasureService) etterlater ingen diagnoserad", async () => {
    expect((await totals())["fault_fingerprints"]).toBeGreaterThan(0);
    const service = new ErasureService(app, new PolicyGateway({
      devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [A, B] }
    }), new LocalHashEmbedding());
    const identity: IdentityContext = { person_id: OWNER, tenant_id: A, memory_space_id: "business", session_id: "sess-dx3fl", device_id: "dev-dx3fl", channel: "api", auth_strength: "active" };
    const result = await service.executeErasure({ scope: { type: "memory_space", tenant_id: A, memory_space_id: "business" }, requestId: "req-dx3fl-1", identity });
    expect(result.status, result.error).toBe("completed");
    expect(await totals()).toEqual(NONE);
  });
});
