import { mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AuditChainConfigError, AuditChainMonitor, FileCheckpointSink, acknowledgeCheckpointSink, auditChainConfigFromEnv, auditChainMode, auditTenantLabel, createCheckpoints, enumerateAuditTenants,
  runAuditChainCycle, verifyAuditTenant, withTenantTransaction, type CheckpointSink, type TenantViolations
} from "@jarvis/core";
import { chainRows, startMc13bDb, writeRows, type Mc13bDb, T_A, T_B } from "./support/mc13b-db.ts";

/**
 * WP-MC13b (TA2): runden over alle tenanter og monitoren (tidsplan med injisert klokke, status, varselrad, ettverdi-regler) mot EKTE Postgres, pluss bryteren `JARVIS_MC_AUDIT_CHAIN`.
 */
const HOUR = 3_600_000;
let db: Mc13bDb;
const dirs: string[] = [];

beforeAll(async () => {
  db = await startMc13bDb("mc13b-monitor");
  await writeRows(db, T_A, ["memory.add", "memory.update"]);
  await writeRows(db, T_B, ["security.x"]);
}, 300_000);
afterAll(async () => {
  await db?.stop();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tamper(tenant: string, column: "reason" | "action", offset = 0, on: Mc13bDb = db): Promise<void> {
  const rows = (await chainRows(on.admin, tenant)).filter((r) => r.audit_domain === "tenant");
  const target = rows.at(-1 - offset)!;
  await on.admin.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
  try {
    await on.admin.query(`UPDATE audit_events SET ${column} = 'endret-' || $2 WHERE audit_id = $1`, [target.audit_id, String(offset)]);
  } finally {
    await on.admin.query("ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_append_only");
  }
}

/** Egen database for tester som må se KUN sine egne funn og feil. */
async function isolated(tenant: string, fn: (own: Mc13bDb) => Promise<void>): Promise<void> {
  const own = await startMc13bDb("mc13b-isolated");
  try {
    await own.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'I', 'person')", [tenant]);
    await writeRows(own, tenant, ["memory.add"]);
    await fn(own);
  } finally {
    await own.stop();
  }
}

async function sinkDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mc13b-cycle-"));
  dirs.push(dir);
  return dir;
}

const violationRows = async (tenant: string): Promise<{ type: string; decision: string; audit_domain: string }[]> =>
  (await db.admin.query(
    "SELECT e.type, e.decision, c.audit_domain FROM audit_events e JOIN audit_event_chain c USING (audit_id) WHERE e.tenant_id = $1 AND e.type = 'security.audit_chain_violation' ORDER BY e.audit_id",
    [tenant]
  )).rows;

function fakeClock(): { now: () => number; advance(ms: number): void } {
  let at = 1_000_000;
  return { now: () => at, advance: (ms) => { at += ms; } };
}

/** En sink som feiler på kommando (`append` kun når det faktisk er noe å skrive). */
function faultySink(inner: FileCheckpointSink, fail: { append?: () => boolean; scopes?: () => boolean }): CheckpointSink {
  const boom = (): never => { throw Object.assign(new Error("x"), { code: "EACCES" }); };
  return {
    sinkId: inner.sinkId,
    append: async (records) => (records.length > 0 && fail.append?.() === true ? boom() : inner.append(records)),
    list: (tenantId, domain) => inner.list(tenantId, domain),
    scopes: async () => (fail.scopes?.() === true ? boom() : inner.scopes()),
    isAcknowledged: () => inner.isAcknowledged(),
    acknowledge: () => inner.acknowledge(),
    revokeAcknowledgement: () => inner.revokeAcknowledgement(),
    checkWritable: () => inner.checkWritable()
  };
}

describe("A: bryteren", () => {
  it("off er standard (usatt/tom), ukjent verdi kaster uten å gjengi den, enforce krever en absolutt mappe, off ser ikke på mappen", () => {
    for (const env of [{}, { JARVIS_MC_AUDIT_CHAIN: "" }, { JARVIS_MC_AUDIT_CHAIN: "off", JARVIS_MC_AUDIT_CHECKPOINT_DIR: "relativ" }]) {
      expect(auditChainConfigFromEnv(env)).toEqual({ mode: "off", checkpointDir: null });
    }
    expect(auditChainConfigFromEnv({ JARVIS_MC_AUDIT_CHAIN: "observe" })).toEqual({ mode: "observe", checkpointDir: null });
    expect(auditChainConfigFromEnv({ JARVIS_MC_AUDIT_CHAIN: "enforce", JARVIS_MC_AUDIT_CHECKPOINT_DIR: "/var/lib/x" })).toEqual({ mode: "enforce", checkpointDir: "/var/lib/x" });
    const bad = (env: Record<string, string>, code: string) => {
      try {
        auditChainConfigFromEnv(env);
        throw new Error("kastet ikke");
      } catch (err) {
        expect(err).toBeInstanceOf(AuditChainConfigError);
        expect((err as AuditChainConfigError).code).toBe(code);
        expect((err as Error).message).toBe(code);
      }
    };
    for (const raw of ["on", "OBSERVE", "1", "true", "enforced"]) bad({ JARVIS_MC_AUDIT_CHAIN: raw }, "audit_chain_flag_invalid");
    bad({ JARVIS_MC_AUDIT_CHAIN: "enforce" }, "audit_chain_dir_required");
    bad({ JARVIS_MC_AUDIT_CHAIN: "enforce", JARVIS_MC_AUDIT_CHECKPOINT_DIR: "" }, "audit_chain_dir_required");
    for (const dir of ["relativ", "./x", "/a\0b"]) bad({ JARVIS_MC_AUDIT_CHAIN: "observe", JARVIS_MC_AUDIT_CHECKPOINT_DIR: dir }, "audit_chain_dir_invalid");
    // den ikke-kastende lesingen gjetter aldri «på»
    expect(auditChainMode({ JARVIS_MC_AUDIT_CHAIN: "on" })).toBe("off");
  });
});

describe("B0: utdatert verifisering (på en urørt database)", () => {
  it("utdatert verifisering meldes (observe: warning, enforce: kritisk) selv om siste runde var ren", async () => {
    for (const [mode, severity] of [["observe", "warning"], ["enforce", "critical"]] as const) {
      const clock = fakeClock();
      const monitor = new AuditChainMonitor(db.app, { mode, now: clock.now, log: () => undefined });
      expect(monitor.status()).toMatchObject({ ok: false, severity: "warning" });
      await monitor.begin();
      expect(monitor.status().ok).toBe(true);
      clock.advance(3 * HOUR);
      expect(monitor.status()).toMatchObject({ ok: false, severity, message: "revisjonsverifiseringen er utdatert" });
    }
  });

  it("uten en eneste runde blir statusen utdatert etter fristen (heller ikke da «ok»)", () => {
    const clock = fakeClock();
    const monitor = new AuditChainMonitor(db.app, { mode: "enforce", now: clock.now, log: () => undefined });
    clock.advance(3 * HOUR);
    expect(monitor.status()).toMatchObject({ ok: false, severity: "critical", message: "revisjonsverifiseringen er utdatert" });
  });
});

describe("B: runden over alle tenanter", () => {
  it("full runde verifiserer og lager sjekkpunkter og sinkposter for alle tenanter; en kort runde tar bare nye rader", async () => {
    const sink = new FileCheckpointSink(await sinkDir());
    await acknowledgeCheckpointSink(db.app, sink, { apply: true });
    await writeRows(db, T_A, ["memory.add"]);
    await writeRows(db, T_B, ["memory.add"]);
    const full = await runAuditChainCycle(db.app, { full: true, sink });
    expect(full).toMatchObject({ full: true, findings: [], errors: [], warnings: [], truncated: false });
    expect(full.checked_rows).toBeGreaterThanOrEqual(3);
    expect(full.checkpoints_created).toBeGreaterThanOrEqual(2);
    expect((await sink.scopes()).scopes.length).toBeGreaterThanOrEqual(2);
    await writeRows(db, T_A, ["memory.add"]);
    const short = await runAuditChainCycle(db.app, { full: false, sink });
    expect(short).toMatchObject({ full: false, findings: [], errors: [], checked_rows: 0, checkpoints_created: 1 });
  });

  it("en tenant uten rad i tenants verifiseres og sjekkpunktes; når alt er slettet i databasen kjenner kun sinken den", async () => {
    const sink = new FileCheckpointSink(await sinkDir());
    await acknowledgeCheckpointSink(db.app, sink, { apply: true });
    await writeRows(db, "t-mc13b-orphan", ["memory.add", "memory.add"]);
    const first = await runAuditChainCycle(db.app, { full: false, sink });
    expect(first.errors).toEqual([]);
    expect((await sink.scopes()).scopes.map((s) => s.tenant_id)).toContain("t-mc13b-orphan");
    await tamper("t-mc13b-orphan", "reason", 1);
    await writeRows(db, "t-mc13b-orphan", ["memory.add"]);
    const result = await runAuditChainCycle(db.app, { full: true, sink });
    expect(result.findings.map((f) => f.tenant_id)).toEqual(["t-mc13b-orphan"]);
    expect((await db.admin.query("SELECT max(to_seq)::int AS n FROM audit_checkpoints WHERE tenant_id = 't-mc13b-orphan'")).rows[0].n).toBe(2);
    await db.admin.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
    await db.admin.query("DELETE FROM audit_events WHERE tenant_id = 't-mc13b-orphan'");
    await db.admin.query("ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_append_only");
    await db.admin.query("ALTER TABLE audit_event_chain DISABLE TRIGGER audit_event_chain_no_update_delete");
    await db.admin.query("DELETE FROM audit_event_chain WHERE tenant_id = 't-mc13b-orphan'");
    await db.admin.query("ALTER TABLE audit_event_chain ENABLE ALWAYS TRIGGER audit_event_chain_no_update_delete");
    await db.admin.query("ALTER TABLE audit_checkpoints DISABLE TRIGGER audit_checkpoints_no_update_delete");
    await db.admin.query("DELETE FROM audit_checkpoints WHERE tenant_id = 't-mc13b-orphan'");
    await db.admin.query("ALTER TABLE audit_checkpoints ENABLE ALWAYS TRIGGER audit_checkpoints_no_update_delete");
    const emptied = await runAuditChainCycle(db.app, { full: true, sink });
    expect(emptied.findings.map((f) => `${f.tenant_id}:${f.violations.map((v) => v.code).join(",")}`)).toEqual(["t-mc13b-orphan:sink_beyond_head"]);
  });

  it("tenantlisten sidedeles uten at noen faller ut (også tom id), og et tak meldes", async () => {
    await db.app.query("SELECT 1");
    const client = await db.app.connect();
    try {
      // en tom tenant-kontekst gjør at en rad kan få tenant_id '' (RLS slipper den gjennom)
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', '', true)");
      await client.query("INSERT INTO audit_events (tenant_id, person_id, type) VALUES ('', 'p', 'memory.add')");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const expected = (await db.admin.query("SELECT tenant_id FROM tenants UNION SELECT tenant_id FROM audit_events")).rows.map((r) => r.tenant_id as string).sort();
    expect(expected).toContain("");
    expect(expected.length).toBeGreaterThanOrEqual(3);
    for (const pageSize of [1, 2, 1000]) {
      const listed = await enumerateAuditTenants(db.app, undefined, { pageSize });
      expect([...listed.tenants].sort()).toEqual(expected);
      expect(listed.truncated).toBe(false);
    }
    const exact = await enumerateAuditTenants(db.app, undefined, { maxTenants: expected.length, pageSize: 2 });
    expect(exact.truncated).toBe(false);
    const capped = await enumerateAuditTenants(db.app, undefined, { maxTenants: expected.length - 1, pageSize: 2 });
    expect(capped.tenants).toHaveLength(expected.length - 1);
    expect(capped.truncated).toBe(true);
    await isolated("t-mc13b-cap", async (own) => {
      const monitor = new AuditChainMonitor(own.app, { mode: "enforce", maxTenants: 1, log: () => undefined });
      await monitor.begin();
      expect(monitor.status()).toMatchObject({ ok: false, severity: "critical", message: "revisjonsverifiseringen dekket ikke alle tenanter" });
    });
  });

  it("en ukvittert eller tapt sink får ingenting skrevet og varsles; ingenting fylles tilbake", async () => {
    await isolated("t-mc13b-lost", async (own) => {
      const dir = await sinkDir();
      const sink = new FileCheckpointSink(dir);
      const unacked = await runAuditChainCycle(own.app, { full: true, sink });
      expect(unacked.warnings).toEqual([{ tenant_id: null, code: "sink_unacknowledged", domain: null }]);
      expect(unacked.checkpoints_created).toBeGreaterThan(0);
      expect((await sink.scopes()).scopes).toEqual([]);
      const clock = fakeClock();
      for (const [mode, severity] of [["observe", "warning"], ["enforce", "critical"]] as const) {
        const monitor = new AuditChainMonitor(own.app, { mode, sink, now: clock.now, log: () => undefined });
        await monitor.begin();
        expect(monitor.status()).toMatchObject({ ok: false, severity, message: "revisjonsverifiseringen har advarsler (sink_unacknowledged)" });
      }
      // etter eierens kvittering er advarselen borte, også i monitoren som ventet på den (en ny kort runde)
      const monitor = new AuditChainMonitor(own.app, { mode: "enforce", sink, now: clock.now, log: () => undefined });
      await monitor.begin();
      await acknowledgeCheckpointSink(own.app, sink, { apply: true });
      clock.advance(HOUR);
      await monitor.runDue();
      expect(monitor.status()).toMatchObject({ ok: true });

      for (const name of await readdir(dir)) if (name.endsWith(".jsonl")) await unlink(join(dir, name));
      await writeRows(own, "t-mc13b-lost", ["memory.add"]);
      const lost = await runAuditChainCycle(own.app, { full: true, sink });
      expect(lost.warnings).toContainEqual({ tenant_id: "t-mc13b-lost", code: "sink_missing", domain: "tenant" });
      const after = await sink.list("t-mc13b-lost", "tenant");
      expect(after.records.map((r) => r.from_seq)).not.toContain("1");

      await rm(dir, { recursive: true, force: true });
      const gone = await runAuditChainCycle(own.app, { full: true, sink });
      expect(gone.warnings).toEqual([{ tenant_id: null, code: "sink_unacknowledged", domain: null }]);
      await expect(readdir(dir)).rejects.toThrow();
    });
  });

  it("en tenant-id med ugyldige tegn gjengis som en hash i varselet (aldri rå linjeskift)", async () => {
    expect(auditTenantLabel("t-ok:1.@_-")).toBe("t-ok:1.@_-");
    for (const id of ["", "a b", "linje\nskift", "x".repeat(129), "æ"]) expect(auditTenantLabel(id)).toMatch(/^ugyldig-id:[0-9a-f]{8}$/);
    await isolated("t-mc13b-label", async (own) => {
      await writeRows(own, "bad\nid", ["memory.add", "memory.add"]);
      await createCheckpoints(own.app, "bad\nid");
      await tamper("bad\nid", "reason", 0, own);
      const monitor = new AuditChainMonitor(own.app, { mode: "enforce", log: () => undefined });
      await monitor.begin();
      const status = monitor.status();
      expect(status.severity).toBe("critical");
      expect(status.message).toContain(auditTenantLabel("bad\nid"));
      expect(status.message).not.toContain("\n");
    });
  });

  it("en feil hos én tenant stopper ikke de andre, og bare koder rapporteres", async () => {
    await writeRows(db, T_B, ["memory.add"]);
    const broken: pg.Pool = new Proxy(db.app, {
      get(target, prop) {
        if (prop !== "connect") {
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        }
        return async () => {
          const client = await target.connect();
          const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
          return {
            release: (...a: unknown[]) => client.release(...(a as [])),
            query: (...args: unknown[]) => {
              const values = args[1] as unknown[] | undefined;
              if (Array.isArray(values) && values[0] === T_A) return Promise.reject(Object.assign(new Error("hemmelig databasetekst"), { code: "XX000" }));
              return query(...args);
            }
          };
        };
      }
    });
    const result = await runAuditChainCycle(broken, { full: true });
    expect(result.errors).toEqual([{ tenant_id: T_A, code: "XX000" }]);
    expect(JSON.stringify(result)).not.toContain("databasetekst");
    expect(result.checked_rows).toBeGreaterThan(0);
  });

  it("en tenantliste som feiler meldes, og runden fullfører for sinkens scope", async () => {
    const failing = new Proxy(db.app, {
      get(target, prop) {
        if (prop === "query") return async () => { throw Object.assign(new Error("x"), { code: "57P01" }); };
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    }) as pg.Pool;
    const result = await runAuditChainCycle(failing, { full: true });
    expect(result.errors).toEqual([{ tenant_id: null, code: "AllTenantEnumerationError" }]);
    expect(result.tenants).toBe(0);
  });

  it("et filnavn i sinkmappen som Jarvis ikke kan ha skrevet varsles for runden (sink_unreadable)", async () => {
    await isolated("t-mc13b-name", async (own) => {
      const dir = await sinkDir();
      const sink = new FileCheckpointSink(dir);
      await acknowledgeCheckpointSink(own.app, sink, { apply: true });
      await writeFile(join(dir, "notat.jsonl"), "");
      const result = await runAuditChainCycle(own.app, { full: false, sink });
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([{ tenant_id: null, code: "sink_unreadable", domain: null }]);
      const monitor = new AuditChainMonitor(own.app, { mode: "observe", sink, log: () => undefined });
      await monitor.begin();
      expect(monitor.status()).toMatchObject({ ok: false, severity: "warning", message: "revisjonsverifiseringen har advarsler (sink_unreadable)" });
    });
  });

  it("en tenant uten rad i tenants og uten revisjonsrader finnes av kjede-, sjekkpunkt- og genesisradene (hver alene, også tom id)", async () => {
    await isolated("t-mc13b-seed", async (own) => {
      await writeRows(own, "t-only-chain", ["memory.add"]);
      const client = await own.app.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', '', true)");
        await client.query("INSERT INTO audit_events (tenant_id, person_id, type) VALUES ('', 'p', 'memory.add')");
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      await writeRows(own, "t-only-checkpoint", ["memory.add"]);
      await createCheckpoints(own.app, "t-only-checkpoint");
      // rader (og for sjekkpunkt-tenanten også kjeden) fjernes med vernet av; genesis settes inn av admin for en tenant uten noe annet
      await own.admin.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
      await own.admin.query("ALTER TABLE audit_event_chain DISABLE TRIGGER audit_event_chain_no_update_delete");
      await own.admin.query("DELETE FROM audit_events WHERE tenant_id = ANY($1::text[])", [["t-only-chain", "", "t-only-checkpoint"]]);
      await own.admin.query("DELETE FROM audit_event_chain WHERE tenant_id = 't-only-checkpoint'");
      await own.admin.query("ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_append_only");
      await own.admin.query("ALTER TABLE audit_event_chain ENABLE ALWAYS TRIGGER audit_event_chain_no_update_delete");
      await own.admin.query("INSERT INTO audit_chain_genesis (tenant_id, legacy_max_audit_id, legacy_count, legacy_digest, source) VALUES ('t-only-genesis', 5, 1, repeat('a', 64), 'restore')");

      for (const pageSize of [1, 2, 1000]) {
        const listed = await enumerateAuditTenants(own.app, undefined, { pageSize });
        expect([...listed.tenants].filter((t) => t !== T_A && t !== T_B).sort()).toEqual(["", "t-mc13b-seed", "t-only-chain", "t-only-checkpoint", "t-only-genesis"]);
      }
      const result = await runAuditChainCycle(own.app, { full: true });
      expect(result.errors).toEqual([]);
      expect(result.findings.map((f) => `${f.tenant_id}:${[...new Set(f.violations.map((v) => v.code))].sort().join(",")}`).sort()).toEqual([
        ":event_missing",
        "t-only-chain:event_missing",
        "t-only-checkpoint:checkpoint_beyond_head",
        "t-only-genesis:legacy_mismatch"
      ]);
    });
  });

  it("tom tenant-id finnes også når den bare står i genesis- eller sjekkpunktraden", async () => {
    await isolated("t-mc13b-empty", async (own) => {
      const listed = async (): Promise<readonly string[]> => (await enumerateAuditTenants(own.app, undefined, { pageSize: 1 })).tenants;
      expect(await listed()).not.toContain("");
      await own.admin.query("INSERT INTO audit_chain_genesis (tenant_id, legacy_max_audit_id, legacy_count, legacy_digest, source) VALUES ('', 5, 1, repeat('a', 64), 'restore')");
      expect(await listed()).toContain("");
      await own.admin.query("ALTER TABLE audit_chain_genesis DISABLE TRIGGER audit_chain_genesis_no_update_delete");
      await own.admin.query("DELETE FROM audit_chain_genesis WHERE tenant_id = ''");
      expect(await listed()).not.toContain("");

      await withTenantTransaction(own.app, "", (client) => client.query("INSERT INTO audit_events (tenant_id, person_id, type) VALUES ('', 'p', 'memory.add')"));
      await createCheckpoints(own.app, "");
      await own.admin.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
      await own.admin.query("ALTER TABLE audit_event_chain DISABLE TRIGGER audit_event_chain_no_update_delete");
      await own.admin.query("DELETE FROM audit_events WHERE tenant_id = ''");
      await own.admin.query("DELETE FROM audit_event_chain WHERE tenant_id = ''");
      expect(await listed()).toContain("");
    });
  });
});

describe("C: monitoren", () => {
  it("sier «ikke verifisert ennå» til første runde er ferdig; deretter ok; avvik blir kritisk, står til neste fulle runde er ren, og varsles én gang pr. funn", async () => {
    const tenant = "t-mc13b-mon";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'M', 'person')", [tenant]);
    await writeRows(db, tenant, ["memory.add", "memory.add", "memory.add"]);
    const clock = fakeClock();
    const found: TenantViolations[] = [];
    const logs: Record<string, unknown>[] = [];
    const monitor = new AuditChainMonitor(db.app, { mode: "observe", now: clock.now, log: (e) => logs.push(e), onViolation: async (f) => { found.push(f); throw new Error("hook_down"); } });
    expect(monitor.status()).toMatchObject({ ok: false, severity: "warning", message: "revisjonskjeden er ikke verifisert ennå" });
    await monitor.begin();
    expect(monitor.status()).toMatchObject({ ok: true, severity: "info", message: "revisjonskjeden er verifisert" });
    expect(monitor.runDue()).toBeNull();

    await tamper(tenant, "reason", 2); // eldre enn siste sjekkpunkt: kun en full runde ser det
    clock.advance(HOUR);
    await monitor.runDue();
    expect(monitor.status().ok).toBe(true);
    clock.advance(24 * HOUR);
    await monitor.runDue();
    const bad = monitor.status();
    expect(bad).toMatchObject({ ok: false, severity: "critical" });
    expect(bad.message).toContain("event_hash_mismatch");
    expect(bad.message).toContain(tenant);
    expect(bad.shared_message).not.toContain(tenant);
    expect(bad.shared_message).not.toContain("event_hash");
    expect(found).toHaveLength(1);
    expect(await violationRows(tenant)).toEqual([{ type: "security.audit_chain_violation", decision: "DENY", audit_domain: "security" }]);
    expect(logs.filter((l) => l["msg"] === "audit_chain_violation")).toHaveLength(1);
    expect(logs.filter((l) => l["msg"] === "audit_chain_violation_hook_failed")).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain("hook_down");

    // samme funn neste dag: ingen ny rad; en KORT runde frisker ikke opp en ødelagt kjede
    clock.advance(HOUR);
    await monitor.runDue();
    expect(monitor.status().severity).toBe("critical");
    clock.advance(24 * HOUR);
    await monitor.runDue();
    expect(await violationRows(tenant)).toHaveLength(1);

    // et nytt funn gir en ny varselrad
    await tamper(tenant, "action", 1);
    clock.advance(24 * HOUR);
    await monitor.runDue();
    expect(await violationRows(tenant)).toHaveLength(2);
    expect((await verifyAuditTenant(db.app, tenant)).violation_count).toBeGreaterThan(0);
  });

  it("den korte runden finner et inngrep i rader som ikke er sjekkpunktet ennå", async () => {
    await isolated("t-mc13b-short", async (own) => {
      const clock = fakeClock();
      const monitor = new AuditChainMonitor(own.app, { mode: "observe", now: clock.now, log: () => undefined });
      await monitor.begin();
      expect(monitor.status().ok).toBe(true);
      await writeRows(own, "t-mc13b-short", ["memory.add"]);
      await tamper("t-mc13b-short", "reason", 0, own);
      clock.advance(HOUR);
      await monitor.runDue();
      const status = monitor.status();
      expect(status).toMatchObject({ ok: false, severity: "critical" });
      expect(status.message).toContain("event_hash_mismatch");
      expect(status.message).toContain("t-mc13b-short");
    });
  });

  it("feil i en kort runde (sinken kunne ikke skrives): neste forfalte runde er FULL, og statusen blir ikke grønn før en full runde har lyktes", async () => {
    await isolated("t-mc13b-short-fail", async (own) => {
      const inner = new FileCheckpointSink(await sinkDir());
      await acknowledgeCheckpointSink(own.app, inner, { apply: true });
      let failing = false;
      const sink = faultySink(inner, { append: () => failing });
      const clock = fakeClock();
      const monitor = new AuditChainMonitor(own.app, { mode: "enforce", sink, now: clock.now, log: () => undefined });
      await monitor.begin();
      expect(monitor.status()).toMatchObject({ ok: true });
      await writeRows(own, "t-mc13b-short-fail", ["memory.add"]);
      failing = true;
      clock.advance(HOUR);
      await monitor.runDue();
      expect(monitor.status()).toMatchObject({ ok: false, severity: "critical", message: "revisjonsverifiseringen feilet (EACCES)" });
      failing = false;
      clock.advance(HOUR);
      await monitor.runDue(); // ingen nye rader: en kort runde ville sett helt ren ut, selv om sjekkpunktet aldri kom til sinken
      expect(monitor.status()).toMatchObject({ ok: false, severity: "critical", message: "revisjonsverifiseringen har advarsler (sink_missing)" });
      await acknowledgeCheckpointSink(own.app, inner, { apply: true, acceptViolations: true });
      clock.advance(24 * HOUR);
      await monitor.runDue();
      expect(monitor.status()).toMatchObject({ ok: true });
    });
  });

  it("en feil i den korte runden vises, og forsvinner først når en full runde lykkes", async () => {
    await isolated("t-mc13b-err", async (own) => {
      const clock = fakeClock();
      const monitor = new AuditChainMonitor(own.app, { mode: "enforce", now: clock.now, log: () => undefined });
      await monitor.begin();
      expect(monitor.status().ok).toBe(true);
      await writeRows(own, "t-mc13b-err", ["memory.add"]);
      await own.admin.query("REVOKE INSERT ON audit_checkpoints FROM jarvis_app");
      clock.advance(HOUR);
      await monitor.runDue();
      expect(monitor.status()).toMatchObject({ ok: false, severity: "critical", message: "revisjonsverifiseringen feilet (42501)" });
      await own.admin.query("GRANT INSERT ON audit_checkpoints TO jarvis_app");
      clock.advance(HOUR);
      await monitor.runDue();
      expect(monitor.status().ok).toBe(true);
    });
  });

  it("en feilet full runde gjentas som FULL runde ved neste forfall (et inngrep i eldre rader finnes da)", async () => {
    await isolated("t-mc13b-retry", async (own) => {
      await writeRows(own, "t-mc13b-retry", ["memory.add"]);
      const clock = fakeClock();
      const monitor = new AuditChainMonitor(own.app, { mode: "observe", now: clock.now, log: () => undefined });
      await monitor.begin();
      await own.admin.query("REVOKE SELECT ON audit_chain_genesis FROM jarvis_app");
      clock.advance(24 * HOUR);
      await monitor.runDue();
      expect(monitor.status().message).toBe("revisjonsverifiseringen feilet (42501)");
      await own.admin.query("GRANT SELECT ON audit_chain_genesis TO jarvis_app");
      await tamper("t-mc13b-retry", "reason", 1, own);
      clock.advance(HOUR);
      await monitor.runDue();
      expect(monitor.status()).toMatchObject({ severity: "critical" });
      expect(monitor.status().message).toContain("event_hash_mismatch");
    });
  });

  it("et varsel som ikke lot seg skrive forsøkes igjen ved neste funn", async () => {
    await isolated("t-mc13b-rec", async (own) => {
      await writeRows(own, "t-mc13b-rec", ["memory.add"]);
      await tamper("t-mc13b-rec", "reason", 1, own);
      const clock = fakeClock();
      const logs: Record<string, unknown>[] = [];
      const monitor = new AuditChainMonitor(own.app, { mode: "observe", now: clock.now, log: (e) => logs.push(e) });
      const rows = async (): Promise<number> => (await own.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'security.audit_chain_violation'")).rows[0].n;
      await own.admin.query("REVOKE INSERT ON audit_events FROM jarvis_app");
      await monitor.begin();
      expect(logs.some((l) => l["msg"] === "audit_chain_violation_record_failed")).toBe(true);
      expect(await rows()).toBe(0);
      await own.admin.query("GRANT INSERT ON audit_events TO jarvis_app");
      clock.advance(24 * HOUR);
      await monitor.runDue();
      expect(await rows()).toBe(1);
    });
  });

  it("en full runde som feiler sletter ingen tidligere funn", async () => {
    await isolated("t-mc13b-keep", async (own) => {
      await writeRows(own, "t-mc13b-keep", ["memory.add"]);
      await tamper("t-mc13b-keep", "reason", 1, own);
      const clock = fakeClock();
      const monitor = new AuditChainMonitor(own.app, { mode: "observe", now: clock.now, log: () => undefined });
      await monitor.begin();
      expect(monitor.status().severity).toBe("critical");
      await own.admin.query("REVOKE SELECT ON audit_chain_genesis FROM jarvis_app");
      clock.advance(24 * HOUR);
      await monitor.runDue();
      await own.admin.query("GRANT SELECT ON audit_chain_genesis TO jarvis_app");
      expect(monitor.status()).toMatchObject({ severity: "critical" });
      expect(monitor.status().message).toContain("event_hash_mismatch");
    });
  });

  it("check() svarer straks og starter runden i bakgrunnen; samtidige kall deler runden", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = new Proxy(db.app, {
      get(target, prop) {
        if (prop === "connect") return async () => { await gate; return target.connect(); };
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    }) as pg.Pool;
    const monitor = new AuditChainMonitor(slow, { mode: "observe", log: () => undefined });
    const first = monitor.check();
    expect(first).toMatchObject({ ok: false, severity: "warning" });
    const running = monitor.runDue();
    expect(running).not.toBeNull();
    expect(monitor.begin()).toBe(running);
    release();
    await monitor.idle();
    expect(monitor.status().severity === "critical" || monitor.status().severity === "info").toBe(true);
  });

  it("feil i runden: warning i observe, kritisk i enforce; feilet full runde gjentas ved neste forfall", async () => {
    const failing = new Proxy(db.app, {
      get(target, prop) {
        if (prop === "query" || prop === "connect") return async () => { throw Object.assign(new Error("x"), { code: "57P01" }); };
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    }) as pg.Pool;
    for (const [mode, severity] of [["observe", "warning"], ["enforce", "critical"]] as const) {
      const clock = fakeClock();
      const monitor = new AuditChainMonitor(failing, { mode, now: clock.now, log: () => undefined });
      await monitor.begin();
      expect(monitor.status()).toMatchObject({ ok: false, severity, message: "revisjonsverifiseringen feilet (AllTenantEnumerationError)" });
      expect(monitor.runDue()).toBeNull();
      clock.advance(HOUR);
      const retried: string[] = [];
      const again = monitor.runDue();
      retried.push(again === null ? "nei" : "ja");
      await again;
      expect(retried).toEqual(["ja"]);
    }
  });
});
