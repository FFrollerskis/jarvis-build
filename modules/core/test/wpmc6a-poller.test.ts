import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionInvalidationPoller, ConnectionInvalidator, MAX_POLL_PAGES_PER_TENANT, type ConnectionInvalidationPollerOptions, type ConnectionInvalidationSink } from "../src/index.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";
import { RecordingConnectionSignalSink, RecordingInvalidationSink, testCatalog } from "./support/connections-fakes.ts";

/**
 * WP-MC6a (K5 pkt. 3, A6): `ConnectionInvalidator` (sinker bundet i tid, delvis er synlig) og `ConnectionInvalidationPoller` (hendelseskøen api og worker kjører mot `service_connection_events`) mot ekte Postgres med RUNTIME-rollen: kun begrensende hendelser,
 * dedupe, nøkkelsidering uten sulting, gjenforsøk, synlig delvis ved varig feil, tidsavbrudd, vindu som følger klokken, lesefeil og start/stopp. Alt sammensatt.
 */
let kit: ConnectionsKit;
const catalog = testCatalog();

let tenantSeq = 0;
async function freshTenant(): Promise<string> {
  const tenant = `tenant-p${++tenantSeq}`;
  await kit.addTenant(tenant);
  return tenant;
}

interface PollerRig {
  poller: ConnectionInvalidationPoller;
  signals: RecordingConnectionSignalSink;
  logs: Array<Record<string, unknown>>;
}

function rig(tenants: readonly string[] | null, sinks: readonly ConnectionInvalidationSink[], options: ConnectionInvalidationPollerOptions & { now?: () => Date; sinkTimeoutMs?: number; pool?: pg.Pool } = {}): PollerRig {
  const signals = new RecordingConnectionSignalSink();
  const logs: Array<Record<string, unknown>> = [];
  const { now, sinkTimeoutMs, pool, ...pollerOptions } = options;
  const poller = new ConnectionInvalidationPoller(
    {
      pool: pool ?? kit.db.app, invalidator: new ConnectionInvalidator(sinks, sinkTimeoutMs !== undefined ? { sinkTimeoutMs } : {}), catalog, signals, processName: "api", log: (l) => void logs.push(l),
      ...(tenants !== null ? { listTenants: async () => tenants } : {}), ...(now !== undefined ? { now } : {})
    },
    pollerOptions
  );
  return { poller, signals, logs };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-poll", []);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("A: ConnectionInvalidator", () => {
  it("kjører ALLE sinker (en feil stopper aldri de andre) og er kun komplett når hver svarte ok; ingen sinker er IKKE komplett (aldri et stille ok)", async () => {
    const target = {
      tenant_id: "t", connection_id: "conn_" + "a".repeat(26), environment: "prod", connector_id: "slack", mode: "organization_owned", to_status: "revoked", reason: "leak", tool_ids: ["slack"], secret_ref_id: null
    } as const;
    expect(await new ConnectionInvalidator([]).run(target)).toEqual({ sinks: [], complete: false });
    const ok = new RecordingInvalidationSink("cache_a");
    const bad = new RecordingInvalidationSink("cache_b", { fail: true });
    const hang = new RecordingInvalidationSink("cache_c", { hang: true });
    const ok2 = new RecordingInvalidationSink("cache_d");
    const report = await new ConnectionInvalidator([ok, bad, hang, ok2], { sinkTimeoutMs: 40 }).run(target);
    expect(report).toEqual({ sinks: [{ sink: "cache_a", outcome: "ok" }, { sink: "cache_b", outcome: "failed" }, { sink: "cache_c", outcome: "timeout" }, { sink: "cache_d", outcome: "ok" }], complete: false });
    expect(ok2.targets).toHaveLength(1);
    expect((await new ConnectionInvalidator([ok, ok2]).run(target)).complete).toBe(true);
  });

  it("en async sink som avviser og en sink som kaster synkront er begge «failed»; et sent avslag etter tidsgrensen gir ingen ubehandlet avvisning", async () => {
    const unhandled: unknown[] = [];
    const handler = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", handler);
    try {
      const lateReject: ConnectionInvalidationSink = { name: "late_reject", invalidate: () => new Promise<void>((_, reject) => setTimeout(() => reject(new Error("late")), 80)) };
      const asyncReject: ConnectionInvalidationSink = { name: "async_reject", invalidate: () => Promise.reject(new Error("nope")) };
      const syncThrow: ConnectionInvalidationSink = { name: "sync_throw", invalidate: () => { throw new Error("nope"); } };
      const report = await new ConnectionInvalidator([lateReject, asyncReject, syncThrow], { sinkTimeoutMs: 20 }).run({
        tenant_id: "t", connection_id: "conn_" + "a".repeat(26), environment: null, connector_id: null, mode: null, to_status: "suspended", reason: "owner_decision", tool_ids: [], secret_ref_id: null
      });
      expect(report.sinks.map((s) => s.outcome)).toEqual(["timeout", "failed", "failed"]);
      await sleep(150);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", handler);
    }
  });

  it("sinknavn må ha en lukket form og være unike (en programmeringsfeil ellers)", () => {
    const inv = new ConnectionInvalidator([new RecordingInvalidationSink("cache_a")]);
    expect(() => inv.register(new RecordingInvalidationSink("cache_a"))).toThrow("invalidation_sink_duplicate");
    for (const bad of ["", "A", "1x", "has space", "x", "a".repeat(41), "a-b"]) expect(() => inv.register({ name: bad, invalidate: () => undefined }), bad).toThrow("invalidation_sink_name_invalid");
    expect(inv.sinkNames).toEqual(["cache_a"]);
  });
});

describe("B: hendelseskøen", () => {
  it("en tilbakekalling når sinkene med et mål uten verdi (connector, verktøy-id-er, miljø, modus, årsak); revisjon connection.invalidation_done; en ny runde kjører den IKKE om igjen (dedupe)", async () => {
    const t = await freshTenant();
    const a = new RecordingInvalidationSink("cache_a");
    const b = new RecordingInvalidationSink("cache_b");
    const { poller } = rig([t], [a, b]);
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const first = await poller.pollOnce();
    expect(first).toMatchObject({ tenants: 1, events_seen: 1, invalidated: 1, retried: 0, partial: 0, backlog: 0, failed: false });
    for (const sink of [a, b]) {
      expect(sink.targets).toEqual([{
        tenant_id: t, connection_id: row.connection_id, environment: "prod", connector_id: "slack", mode: "organization_owned", to_status: "revoked", reason: "leak", tool_ids: ["slack"], secret_ref_id: row.secret_ref_id
      }]);
    }
    const done = await kit.auditRows(t, "connection.invalidation_done");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ decision: "ALLOW", reason: "invalidated", person_id: "system" });
    expect(done[0]!.payload).toEqual({ connection_id: row.connection_id, to_status: "revoked", reason_code: "leak", attempts: 1, sinks: [{ sink: "cache_a", outcome: "ok" }, { sink: "cache_b", outcome: "ok" }], process: "api" });
    const second = await poller.pollOnce();
    expect(second).toMatchObject({ events_seen: 0, invalidated: 0 });
    expect(a.targets).toHaveLength(1);
    expect(await kit.auditRows(t, "connection.invalidation_done")).toHaveLength(1);
  });

  it("kun BEGRENSENDE hendelser (suspended, revoked, retired) kjører sinkene; registrering, lenking, verifisering, aktivering, degradering, gjenoppretting og gjenopptakelse gjør det ikke", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig([t], [sink]);
    const row = await kit.active({ tenant_id: t });
    await kit.registry.markDegraded(t, row.connection_id, "rotation_overdue", ACTOR);
    await kit.registry.markRecovered(t, row.connection_id, ACTOR);
    await kit.registry.recordVerification(t, row.connection_id, { outcome: "verified", expires_at: new Date(Date.now() + 86_400_000) }, ACTOR);
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 0 });
    await kit.registry.suspend(t, row.connection_id, "owner_decision", ACTOR);
    await poller.pollOnce();
    await kit.registry.resume(t, row.connection_id, "owner_decision", ACTOR);
    await poller.pollOnce();
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    await kit.registry.retire(t, row.connection_id, "owner_decision", ACTOR);
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 2, invalidated: 2 });
    expect(sink.targets.map((x) => x.to_status)).toEqual(["suspended", "revoked", "retired"]);
  });

  it("en tilkobling som er avviklet i en annen tenant påvirker ikke: hver tenant leses i sin egen kontekst, og målet bærer riktig tenant", async () => {
    const t1 = await freshTenant();
    const t2 = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig([t1, t2], [sink]);
    const r1 = await kit.active({ tenant_id: t1 });
    const r2 = await kit.active({ tenant_id: t2, connector_id: "gmail" });
    await kit.registry.revoke(t1, r1.connection_id, "leak", ACTOR);
    await kit.registry.revoke(t2, r2.connection_id, "leak", ACTOR);
    expect(await poller.pollOnce()).toMatchObject({ tenants: 2, events_seen: 2, invalidated: 2 });
    expect(sink.targets.map((x) => [x.tenant_id, x.connector_id]).sort()).toEqual([[t1, "slack"], [t2, "gmail"]].sort());
    expect(await kit.auditRows(t1, "connection.invalidation_done")).toHaveLength(1);
    expect(await kit.auditRows(t2, "connection.invalidation_done")).toHaveLength(1);
  });

  it("tenantkatalogen: uten listTenants brukes den RLS-trygge katalogen (runtime-rollen), og alle tenanter nås", async () => {
    const t1 = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig(null, [sink]);
    const row = await kit.active({ tenant_id: t1 });
    await kit.registry.revoke(t1, row.connection_id, "leak", ACTOR);
    const out = await poller.pollOnce();
    expect(out.failed).toBe(false);
    expect(out.tenants).toBeGreaterThanOrEqual(1);
    expect(sink.targets.filter((x) => x.tenant_id === t1)).toHaveLength(1);
  });

  it("ingen sinker i denne prosessen: hendelsen er ferdig uten merknad (ingen revisjon), og kjøres ikke om igjen", async () => {
    const t = await freshTenant();
    const { poller } = rig([t], []);
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 1, invalidated: 1, partial: 0 });
    expect(await kit.auditCount(t, "connection.invalidation")).toBe(0);
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 0 });
  });

  it("en hendelse med en ukjent til-status behandles som den strengeste (revoked), aldri som en mildere; kjente statuser beholdes (rader fra en etterlignet pool)", async () => {
    const sink = new RecordingInvalidationSink("cache_a");
    const stamp = new Date().toISOString();
    const rawEvent = (n: number, to: string): Record<string, unknown> => ({ event_id: `sce-fake-${n}`, connection_id: `conn_${String.fromCharCode(96 + n).repeat(26)}`, to_status: to, reason_code: "leak", occurred_at: stamp, occurred_key: stamp });
    const raws = [rawEvent(1, "suspended"), rawEvent(2, "retired"), rawEvent(3, "revoked"), rawEvent(4, "paused")];
    const fakePool = {
      connect: async () => ({
        query: async (sql: string) => (/FROM service_connection_events/.test(sql) ? { rows: raws, rowCount: raws.length } : { rows: [], rowCount: 0 }),
        release: () => undefined
      })
    } as unknown as pg.Pool;
    const poller = new ConnectionInvalidationPoller(
      { pool: fakePool, invalidator: new ConnectionInvalidator([sink]), catalog, signals: new RecordingConnectionSignalSink(), processName: "api", listTenants: async () => ["tenant-fake"], audit: { record: async () => undefined }, now: () => new Date(Date.parse(stamp) + 1000) },
      { overlapMs: 60_000 }
    );
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 4, invalidated: 4 });
    expect(sink.targets.map((t) => t.to_status)).toEqual(["suspended", "retired", "revoked", "revoked"]);
    // en rad som ikke finnes gir et bredt mål (ukjent connector, ingen verktøy)
    expect(sink.targets.every((t) => t.connector_id === null && t.tool_ids.length === 0)).toBe(true);
  });

  it("en rad som ikke lar seg tolke: målet har ukjent connector og ingen verktøy (sinkene invaliderer BREDERE, aldri smalere)", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig([t], [sink]);
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    await kit.poison(row.connection_id, "created_at = 'infinity'");
    await poller.pollOnce();
    expect(sink.targets).toEqual([{ tenant_id: t, connection_id: row.connection_id, environment: null, connector_id: null, mode: null, to_status: "revoked", reason: "leak", tool_ids: [], secret_ref_id: null }]);
  });
});

describe("C: gjenforsøk, delvis og tidsavbrudd er SYNLIG", () => {
  it("en sink som feiler to ganger og så lykkes: gjenforsøkt i hver runde, ferdig på tredje forsøk (attempts: 3), ingen delvis-revisjon; de andre sinkene kjøres hver gang (idempotent)", async () => {
    const t = await freshTenant();
    const a = new RecordingInvalidationSink("cache_a");
    const b = new RecordingInvalidationSink("cache_b", { failTimes: 2 });
    const { poller, signals } = rig([t], [a, b]);
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 1, invalidated: 0, retried: 0, partial: 0 });
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 0, retried: 1, invalidated: 0 });
    expect(await poller.pollOnce()).toMatchObject({ retried: 1, invalidated: 1 });
    expect(a.targets).toHaveLength(3);
    expect(b.targets).toHaveLength(3);
    const done = await kit.auditRows(t, "connection.invalidation_done");
    expect(done).toHaveLength(1);
    expect(done[0]!.payload["attempts"]).toBe(3);
    expect(await kit.auditRows(t, "connection.invalidation_partial")).toHaveLength(0);
    expect(signals.signals).toHaveLength(0);
    expect(await poller.pollOnce()).toMatchObject({ retried: 0, invalidated: 0 });
  });

  it("en sink som feiler varig: etter maxAttempts meldes det DELVIS (revisjon DENY + signal + logg med sinkutfall), og hendelsen prøves ikke om igjen", async () => {
    const t = await freshTenant();
    const a = new RecordingInvalidationSink("cache_a");
    const b = new RecordingInvalidationSink("cache_b", { fail: true });
    const { poller, signals, logs } = rig([t], [a, b], { maxAttempts: 3 });
    const row = await kit.active({ tenant_id: t });
    await kit.registry.suspend(t, row.connection_id, "incident_suspected", ACTOR);
    await poller.pollOnce();
    await poller.pollOnce();
    expect(await poller.pollOnce()).toMatchObject({ partial: 1, invalidated: 0 });
    const partial = await kit.auditRows(t, "connection.invalidation_partial");
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({ decision: "DENY", reason: "sink_failed" });
    expect(partial[0]!.payload).toMatchObject({ connection_id: row.connection_id, to_status: "suspended", reason_code: "incident_suspected", attempts: 3, sinks: [{ sink: "cache_a", outcome: "ok" }, { sink: "cache_b", outcome: "failed" }] });
    expect(signals.signals).toEqual([expect.objectContaining({ kind: "invalidation_partial", tenant_id: t, code: "sink_failed", connection_id: row.connection_id, connector_id: "slack", environment: "prod" })]);
    expect(logs.find((l) => l["msg"] === "connection_invalidation_partial")).toMatchObject({ connection_id: row.connection_id, sinks: [{ sink: "cache_a", outcome: "ok" }, { sink: "cache_b", outcome: "failed" }] });
    const callsBefore = b.targets.length;
    await poller.pollOnce();
    await poller.pollOnce();
    expect(b.targets).toHaveLength(callsBefore);
    expect(await kit.auditRows(t, "connection.invalidation_done")).toHaveLength(0);
  });

  it("en sink som henger gir tidsavbrudd (bundet i tid) og meldes delvis; runden henger aldri", async () => {
    const t = await freshTenant();
    const hang = new RecordingInvalidationSink("cache_hang", { hang: true });
    const { poller } = rig([t], [hang], { maxAttempts: 1, sinkTimeoutMs: 30 });
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const started = Date.now();
    expect(await poller.pollOnce()).toMatchObject({ partial: 1 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect((await kit.auditRows(t, "connection.invalidation_partial"))[0]!.payload["sinks"]).toEqual([{ sink: "cache_hang", outcome: "timeout" }]);
  });

  it("revisjonen og signalet er best effort: et signal som kaster eller en revisjon som feiler gjør aldri runden til en feil", async () => {
    const t = await freshTenant();
    const bad = new RecordingInvalidationSink("cache_b", { fail: true });
    const signals = new RecordingConnectionSignalSink({ throwOnEmit: true });
    const poller = new ConnectionInvalidationPoller(
      { pool: kit.db.app, invalidator: new ConnectionInvalidator([bad]), catalog, signals, listTenants: async () => [t], audit: { record: () => Promise.reject(new Error("audit_down")) } },
      { maxAttempts: 1 }
    );
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect(await poller.pollOnce()).toMatchObject({ partial: 1, failed: false });
  });
});

describe("D: nøkkelsidering og vindu", () => {
  it("flere hendelser enn én side leses side for side i SAMME runde (ingen sulting av de siste)", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig([t], [sink], { batch: 3 });
    const ids: string[] = [];
    for (let i = 0; i < 8; i += 1) ids.push((await kit.register({ tenant_id: t })).connection_id);
    for (const id of ids) await kit.registry.revoke(t, id, "leak", ACTOR);
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 8, invalidated: 8, backlog: 0 });
    expect(new Set(sink.targets.map((x) => x.connection_id))).toEqual(new Set(ids));
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 0 });
  });

  it(`sidetaket (${MAX_POLL_PAGES_PER_TENANT} sider) gir backlog, og neste runde FORTSETTER der den slapp i stedet for å bruke hele taket på ferdige hendelser`, async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller, logs } = rig([t], [sink], { batch: 1 });
    const total = MAX_POLL_PAGES_PER_TENANT + 5;
    const ids: string[] = [];
    for (let i = 0; i < total; i += 1) ids.push((await kit.register({ tenant_id: t })).connection_id);
    for (const id of ids) await kit.registry.retire(t, id, "owner_decision", ACTOR);
    const first = await poller.pollOnce();
    expect(first).toMatchObject({ events_seen: MAX_POLL_PAGES_PER_TENANT, backlog: 1 });
    expect(logs.some((l) => l["msg"] === "connection_invalidation_backlog")).toBe(true);
    const second = await poller.pollOnce();
    expect(second).toMatchObject({ events_seen: 5, backlog: 0 });
    expect(new Set(sink.targets.map((x) => x.connection_id))).toEqual(new Set(ids));
    expect(sink.targets).toHaveLength(total);
    // ingen nye hendelser: ingenting kjøres om igjen (vinduet leses på nytt, men hver hendelse er ferdig)
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 0 });
    expect(sink.targets).toHaveLength(total);
  }, 120_000);

  it("hendelser eldre enn vinduet ved oppstart er irrelevante (cachene er tomme): en poller startet lenge etter ser dem ikke", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const sink = new RecordingInvalidationSink("cache_a");
    const later = rig([t], [sink], { now: () => new Date(Date.now() + 10 * 60_000), overlapMs: 60_000 });
    expect(await later.poller.pollOnce()).toMatchObject({ events_seen: 0 });
    expect(sink.targets).toHaveLength(0);
  });

  it("hendelser rett FØR oppstart (innenfor overlappet) leses: en kald start leser litt tilbake, så en transaksjon som commiterte like før oppstarten ikke mistes", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const sink = new RecordingInvalidationSink("cache_a");
    // pollerens klokke ligger 30 s foran databasen: hendelsen er 30 s FØR oppstarten, og overlappet er 60 s
    const early = rig([t], [sink], { now: () => new Date(Date.now() + 30_000), overlapMs: 60_000 });
    expect(await early.poller.pollOnce()).toMatchObject({ events_seen: 1, invalidated: 1 });
    expect(sink.targets).toHaveLength(1);
  });

  it("vinduet følger klokken: en hendelse kjøres ÉN gang, også etter at dedupe-minnet er utløpt og mens ingen nye hendelser kommer (ingen gjentatt invalidering)", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    let clock = Date.now();
    const { poller } = rig([t], [sink], { now: () => new Date(clock), overlapMs: 1000 });
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    await poller.pollOnce();
    for (const offset of [500, 1500, 2500, 3500, 5000, 20_000, 40_000]) {
      clock += offset;
      await poller.pollOnce();
    }
    expect(sink.targets).toHaveLength(1);
    expect(await kit.auditRows(t, "connection.invalidation_done")).toHaveLength(1);
  });

  it("en hendelse som commiter SENT (en lang transaksjon) innenfor overlappet mistes ikke", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig([t], [sink], { overlapMs: 60_000 });
    const row = await kit.active({ tenant_id: t });
    // en transaksjon som starter (og stempler hendelsen) FØR en poll, men commiter ETTER den
    const client = await kit.db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t]);
      await client.query("UPDATE service_connections SET status = 'revoked' WHERE connection_id = $1", [row.connection_id]);
      await client.query(
        "INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1, $2, $3, 'revoked', 'active', 'revoked', 'leak', $4)", [`sce-late-${row.connection_id}`, t, row.connection_id, ACTOR]
      );
      expect(await poller.pollOnce()).toMatchObject({ events_seen: 0 });
      await sleep(30);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    expect(await poller.pollOnce()).toMatchObject({ events_seen: 1, invalidated: 1 });
    expect(sink.targets).toHaveLength(1);
  });
});

describe("E: feil, samtidighet og livssyklus", () => {
  it("en tenant som ikke lar seg lese gir failed: true (aldri et kast), og vinduet vokser ikke uten grense", async () => {
    const dead = new pg.Pool({ host: "127.0.0.1", port: 1, database: "none", user: "none", password: "none", max: 1, connectionTimeoutMillis: 300 });
    dead.on("error", () => undefined);
    try {
      let clock = Date.now();
      const { poller } = rig(["tenant-x"], [new RecordingInvalidationSink("cache_a")], { pool: dead, now: () => new Date(clock), overlapMs: 1000 });
      const out = await poller.pollOnce();
      expect(out).toMatchObject({ tenants: 1, events_seen: 0, failed: true });
      clock += 11 * 60_000;
      expect(await poller.pollOnce()).toMatchObject({ failed: true });
    } finally {
      await dead.end();
    }
    // tenantkatalogen som feiler: også failed (ingen kast)
    const { poller: broken } = rig(null, [], { pool: new pg.Pool({ host: "127.0.0.1", port: 1, connectionTimeoutMillis: 300 }) });
    expect((await broken.pollOnce()).failed).toBe(true);
  });

  it("en lesefeil holder vinduet igjen: en hendelse som oppsto under avbruddet leses når tenanten er tilbake, i stedet for å falle utenfor et vindu som fulgte klokken", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    let down = false;
    const pool = new Proxy(kit.db.app, {
      get(target, prop) {
        if (prop === "connect") {
          return async (...args: unknown[]) => {
            if (down) throw new Error("db_down");
            return (target.connect as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
    let clock = Date.now();
    const { poller } = rig([t], [sink], { pool: pool as unknown as pg.Pool, now: () => new Date(clock), overlapMs: 1000 });
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    // fem minutter senere (pollerens klokke) feiler lesingen: vinduet flyttes IKKE frem forbi hendelsen
    clock += 5 * 60_000;
    down = true;
    expect(await poller.pollOnce()).toMatchObject({ failed: true, events_seen: 0 });
    // lesingen er tilbake: hendelsen ligger innenfor det holdte vinduet og leses (ingen invalidering gikk tapt)
    down = false;
    clock += 10_000;
    expect(await poller.pollOnce()).toMatchObject({ failed: false, events_seen: 1, invalidated: 1 });
    expect(sink.targets).toHaveLength(1);
  });

  it("to samtidige runder: den andre er en no-op (én runde om gangen), og hendelsen kjøres likevel nøyaktig én gang", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig([t], [sink]);
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const [x, y] = await Promise.all([poller.pollOnce(), poller.pollOnce()]);
    expect([x, y].filter((o) => o.tenants === 0)).toHaveLength(1);
    expect(sink.targets).toHaveLength(1);
  });

  it("start/stopp: den periodiske løkka kjører sinkene uten at noen kaller pollOnce, start er idempotent, og stopp avslutter den for godt", async () => {
    const t = await freshTenant();
    const sink = new RecordingInvalidationSink("cache_a");
    const { poller } = rig([t], [sink], { intervalMs: 25 });
    poller.start();
    poller.start();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const deadline = Date.now() + 5000;
    while (sink.targets.length === 0 && Date.now() < deadline) await sleep(25);
    expect(sink.targets).toHaveLength(1);
    poller.stop();
    const second = await kit.active({ tenant_id: t, connector_id: "gmail" });
    await kit.registry.revoke(t, second.connection_id, "leak", ACTOR);
    await sleep(150);
    expect(sink.targets).toHaveLength(1);
    poller.start();
    await sleep(100);
    expect(sink.targets).toHaveLength(1);
  });
});
