import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AuditChainConfigError, AuditChainMonitor, FileCheckpointSink, auditChainConfigFromEnv, auditChainMode, runAuditChainCycle, verifyAuditTenant, type TenantViolations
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

async function tamper(tenant: string, column: "reason" | "action", offset = 0): Promise<void> {
  const rows = (await chainRows(db.admin, tenant)).filter((r) => r.audit_domain === "tenant");
  const target = rows.at(-1 - offset)!;
  await db.admin.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
  try {
    await db.admin.query(`UPDATE audit_events SET ${column} = 'endret-' || $2 WHERE audit_id = $1`, [target.audit_id, String(offset)]);
  } finally {
    await db.admin.query("ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_append_only");
  }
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
    const dir = await mkdtemp(join(tmpdir(), "mc13b-cycle-"));
    dirs.push(dir);
    const sink = new FileCheckpointSink(dir);
    await writeRows(db, T_A, ["memory.add"]);
    await writeRows(db, T_B, ["memory.add"]);
    const full = await runAuditChainCycle(db.app, { full: true, sink });
    expect(full).toMatchObject({ full: true, findings: [], errors: [], warnings: [], truncated: false });
    expect(full.checked_rows).toBeGreaterThanOrEqual(3);
    expect(full.checkpoints_created).toBeGreaterThanOrEqual(2);
    expect((await sink.scopes()).length).toBeGreaterThanOrEqual(2);
    await writeRows(db, T_A, ["memory.add"]);
    const short = await runAuditChainCycle(db.app, { full: false, sink });
    expect(short).toMatchObject({ full: false, findings: [], errors: [], checked_rows: 0, checkpoints_created: 1 });
  });

  it("en tenant sinken kjenner men katalogen ikke har (tenant-raden mangler) verifiseres likevel, og en tenant med funn får ikke nytt sjekkpunkt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mc13b-orphan-"));
    dirs.push(dir);
    const sink = new FileCheckpointSink(dir);
    await writeRows(db, "t-mc13b-orphan", ["memory.add", "memory.add"]);
    await runAuditChainCycle(db.app, { full: false, sink });
    expect((await sink.scopes()).map((s) => s.tenant_id)).not.toContain("t-mc13b-orphan");
    await (await import("@jarvis/core")).createCheckpoints(db.app, "t-mc13b-orphan");
    await (await import("@jarvis/core")).syncCheckpointsToSink(db.app, "t-mc13b-orphan", sink);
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
    const tenant = "t-mc13b-short";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'S', 'person')", [tenant]);
    await writeRows(db, tenant, ["memory.add"]);
    const clock = fakeClock();
    const monitor = new AuditChainMonitor(db.app, { mode: "observe", now: clock.now, log: () => undefined });
    await monitor.begin();
    await writeRows(db, tenant, ["memory.add"]);
    await tamper(tenant, "reason", 0);
    clock.advance(HOUR);
    await monitor.runDue();
    expect(monitor.status()).toMatchObject({ severity: "critical" });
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
