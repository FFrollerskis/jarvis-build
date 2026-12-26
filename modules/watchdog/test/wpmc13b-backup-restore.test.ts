import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCheckpoints, verifyAuditTenant } from "@jarvis/core";
import { BackupService } from "@jarvis/watchdog";
import { T_A, T_B, chainRows, startMc13bDb, writeRows, type Mc13bDb } from "../../core/test/support/mc13b-db.ts";

/**
 * WP-MC13b: backup og restore av revisjonskjeden mot ekte Postgres: hele kjeden (rader, lenker, genesis, sjekkpunkter) kommer tilbake uendret, og en backup fra FØR kjeden blir ikke meldt som manipulasjon.
 */
let src: Mc13bDb;
const targets: Mc13bDb[] = [];
const dirs: string[] = [];

beforeAll(async () => {
  src = await startMc13bDb("mc13b-bk-src");
  await writeRows(src, T_A, ["memory.add", "security.test", "deploy.x", "memory.update"]);
  await writeRows(src, T_B, ["memory.add"]);
  // store tall og etternuller mister presisjon hvis payload går via JS-verdier: hashen dekker payload::text
  await src.admin.query(`INSERT INTO audit_events (tenant_id, person_id, type, payload) VALUES ($1, 'system', 'memory.add', '{"big": 12345678901234567890.123456789, "n": 1.50}'::jsonb)`, [T_A]);
  await createCheckpoints(src.app, T_A);
  await createCheckpoints(src.app, T_B);
}, 300_000);
afterAll(async () => {
  await Promise.all([src?.stop(), ...targets.map((t) => t.stop())]);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
}, 120_000);

async function fresh(name: string): Promise<Mc13bDb> {
  const db = await startMc13bDb(name, { seed: false });
  targets.push(db);
  return db;
}

async function backupDir(pool: pg.Pool): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mc13b-bk-"));
  dirs.push(dir);
  await new BackupService(pool).backup(dir);
  return dir;
}

/** Restoren legger til ett sporrad pr. tenant (gjenanvendelsen av slettinger); den holdes utenfor «kommer uendret tilbake»-sammenligningen og kontrolleres for seg. */
const RESTORE_TRACE = "security.restore_erasures_reapplied";
const snapshot = async (db: Mc13bDb): Promise<unknown> => ({
  chain: (await db.admin.query(`SELECT audit_id::text AS id, tenant_id, audit_domain, chain_seq::text AS seq, prev_hash, event_hash, to_char(chained_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') AS at FROM audit_event_chain WHERE audit_id NOT IN (SELECT audit_id FROM audit_events WHERE type = '${RESTORE_TRACE}') ORDER BY audit_id`)).rows,
  events: (await db.admin.query(`SELECT audit_id::text AS id, payload::text AS payload, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') AS at FROM audit_events WHERE type <> '${RESTORE_TRACE}' ORDER BY audit_id`)).rows,
  checkpoints: (await db.admin.query("SELECT tenant_id, audit_domain, from_seq::text AS f, to_seq::text AS t, root_hash, genesis_legacy_max::text AS g, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') AS at FROM audit_checkpoints ORDER BY 1, 2, 3")).rows,
  genesis: (await db.admin.query("SELECT tenant_id, legacy_max_audit_id::text AS m, source FROM audit_chain_genesis ORDER BY 1")).rows
});

describe("backup og restore", () => {
  it("kjede, genesis og sjekkpunkter kommer uendret tilbake, verifiseringen er ren, og nye skrivinger fortsetter kjeden", async () => {
    const dir = await backupDir(src.admin);
    expect((await readFile(join(dir, "audit_events.ndjson"), "utf8"))).toContain("12345678901234567890.123456789");
    const dst = await fresh("mc13b-bk-dst");
    await new BackupService(src.admin).restore(dir, dst.admin, { erasureLedger: { kind: "none" } });
    expect(await snapshot(dst)).toEqual(await snapshot(src));
    expect((await dst.admin.query("SELECT tenant_id FROM audit_events WHERE type = $1 ORDER BY 1", [RESTORE_TRACE])).rows.map((r) => r.tenant_id)).toEqual([T_A, T_B]);
    for (const tenant of [T_A, T_B]) expect(await verifyAuditTenant(dst.app, tenant)).toMatchObject({ violation_count: 0, legacy_rows: 0 });
    await writeRows(dst, T_A, ["memory.add"]);
    const rows = (await chainRows(dst.admin, T_A)).filter((r) => r.audit_domain === "tenant");
    expect(rows.map((r) => r.chain_seq)).toEqual(rows.map((_, i) => String(i + 1)));
    expect(rows.at(-1)!.prev_hash).toBe(rows.at(-2)!.event_hash);
    expect((await verifyAuditTenant(dst.app, T_A)).violation_count).toBe(0);
  });

  it("en skriving midt i backupen gir ingen brudd etter restore (rader, kjede og sjekkpunkter leses i ett øyeblikksbilde)", async () => {
    let writes = 0;
    const racing = new Proxy(src.admin, {
      get(target, prop) {
        if (prop !== "connect") {
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        }
        return async () => {
          const client = await target.connect();
          return {
            release: () => client.release(),
            query: async (...args: unknown[]) => {
              const result = await (client.query as (...a: unknown[]) => Promise<unknown>)(...args);
              const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
              if (text.includes("FROM audit_events")) {
                writes += 1;
                await writeRows(src, T_A, ["memory.add", "security.test"]);
              }
              return result;
            }
          };
        };
      }
    }) as pg.Pool;
    const dir = await backupDir(racing);
    expect(writes).toBe(1);
    const dst = await fresh("mc13b-bk-race");
    await new BackupService(src.admin).restore(dir, dst.admin, { erasureLedger: { kind: "none" } });
    for (const tenant of [T_A, T_B]) expect((await verifyAuditTenant(dst.app, tenant)).violation_count).toBe(0);
  });

  it("en backup fra FØR kjeden: radene merkes som eldre enn kjeden (ikke som manipulasjon), restoren etterlater et spor, og nye rader kjedes og vernes", async () => {
    const dir = await backupDir(src.admin);
    for (const file of ["audit_chain_genesis", "audit_event_chain", "audit_checkpoints"]) await rm(join(dir, `${file}.ndjson`));
    const dst = await fresh("mc13b-bk-old");
    await new BackupService(src.admin).restore(dir, dst.admin, { erasureLedger: { kind: "none" } });
    const genesis = await dst.admin.query("SELECT tenant_id, source FROM audit_chain_genesis ORDER BY 1");
    expect(genesis.rows).toEqual([{ tenant_id: T_A, source: "restore" }, { tenant_id: T_B, source: "restore" }]);
    const legacy = Number((await dst.admin.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND type <> 'security.audit_chain_rebaselined' AND type <> 'security.restore_erasures_reapplied'", [T_A])).rows[0].n);
    const trace = await dst.admin.query("SELECT tenant_id, person_id, decision, reason, payload FROM audit_events WHERE type = 'security.audit_chain_rebaselined' ORDER BY 1");
    expect(trace.rows.map((r) => [r.tenant_id, r.person_id, r.reason])).toEqual([[T_A, "system-restore", "restore_without_chain_files"], [T_B, "system-restore", "restore_without_chain_files"]]);
    expect(trace.rows[0].payload).toEqual({ legacy_rows: legacy });
    // sporene (kjedefiler manglet, slettinger gjenanvendt) er selv kjedet (triggerne er på igjen for dem)
    expect(await verifyAuditTenant(dst.app, T_A)).toMatchObject({ violation_count: 0, legacy_rows: legacy, checked: 2 });
    await writeRows(dst, T_A, ["memory.add"]);
    expect(await verifyAuditTenant(dst.app, T_A)).toMatchObject({ violation_count: 0, legacy_rows: legacy, checked: 3 });
    await dst.admin.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
    await dst.admin.query("UPDATE audit_events SET reason = 'x' WHERE audit_id = (SELECT max(audit_id) FROM audit_events WHERE tenant_id = $1)", [T_A]);
    expect((await verifyAuditTenant(dst.app, T_A)).violations.map((v) => v.code)).toContain("event_hash_mismatch");
  });

  it("en backup der bare NOEN av kjedefilene mangler gjenopprettes ikke", async () => {
    const dir = await backupDir(src.admin);
    await rm(join(dir, "audit_event_chain.ndjson"));
    const dst = await fresh("mc13b-bk-partial");
    await expect(new BackupService(src.admin).restore(dir, dst.admin, { erasureLedger: { kind: "none" } })).rejects.toThrow("restore_audit_chain_files_incomplete");
    expect((await dst.admin.query("SELECT count(*)::int AS n FROM audit_events")).rows[0].n).toBe(0);
    expect((await dst.admin.query("SELECT count(*)::int AS n FROM tenants")).rows[0].n).toBe(0);
  });
});
