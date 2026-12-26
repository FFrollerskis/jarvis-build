import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_GENESIS_PREV_HASH, AUDIT_HASHED_COLUMNS, auditAtTextSql, auditEventHash, runMigrations, verifyAuditTenant, withTenantTransaction, writeAudit, type AuditHashFields
} from "@jarvis/core";
import { P_A, T_A, T_B, chainRows, startMc13bDb, writeRows, type ChainRow, type Mc13bDb } from "./support/mc13b-db.ts";

/**
 * WP-MC13b (TA1): kjeden mot EKTE Postgres. Oppgraderingsveien (rader fra før migrasjon 180), domener og sekvenser, TS/SQL-hashene side om side, samtidige skrivere (ingen hull, ingen gafler), tilbakerulling og savepoint,
 * og hva runtime-rollen IKKE kan.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const LEGACY_TENANT = "t-legacy";

let db: Mc13bDb;

/** Alle migrasjoner unntatt 180: den ekte oppgraderingen (en database som allerede står på nyere nummer får 180 til slutt). */
async function migrateWithout180(admin: import("pg").Pool): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "mc13b-mig-"));
  for (const name of await readdir(MIGRATIONS)) if (!name.startsWith("180_")) await copyFile(join(MIGRATIONS, name), join(dir, name));
  await runMigrations(admin, dir);
  await rm(dir, { recursive: true, force: true });
  // Drift en eksisterende database kan ha: en operatør har gitt appen ALLE rettigheter på nye tabeller. Migrasjon 180 skal likevel ikke gi runtime mer enn den selv gir.
  await admin.query("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO jarvis_app");
  await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${LEGACY_TENANT}', 'Gammel', 'person')`);
  await admin.query(`INSERT INTO audit_events (tenant_id, person_id, type, payload) SELECT '${LEGACY_TENANT}', 'system', 'memory.add', '{}'::jsonb FROM generate_series(1, 3)`);
}

beforeAll(async () => {
  db = await startMc13bDb("mc13b-chain", { upTo: migrateWithout180 });
}, 300_000);
afterAll(async () => {
  await db?.stop();
});

/** Slår av en vernetrigger rundt `fn` og gjenoppretter NØYAKTIG den tilstanden migrasjonen ga, så senere tester ser migrasjonens egne triggere. */
async function withoutTrigger(table: string, trigger: string, fn: () => Promise<unknown>): Promise<void> {
  const state = (await db.admin.query<{ e: string }>("SELECT tgenabled::text AS e FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2", [table, trigger])).rows[0]!.e;
  await db.admin.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  try {
    await fn();
  } finally {
    await db.admin.query(`ALTER TABLE ${table} ${state === "A" ? "ENABLE ALWAYS" : "ENABLE"} TRIGGER ${trigger}`);
  }
}

/** Feltene verifiseringen leser, slik den leser dem. */
async function hashFields(auditId: string): Promise<AuditHashFields> {
  const r = await db.admin.query<AuditHashFields>(
    `SELECT audit_id::text AS audit_id, ${auditAtTextSql("e")} AS at_text, tenant_id, person_id, session_id, device_id, type, decision, reason, tool_id, action, capability_class, payload::text AS payload_text, task_id, trace_id, actor_kind, process
       FROM audit_events e WHERE audit_id = $1`,
    [auditId]
  );
  return r.rows[0]!;
}

function linked(rows: ChainRow[]): void {
  const byDomain = new Map<string, ChainRow[]>();
  for (const row of rows) byDomain.set(row.audit_domain, [...(byDomain.get(row.audit_domain) ?? []), row]);
  for (const [domain, list] of byDomain) {
    list.forEach((row, index) => {
      expect(row.chain_seq, `${domain} sekvens`).toBe(String(index + 1));
      expect(row.prev_hash, `${domain} lenke ${row.chain_seq}`).toBe(index === 0 ? AUDIT_GENESIS_PREV_HASH : list[index - 1]!.event_hash);
    });
  }
}

describe("A: oppgradering fra en database med rader fra før", () => {
  it("genesis fryser de gamle radene; nye rader kjedes fra 1 og verifiseringen er ren med gamle rader talt som ubeskyttet", async () => {
    const genesis = await db.admin.query("SELECT tenant_id, legacy_max_audit_id::text AS max, source FROM audit_chain_genesis ORDER BY tenant_id");
    const legacyMax = (await db.admin.query("SELECT max(audit_id)::text AS max FROM audit_events WHERE tenant_id = $1", [LEGACY_TENANT])).rows[0].max;
    expect(genesis.rows).toEqual([{ tenant_id: LEGACY_TENANT, max: legacyMax, source: "migration" }]);
    expect(await chainRows(db.admin, LEGACY_TENANT)).toEqual([]);

    await withTenantTransaction(db.app, LEGACY_TENANT, (c) => writeAudit(c, { tenant_id: LEGACY_TENANT, person_id: "system" }, { type: "memory.add" }));
    const rows = await chainRows(db.admin, LEGACY_TENANT);
    expect(rows.map((r) => [r.chain_seq, r.prev_hash])).toEqual([["1", AUDIT_GENESIS_PREV_HASH]]);
    const verified = await verifyAuditTenant(db.app, LEGACY_TENANT);
    expect(verified).toMatchObject({ violation_count: 0, legacy_rows: 3, checked: 1 });
  });

  it("en rad fra før kjeden kan ikke kjedes i ettertid (verken av runtime eller admin)", async () => {
    const old = (await db.admin.query("SELECT min(audit_id)::text AS id FROM audit_events WHERE tenant_id = $1", [LEGACY_TENANT])).rows[0].id as string;
    const values = [old, LEGACY_TENANT, "tenant", 99, AUDIT_GENESIS_PREV_HASH, AUDIT_GENESIS_PREV_HASH, new Date()];
    const sql = "INSERT INTO audit_event_chain (audit_id, tenant_id, audit_domain, chain_seq, prev_hash, event_hash, chained_at) VALUES ($1,$2,$3,$4,$5,$6,$7)";
    await expect(withTenantTransaction(db.app, LEGACY_TENANT, (c) => c.query(sql, values))).rejects.toThrow(/audit_chain_legacy_row/);
    await expect(db.admin.query(sql, values)).rejects.toThrow(/audit_chain_legacy_row/);
  });
});

describe("A2: rader eldre enn kjeden er forankret i genesis", () => {
  const legacyIds = async (): Promise<string[]> =>
    (await db.admin.query("SELECT audit_id::text AS id FROM audit_events WHERE tenant_id = $1 AND audit_id <= (SELECT legacy_max_audit_id FROM audit_chain_genesis WHERE tenant_id = $1) ORDER BY audit_events.audit_id", [LEGACY_TENANT])).rows.map((r) => r.id as string);
  const withoutGuard = (sql: string, values: unknown[]): Promise<void> => withoutTrigger("audit_events", "audit_events_append_only", () => db.admin.query(sql, values));
  const codes = async (options: Parameters<typeof verifyAuditTenant>[2] = {}): Promise<string[]> => (await verifyAuditTenant(db.app, LEGACY_TENANT, options)).violations.map((v) => v.code);

  it("endret, slettet og tillagt rad eldre enn kjeden meldes (antall og digest), også når porsjonene er små", async () => {
    const [first, second] = await legacyIds();
    expect(await codes({ batchSize: 2 })).toEqual([]);
    await withoutGuard("UPDATE audit_events SET reason = 'endret' WHERE audit_id = $1", [second]);
    expect(await codes()).toEqual(["legacy_mismatch"]);
    await withoutGuard("UPDATE audit_events SET reason = NULL WHERE audit_id = $1", [second]);
    expect(await codes()).toEqual([]);
    await withoutGuard("DELETE FROM audit_events WHERE audit_id = $1", [first]);
    expect(await codes()).toEqual(["legacy_mismatch"]);
  });
});

describe("B: domener, sekvenser og hash", () => {
  it("domenet følger typen; hvert (tenant, domene) har egen sekvens fra 1 og egen lenke", async () => {
    await writeRows(db, T_A, ["memory.add", "security.test", "deploy.started", "recovery.requested", "memory.update", "idp_link_created"]);
    const rows = await chainRows(db.admin, T_A);
    expect(rows.map((r) => `${r.audit_domain}:${r.chain_seq}`)).toEqual(["platform:1", "platform:2", "security:1", "security:2", "tenant:1", "tenant:2"]);
    linked(rows);
  });

  it("domeneklassifiseringen (tabell)", async () => {
    const cases: [string, string][] = [
      ["security.audit_chain_violation", "security"], ["audit.checkpoint_failure", "security"], ["recovery_contact.changed", "security"], ["succession.started", "security"],
      ["break_glass.used", "security"], ["incident.opened", "security"], ["owner_controls.devices_revoked_all", "security"], ["company_lock.denied", "security"], ["device.trust_changed", "security"],
      ["retrieval_isolation_violation", "security"], ["secret.resolution_anomaly", "security"], ["kill_switch.activated", "security"],
      ["platform.config", "platform"], ["deploy.started", "platform"], ["backup.completed", "platform"], ["restore.completed", "platform"], ["idp.configured", "platform"], ["idp_link_revoked", "platform"],
      ["vault.bootstrap", "platform"], ["monitoring.alert", "platform"], ["ops.x", "platform"], ["dns.changed", "platform"], ["system.boot", "platform"], ["self_modification.merged", "platform"], ["evolution.owner_decision", "platform"],
      ["memory.add", "tenant"], ["tool.executed", "tenant"], ["authority.denied", "tenant"], ["vault.ref_revoked", "tenant"], ["device.enrolled", "tenant"], ["confirmation.approved", "tenant"],
      ["xsecurity.test", "tenant"], ["securityfoo", "tenant"]
    ];
    const got = await db.admin.query<{ t: string; d: string }>("SELECT t, jarvis_audit_domain(t) AS d FROM unnest($1::text[]) t", [cases.map(([t]) => t)]);
    expect(Object.fromEntries(got.rows.map((r) => [r.t, r.d]))).toEqual(Object.fromEntries(cases));
  });

  it("hashen dekker NØYAKTIG tabellens kolonner (en ny kolonne på audit_events må inn i en ny hash-versjon)", async () => {
    const columns = await db.admin.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'audit_events' ORDER BY ordinal_position");
    expect(columns.rows.map((r) => r.column_name).sort()).toEqual([...AUDIT_HASHED_COLUMNS].sort());
  });

  it("æraen inngår: samme kalenderfelt før og etter vår tidsregning gir ulik tekst og ulik hash", async () => {
    const text = (await db.admin.query<{ a: string; b: string }>("SELECT jarvis_audit_at_text('2026-01-02 03:04:05.123456+00'::timestamptz) AS a, jarvis_audit_at_text('2026-01-02 03:04:05.123456+00 BC'::timestamptz) AS b")).rows[0]!;
    expect(text.a).not.toBe(text.b);
    const tenant = "t-era";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'E', 'person')", [tenant]);
    await writeRows(db, tenant, ["memory.add"]);
    const id = (await chainRows(db.admin, tenant))[0]!.audit_id;
    const before = (await db.admin.query<{ f: string }>("SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS f FROM audit_events WHERE audit_id = $1", [id])).rows[0]!.f;
    await withoutTrigger("audit_events", "audit_events_append_only", () => db.admin.query("UPDATE audit_events SET at = $2::timestamptz WHERE audit_id = $1", [id, `${before}+00 BC`]));
    expect((await verifyAuditTenant(db.app, tenant)).violations.map((v) => v.code)).toEqual(["event_hash_mismatch"]);
  });

  it("TS-speilet og databaseformelen gir samme hash for vanskelige verdier (unicode, linjeskift, NULL mot tom streng, store tall, nøstet jsonb)", async () => {
    const weird = ["", "-1:", "æøå \u{1F600}", "a:b\nc\"d\\e", "%s $1 'x'", " ".repeat(3), "x".repeat(5000)];
    for (let i = 0; i < weird.length; i += 1) {
      const v = weird[i]!;
      await db.admin.query(
        `INSERT INTO audit_events (tenant_id, person_id, session_id, device_id, type, decision, reason, tool_id, action, capability_class, payload, task_id, trace_id, actor_kind, process, at)
         VALUES ($1, $2, $3, NULL, 'memory.add', $3, NULL, $3, '', NULL, $4::jsonb, $3, NULL, 'system', $3, $5::timestamptz)`,
        [T_B, "p", v, JSON.stringify({ z: v, a: { n: 1.5, big: null } }).replace('"big":null', '"big":12345678901234567890.123456789'), `2026-01-0${i + 1}T03:04:05.123456+02:00`]
      );
    }
    await db.admin.query("INSERT INTO audit_events (tenant_id, person_id, type, at) VALUES ($1, 'p', 'memory.add', '0044-03-15 12:00:00.000001+00 BC')", [T_B]);
    const rows = await chainRows(db.admin, T_B);
    expect(rows.length).toBeGreaterThanOrEqual(weird.length + 1);
    for (const row of rows) {
      expect(auditEventHash(row.prev_hash, row.chain_seq, row.audit_domain, await hashFields(row.audit_id)), `rad ${row.audit_id}`).toBe(row.event_hash);
    }
    expect((await verifyAuditTenant(db.app, T_B)).violation_count).toBe(0);
    // hashen er uavhengig av sesjonens tidssone og datostil
    const client = await db.admin.connect();
    try {
      await client.query("SET TimeZone = 'America/Los_Angeles'");
      await client.query("SET DateStyle = 'SQL, DMY'");
      const r = await client.query("SELECT jarvis_audit_event_hash(c.prev_hash, c.chain_seq, c.audit_domain, e) AS h, c.event_hash FROM audit_event_chain c JOIN audit_events e USING (audit_id) WHERE c.tenant_id = $1", [T_B]);
      expect(r.rows.filter((x) => x.h !== x.event_hash)).toEqual([]);
    } finally {
      client.release(true);
    }
  });
});

describe("C: samtidighet (mange skrivere, ingen hull, ingen gafler)", () => {
  it("12 samtidige skrivere med flerrads transaksjoner, tilbakerulling og savepoint: hver bekreftet rad kjedet nøyaktig én gang", async () => {
    const writers = 12;
    const rounds = 15;
    const types = ["memory.add", "security.test", "deploy.x"];
    const tenantOf = (w: number) => (w % 3 === 0 ? "t-conc-b" : "t-conc-a");
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-conc-a', 'CA', 'person'), ('t-conc-b', 'CB', 'person')");
    const committed: string[] = [];
    await Promise.all(Array.from({ length: writers }, async (_, w) => {
      for (let r = 0; r < rounds; r += 1) {
        const tenant = tenantOf(w);
        const client = await db.app.connect();
        const tag = `w${w}-r${r}`;
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
          await writeAudit(client, { tenant_id: tenant, person_id: P_A }, { type: types[(w + r) % 3]!, payload: { tag, n: 1 } });
          await client.query("SAVEPOINT s");
          await writeAudit(client, { tenant_id: tenant, person_id: P_A }, { type: "memory.update", payload: { tag, rolledback: true } });
          await client.query("ROLLBACK TO SAVEPOINT s");
          await writeAudit(client, { tenant_id: tenant, person_id: P_A }, { type: types[(w + r + 1) % 3]!, payload: { tag, n: 2 } });
          if (r % 5 === 4) await client.query("ROLLBACK");
          else {
            await client.query("COMMIT");
            committed.push(`${tag}:1`, `${tag}:2`);
          }
        } finally {
          client.release();
        }
      }
    }));
    const stored = await db.admin.query<{ k: string }>("SELECT (payload->>'tag') || ':' || (payload->>'n') AS k FROM audit_events WHERE tenant_id IN ('t-conc-a', 't-conc-b')");
    expect(stored.rows.map((r) => r.k).sort()).toEqual([...committed].sort());
    for (const tenant of ["t-conc-a", "t-conc-b"]) {
      const rows = await chainRows(db.admin, tenant);
      linked(rows);
      const events = Number((await db.admin.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [tenant])).rows[0].n);
      expect(rows.length).toBe(events);
      expect(await verifyAuditTenant(db.app, tenant)).toMatchObject({ violation_count: 0, checked: events });
    }
  }, 120_000);

  it("én transaksjon med to tenanter (kontekstbytte) og med SET CONSTRAINTS ALL IMMEDIATE kjedes riktig", async () => {
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-multi-a', 'MA', 'person'), ('t-multi-b', 'MB', 'person')");
    const client = await db.app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', 't-multi-a', true)");
      await writeAudit(client, { tenant_id: "t-multi-a", person_id: P_A }, { type: "memory.add" });
      await client.query("SELECT set_config('jarvis.tenant_id', 't-multi-b', true)");
      await writeAudit(client, { tenant_id: "t-multi-b", person_id: P_A }, { type: "memory.add" });
      await client.query("COMMIT");
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', 't-multi-a', true)");
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await writeAudit(client, { tenant_id: "t-multi-a", person_id: P_A }, { type: "memory.update" });
      expect((await client.query("SELECT count(*)::int AS n FROM audit_event_chain")).rows[0].n).toBe(2);
      expect((await client.query("SELECT current_setting('jarvis.tenant_id') AS t")).rows[0].t).toBe("t-multi-a");
      await client.query("COMMIT");
    } finally {
      client.release(true);
    }
    for (const tenant of ["t-multi-a", "t-multi-b"]) {
      linked(await chainRows(db.admin, tenant));
      expect((await verifyAuditTenant(db.app, tenant)).violation_count).toBe(0);
    }
    expect(await chainRows(db.admin, "t-multi-a")).toHaveLength(2);
  });

  const advisoryWaiters = async (): Promise<number> => (await db.admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n as number;
  const until = async (condition: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      if (await condition()) return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error("tidsavbrudd");
  };

  it("to transaksjoner som skriver i to tenanter i motsatt rekkefølge blir begge ferdige", async () => {
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-order-a', 'OA', 'person'), ('t-order-b', 'OB', 'person')");
    const holder = await db.admin.connect();
    const first = await db.app.connect();
    const second = await db.app.connect();
    const open = async (client: typeof first, order: readonly string[]): Promise<void> => {
      await client.query("BEGIN");
      for (const tenant of order) {
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
        await writeAudit(client, { tenant_id: tenant, person_id: P_A }, { type: "memory.add" });
      }
    };
    try {
      await open(first, ["t-order-a", "t-order-b"]);
      await open(second, ["t-order-b", "t-order-a"]);
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('jarvis_audit_chain:t-order-a', 0))");
      const a = first.query("COMMIT").then(() => "ok", (e: { code?: string }) => e.code ?? "feil");
      await until(async () => (await advisoryWaiters()) === 1);
      const b = second.query("COMMIT").then(() => "ok", (e: { code?: string }) => e.code ?? "feil");
      await until(async () => (await advisoryWaiters()) === 2);
      await holder.query("ROLLBACK");
      expect(await Promise.all([a, b])).toEqual(["ok", "ok"]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      first.release(true);
      second.release(true);
    }
    for (const tenant of ["t-order-a", "t-order-b"]) {
      linked(await chainRows(db.admin, tenant));
      expect(await verifyAuditTenant(db.app, tenant)).toMatchObject({ violation_count: 0, checked: 2 });
    }
  }, 60_000);

  it("noteringen skjer FØR raden settes inn: også med umiddelbare constraint-triggere tas kjedelåsene i fast rekkefølge", async () => {
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-note-a', 'NA', 'person'), ('t-note-b', 'NB', 'person')");
    const [first, second] = (await db.admin.query("SELECT t FROM unnest($1::text[]) AS t ORDER BY hashtextextended('jarvis_audit_chain:' || t, 0)", [["t-note-a", "t-note-b"]])).rows.map((r) => r.t as string) as [string, string];
    const holder = await db.admin.connect();
    const writer = await db.admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('jarvis_audit_chain:' || $1, 0))", [first]);
      const pid = (await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      await writer.query("BEGIN");
      await writer.query("SET CONSTRAINTS ALL IMMEDIATE");
      // én setning med radene i MOTSATT rekkefølge av låsrekkefølgen
      const done = writer.query("INSERT INTO audit_events (tenant_id, person_id, type) VALUES ($1, 'p', 'memory.add'), ($2, 'p', 'memory.add')", [second, first]).then(() => "ok", (e: { code?: string }) => e.code ?? "feil");
      await until(async () => (await advisoryWaiters()) === 1);
      expect((await db.admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = $1", [pid])).rows[0].n).toBe(0);
      await holder.query("ROLLBACK");
      expect(await done).toBe("ok");
      await writer.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release(true);
      writer.release(true);
    }
    for (const tenant of [first, second]) {
      linked(await chainRows(db.admin, tenant));
      expect(await verifyAuditTenant(db.app, tenant)).toMatchObject({ violation_count: 0, checked: 1 });
    }
  }, 60_000);

  it("kjeding skjer ved COMMIT: en åpen transaksjon holder ingen lås for andre skrivere i samme tenant", async () => {
    expect((await db.admin.query("SELECT tgdeferrable, tginitdeferred FROM pg_trigger WHERE tgname = 'audit_events_chain_trg'")).rows[0]).toEqual({ tgdeferrable: true, tginitdeferred: true });
    const open = await db.app.connect();
    try {
      await open.query("BEGIN");
      await open.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T_A]);
      await writeAudit(open, { tenant_id: T_A, person_id: P_A }, { type: "memory.add" });
      const other = await db.app.connect();
      try {
        await other.query("BEGIN");
        await other.query("SET LOCAL lock_timeout = '2s'");
        await other.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T_A]);
        await writeAudit(other, { tenant_id: T_A, person_id: P_A }, { type: "memory.add" });
        await other.query("COMMIT");
      } finally {
        other.release(true);
      }
      await open.query("COMMIT");
    } finally {
      open.release(true);
    }
    expect((await verifyAuditTenant(db.app, T_A)).violation_count).toBe(0);
  });

  it("den utsatte kjedingen setter kalleren tilbake til sin egen tenant-kontekst", async () => {
    const client = await db.app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T_A]);
      await writeAudit(client, { tenant_id: T_A, person_id: P_A }, { type: "memory.add" });
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T_B]);
      await client.query("SET CONSTRAINTS audit_events_chain_trg IMMEDIATE");
      expect((await client.query("SELECT current_setting('jarvis.tenant_id') AS t")).rows[0].t).toBe(T_B);
      await client.query("COMMIT");
    } finally {
      client.release(true);
    }
  });

  it("under REPEATABLE READ meldes et sammenstøt ved COMMIT som serialiseringsfeil (40001), og et nytt forsøk går gjennom", async () => {
    const tenant = "t-repeatable";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'R', 'person')", [tenant]);
    await writeRows(db, tenant, ["memory.add"]);
    const client = await db.app.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      await writeAudit(client, { tenant_id: tenant, person_id: P_A }, { type: "memory.add" });
      await writeRows(db, tenant, ["memory.add"]);
      await expect(client.query("COMMIT")).rejects.toMatchObject({ code: "40001" });
    } finally {
      client.release(true);
    }
    await writeRows(db, tenant, ["memory.add"]);
    expect((await verifyAuditTenant(db.app, tenant)).violation_count).toBe(0);
    expect((await chainRows(db.admin, tenant)).length).toBe(3);
  });

  it("antall leste revisjonsrader vokser lineært med antall skrevne i en transaksjon", async () => {
    const tenant = "t-linear";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'L', 'person')", [tenant]);
    await writeRows(db, tenant, Array.from({ length: 1500 }, () => "memory.add"));
    await db.admin.query("ANALYZE audit_events, audit_event_chain");
    const written = 500;
    const client = await db.app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      for (let i = 0; i < written; i += 1) await writeAudit(client, { tenant_id: tenant, person_id: P_A }, { type: "memory.add" });
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const read = (await client.query("SELECT coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0) AS n FROM pg_stat_xact_user_tables WHERE relname = 'audit_events'")).rows[0].n as string;
      expect(Number(read)).toBeLessThan(written * 20);
      await client.query("COMMIT");
    } finally {
      client.release(true);
    }
  }, 120_000);

  it("en lås som holdes for lenge gir synlig COMMIT-feil i stedet for evig venting, og ingen rad blir stående uten kjede", async () => {
    const holder = await db.admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('jarvis_audit_chain:' || $1, 0))", [T_A]);
      const before = Number((await db.admin.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [T_A])).rows[0].n);
      expect((await db.admin.query("SELECT proconfig FROM pg_proc WHERE proname = 'jarvis_audit_chain_next'")).rows[0].proconfig).toContain("lock_timeout=30s");
      await db.admin.query("ALTER FUNCTION jarvis_audit_chain_next(bigint, text) SET lock_timeout = '500ms'");
      await expect(writeRows(db, T_A, ["memory.add"])).rejects.toThrow(/lock timeout/);
      expect(Number((await db.admin.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [T_A])).rows[0].n)).toBe(before);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await db.admin.query("ALTER FUNCTION jarvis_audit_chain_next(bigint, text) SET lock_timeout = '30s'");
    }
    await writeRows(db, T_A, ["memory.add"]);
    expect((await verifyAuditTenant(db.app, T_A)).violation_count).toBe(0);
  });
});

describe("D: runtime-rollen kan ikke endre eller forfalske kjeden", () => {
  const AS_APP = async (tenant: string, sql: string, values: unknown[] = []) => withTenantTransaction(db.app, tenant, (c) => c.query(sql, values));

  beforeAll(async () => {
    await writeRows(db, T_A, ["memory.add", "memory.update"]);
    await writeRows(db, T_B, ["memory.add"]);
  });

  it("rettighetene alene (uten triggerne) gir runtime verken UPDATE, DELETE eller TRUNCATE, heller ikke når en tidligere ALTER DEFAULT PRIVILEGES ville gitt dem", async () => {
    for (const table of ["audit_event_chain", "audit_checkpoints", "audit_chain_genesis"]) {
      const r = await db.admin.query(
        "SELECT has_any_column_privilege('jarvis_mc13b_rt', $1, 'UPDATE') AS u, has_table_privilege('jarvis_mc13b_rt', $1, 'DELETE') AS d, has_table_privilege('jarvis_mc13b_rt', $1, 'TRUNCATE') AS t", [table]);
      expect(r.rows[0], table).toEqual({ u: false, d: false, t: false });
    }
    expect((await db.admin.query("SELECT has_table_privilege('jarvis_mc13b_rt', 'audit_chain_genesis', 'INSERT') AS i")).rows[0].i).toBe(false);
  });

  it("ingen UPDATE, DELETE eller TRUNCATE på kjede, sjekkpunkter eller genesis; genesis kan ikke settes inn", async () => {
    for (const table of ["audit_events", "audit_event_chain", "audit_checkpoints", "audit_chain_genesis"]) {
      for (const sql of [`UPDATE ${table} SET tenant_id = tenant_id`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
        await expect(AS_APP(T_A, sql), sql).rejects.toThrow(/permission denied|append_only_table/);
      }
    }
    await expect(AS_APP(T_A, "INSERT INTO audit_chain_genesis (tenant_id, legacy_max_audit_id, source) VALUES ($1, 1000000, 'restore')", [T_A])).rejects.toThrow(/permission denied/);
    await expect(AS_APP(T_A, "SELECT jarvis_audit_chain_rebaseline()")).rejects.toThrow(/permission denied/);
  });

  it("direkte innsetting i kjeden kan ikke velge sekvens eller hash (alle felt regnes på nytt) og kan ikke doble en rad", async () => {
    const chained = (await chainRows(db.admin, T_A))[0]!;
    await expect(AS_APP(T_A, "INSERT INTO audit_event_chain VALUES ($1, $2, 'security', 1, $3, $3, now())", [chained.audit_id, T_A, AUDIT_GENESIS_PREV_HASH])).rejects.toThrow(/duplicate key|unique/);
    // en rad uten kjede (triggeren slått av av admin) kan «kjedes» av runtime, men kun med den sanne hashen
    await withoutTrigger("audit_events", "audit_events_chain_trg", () => writeRows(db, T_A, ["memory.add"]));
    const orphan = (await db.admin.query("SELECT e.audit_id::text AS id FROM audit_events e LEFT JOIN audit_event_chain c USING (audit_id) WHERE e.tenant_id = $1 AND c.audit_id IS NULL", [T_A])).rows[0].id as string;
    await AS_APP(T_A, "INSERT INTO audit_event_chain VALUES ($1, $2, 'platform', 777, $3, $3, '2000-01-01')", [orphan, T_A, "f".repeat(64)]);
    const added = (await chainRows(db.admin, T_A)).find((r) => r.audit_id === orphan)!;
    expect(added.audit_domain).toBe("tenant");
    expect(added.chain_seq).not.toBe("777");
    expect(added.event_hash).not.toBe("f".repeat(64));
    expect((await verifyAuditTenant(db.app, T_A)).violation_count).toBe(0);
  });

  it("kryss-tenant: under kontekst B kan A-rader verken leses eller kjedes", async () => {
    const aRow = (await chainRows(db.admin, T_A))[0]!;
    expect((await AS_APP(T_B, "SELECT count(*)::int AS n FROM audit_event_chain WHERE tenant_id = $1", [T_A])).rows[0].n).toBe(0);
    expect((await AS_APP(T_B, "SELECT count(*)::int AS n FROM audit_chain_genesis WHERE tenant_id = $1", [LEGACY_TENANT])).rows[0].n).toBe(0);
    await expect(AS_APP(T_B, "INSERT INTO audit_event_chain VALUES ($1, $2, 'tenant', 1, $3, $3, now())", [aRow.audit_id, T_A, AUDIT_GENESIS_PREV_HASH])).rejects.toThrow(/audit_chain_event_missing|row-level security/);
  });

  it("sjekkpunkt-vakten avviser feil rot, feil rekkevidde og feil genesis (også fra runtime med rett SQL)", async () => {
    const rows = (await chainRows(db.admin, T_B)).filter((r) => r.audit_domain === "tenant");
    const last = rows[rows.length - 1]!;
    const insert = (from: number, to: number, root: string, legacy = 0, digest = AUDIT_GENESIS_PREV_HASH) =>
      AS_APP(T_B, "INSERT INTO audit_checkpoints (tenant_id, audit_domain, from_seq, to_seq, root_hash, genesis_legacy_max, genesis_digest) VALUES ($1, 'tenant', $2, $3, $4, $5, $6)", [T_B, from, to, root, legacy, digest]);
    await expect(insert(1, Number(last.chain_seq), "e".repeat(64))).rejects.toThrow(/audit_checkpoint_root/);
    await expect(insert(2, Number(last.chain_seq), last.event_hash)).rejects.toThrow(/audit_checkpoint_range/);
    await expect(insert(1, Number(last.chain_seq) + 5, last.event_hash)).rejects.toThrow(/audit_checkpoint_root/);
    await expect(insert(1, Number(last.chain_seq), last.event_hash, 4)).rejects.toThrow(/audit_checkpoint_genesis/);
    await expect(insert(1, Number(last.chain_seq), last.event_hash, 0, "1".repeat(64))).rejects.toThrow(/audit_checkpoint_genesis/);
    await insert(1, Number(last.chain_seq), last.event_hash);
    await expect(insert(1, Number(last.chain_seq), last.event_hash)).rejects.toThrow(/audit_checkpoint_range/);
  });

  it("to samtidige sjekkpunkt-innsettinger på samme scope køes: den andre ser den første og avvises", async () => {
    const tenant = "t-ckpt";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'K', 'person')", [tenant]);
    await writeRows(db, tenant, ["memory.add", "memory.add", "memory.add"]);
    const rows = await chainRows(db.admin, tenant);
    const insert = "INSERT INTO audit_checkpoints (tenant_id, audit_domain, from_seq, to_seq, root_hash, genesis_legacy_max, genesis_digest) VALUES ($1, 'tenant', 1, $2, $3, 0, $4)";
    const one = await db.app.connect();
    const two = await db.app.connect();
    try {
      await one.query("BEGIN");
      await one.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      await one.query(insert, [tenant, 2, rows[1]!.event_hash, AUDIT_GENESIS_PREV_HASH]);
      await two.query("BEGIN");
      await two.query("SET LOCAL lock_timeout = '20s'");
      await two.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      const second = two.query(insert, [tenant, 3, rows[2]!.event_hash, AUDIT_GENESIS_PREV_HASH]).then(() => "lagret", (e: { message: string }) => e.message);
      await new Promise((done) => setTimeout(done, 300));
      await one.query("COMMIT");
      expect(await second).toMatch(/audit_checkpoint_range/);
    } finally {
      one.release(true);
      two.release(true);
    }
  });

  it("migrasjon 180 stopper selv, før noe opprettes, for en rolle som ikke ser alle revisjonsrader", async () => {
    const sql = await readFile(join(MIGRATIONS, "180_audit_chain.sql"), "utf8");
    const client = await db.app.connect();
    try {
      await client.query("BEGIN");
      await expect(client.query(sql)).rejects.toThrow(/audit_chain_genesis_requires_rls_bypass/);
      await client.query("ROLLBACK");
    } finally {
      client.release(true);
    }
  });

  it("genesis-funksjonene nektes for en rolle som ikke ser alle revisjonsrader, også med EXECUTE", async () => {
    await db.admin.query("GRANT EXECUTE ON FUNCTION jarvis_audit_chain_baseline(text), jarvis_audit_chain_rebaseline() TO jarvis_mc13b_rt");
    try {
      await expect(AS_APP(T_A, "SELECT jarvis_audit_chain_rebaseline()")).rejects.toThrow(/audit_chain_genesis_requires_rls_bypass/);
    } finally {
      await db.admin.query("REVOKE EXECUTE ON FUNCTION jarvis_audit_chain_baseline(text), jarvis_audit_chain_rebaseline() FROM jarvis_mc13b_rt");
    }
  });

  it("append-only gjelder også admin, i vanlig økt og under session_replication_role = replica (alle fire tabeller, alle tre operasjonene)", async () => {
    const tables = ["audit_events", "audit_event_chain", "audit_checkpoints", "audit_chain_genesis"];
    for (const table of tables) expect((await db.admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBeGreaterThan(0);
    const client = await db.admin.connect();
    try {
      for (const mode of ["origin", "replica"]) {
        await client.query(`SET session_replication_role = ${mode}`);
        for (const table of tables) {
          for (const sql of [`UPDATE ${table} SET tenant_id = tenant_id`, `DELETE FROM ${table}`, `TRUNCATE ${table} CASCADE`]) {
            await expect(client.query(sql), `${mode}: ${sql}`).rejects.toThrow(/append_only_table/);
          }
        }
      }
    } finally {
      client.release(true);
    }
  });
});
