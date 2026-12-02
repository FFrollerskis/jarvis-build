import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventOutboxError, appendEventV2, consumeEvents, createPool, runMigrations, type DeliveredEvent } from "@jarvis/core";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "./support/dx1-db.ts";

/**
 * WP-DX1a K5: migrasjon 250 OPPOVER fra main-skjemaet (alle migrasjoner før 250) med eksisterende, append-only `events`-rader. Beviser mot EKTE Postgres 16 med runtime-rollen (NOSUPERUSER/NOBYPASSRLS) at
 *  (a) ALTER av den append-only, FORCE-RLS-beskyttede tabellen virker, og at ingen eksisterende rad er endret (byte-lik før/etter),
 *  (b) identitets- og xid8-kolonnene er fylt for gamle rader og leverbare (under horisonten),
 *  (c) append-only-utløseren, FORCE RLS, policyen og GRANT er uendret (kun den nye `tx_id`-stemplingen er lagt til),
 *  (d) runtime-rollen kan skrive uten å oppgi seq/tx_id, og kan IKKE sette en egen tx_id (utløseren stempler),
 *  (e) CHECK-en binder v2-feltene sammen (alt eller ingenting),
 *  (f) `event_consumer_cursors` er tenant-isolert, uten DELETE-grant og med konsistent blokkert-tilstand,
 *  (g) xid8-/horisont-primitivene finnes på denne serveren, og to restore-veier: `--data-only` inn i et ferdig migrert skjema normaliserer `tx_id` (utløseren finnes under COPY), mens repoets EKTE backup (pg_dump -Fc av hele databasen ->
 *      pg_restore inn i en TOM database) BEVARER `tx_id` og markører ordrett (utløseren opprettes etter dataene): levering feiler da lukket til operatøren har normalisert radene (fiks-runde 1, MEDIUM-1).
 */
const TENANT_A = "dx1-m-tenant-a";
const TENANT_B = "dx1-m-tenant-b";
const PERSON_A = "dx1-m-person-a";
const PERSON_B = "dx1-m-person-b";
const N_OLD = 40;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let db: Dx1Db;
let applied: string[] = [];
let before: Record<string, unknown>[] = [];
let beforeCatalog: Record<string, unknown> = {};
let relfilenodeBefore = "";

const SNAPSHOT_SQL = `SELECT event_id::text AS event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload::text AS payload,
                             occurred_at::text AS occurred_at, recorded_at::text AS recorded_at FROM events ORDER BY event_id`;

const CATALOG_SQL = `
  SELECT
    (SELECT jsonb_agg(jsonb_build_array(tgname, pg_get_triggerdef(oid)) ORDER BY tgname) FROM pg_trigger WHERE tgrelid = 'events'::regclass AND NOT tgisinternal) AS triggers,
    (SELECT jsonb_agg(jsonb_build_array(polname, polcmd, polpermissive, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)) ORDER BY polname) FROM pg_policy WHERE polrelid = 'events'::regclass) AS policies,
    (SELECT jsonb_build_array(relrowsecurity, relforcerowsecurity) FROM pg_class WHERE oid = 'events'::regclass) AS rls,
    (SELECT jsonb_build_array(has_table_privilege('jarvis_app', 'events', 'SELECT'), has_table_privilege('jarvis_app', 'events', 'INSERT'), has_table_privilege('jarvis_app', 'events', 'UPDATE'),
            has_table_privilege('jarvis_app', 'events', 'DELETE'), has_table_privilege('jarvis_app', 'events', 'TRUNCATE')) ) AS privileges`;

beforeAll(async () => {
  db = await startDx1Db("dx1m", { stopBefore: 250 });
  await seedDx1Tenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
  const payloads: unknown[] = [{}, { "æøå": "Ærlig", n: 1.5 }, { nested: { a: [1, 2, { b: null }], c: true } }, { big: "x".repeat(20_000) }, { list: ["a", "b"], t: "2026-12-01T10:00:00Z" }];
  for (let i = 0; i < N_OLD; i += 1) {
    const tenant = i % 2 === 0 ? TENANT_A : TENANT_B;
    await db.adminPool.query(
      `INSERT INTO events (event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
      [
        uuid(i + 1), `old-${i}`, tenant, i % 3 === 0 ? null : (tenant === TENANT_A ? PERSON_A : PERSON_B), i % 4 === 0 ? null : `sess-${i}`, i % 5 === 0 ? null : `task-${i}`,
        i % 2 === 0 ? "ai_council" : "ai_collaboration", i % 2 === 0 ? "council_result" : "collaboration_result", (["trusted", "internal", "untrusted"] as const)[i % 3],
        JSON.stringify(payloads[i % payloads.length]), new Date(Date.UTC(2026, 10, 1, 12, 0, 0, i * 7)).toISOString()
      ]
    );
  }
  before = (await db.adminPool.query(SNAPSHOT_SQL)).rows as Record<string, unknown>[];
  beforeCatalog = (await db.adminPool.query(CATALOG_SQL)).rows[0] as Record<string, unknown>;
  relfilenodeBefore = ((await db.adminPool.query("SELECT relfilenode::text AS f FROM pg_class WHERE oid = 'events'::regclass")).rows[0] as { f: string }).f;
  applied = await db.migrateRemaining();
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const tenantTx = async <T>(client: pg.ClientBase, tenant: string, fn: () => Promise<T>): Promise<T> => {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    const r = await fn();
    await client.query("COMMIT");
    return r;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
};

const V2 = {
  envelope_version: 2,
  trace_id: "0af7651916cd43dd8448eb211c80319c",
  span_id: "b7ad6b7169203331",
  observed_at: "2026-12-01T10:00:01.000Z",
  payload_schema_version: "1.0.0",
  actor_ref: "user:p-1",
  component_id: "core.event-transport",
  content_digest: "a".repeat(64)
};

let counter = 1000;
/**
 * Setter inn en hendelse som en gitt klient (admin eller app); `extra` overstyrer/legger til kolonner. Returnerer feilen (SQLSTATE + melding) eller null. `inTx`: kalleren har en åpen transaksjon (da brukes et
 * savepoint så en feil ikke forgifter den); ellers kjøres INSERT i autocommit.
 */
async function insertRaw(client: pg.ClientBase, tenant: string, extra: Record<string, unknown> = {}, suffix = "", inTx = true): Promise<{ code?: string; message: string } | null> {
  counter += 1;
  const row: Record<string, unknown> = { event_id: uuid(counter), idempotency_key: `k-${counter}${suffix}`, tenant_id: tenant, source: "t", type: "t", trust_level: "internal", payload: "{}", occurred_at: "2026-12-01T10:00:00Z", ...extra };
  const cols = Object.keys(row);
  try {
    if (inTx) await client.query("SAVEPOINT ins");
    await client.query(`INSERT INTO events (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((c) => row[c]));
    if (inTx) await client.query("RELEASE SAVEPOINT ins");
    return null;
  } catch (e) {
    if (inTx) await client.query("ROLLBACK TO SAVEPOINT ins");
    const err = e as { code?: string; message: string };
    return err.code !== undefined ? { code: err.code, message: err.message } : { message: err.message };
  }
}

describe("(a) eksisterende rader er uendret", () => {
  it("migrasjon 250 ble anvendt oppover fra main-skjemaet, og alle 40 gamle rader er BYTE-like før og etter (ingen kolonne, ingen nyttelast, ingen tidsstempel endret)", async () => {
    expect(applied.some((f) => f.startsWith("250_"))).toBe(true);
    expect(before).toHaveLength(N_OLD);
    const after = (await db.adminPool.query(SNAPSHOT_SQL)).rows as Record<string, unknown>[];
    expect(after).toEqual(before);
  });

  it("de nye v2-feltene er NULL for alle gamle rader (v1-paritet: eldre kode ser ingen forskjell)", async () => {
    const r = (
      await db.adminPool.query(
        `SELECT count(*)::int AS n,
                (count(envelope_version) + count(trace_id) + count(span_id) + count(parent_span_id) + count(observed_at) + count(payload_schema_version) + count(actor_ref) + count(payload_ref)
                 + count(causal_parent_event_id) + count(memory_space_id) + count(component_id) + count(content_digest))::int AS filled FROM events`
      )
    ).rows[0] as { n: number; filled: number };
    expect(r).toEqual({ n: N_OLD, filled: 0 });
  });
});

describe("(b) leveringskolonnene er fylt for gamle rader", () => {
  it("ALTER med en identitetskolonne SKRIVER OM tabellen (nytt relfilenode; ACCESS EXCLUSIVE-lås mens den pågår, varighet proporsjonal med tabellstørrelsen: dokumentert i runbooken), og gamle rader får seq i fysisk rekkefølge (her lik innsettingsrekkefølgen)", async () => {
    const relfilenodeAfter = ((await db.adminPool.query("SELECT relfilenode::text AS f FROM pg_class WHERE oid = 'events'::regclass")).rows[0] as { f: string }).f;
    expect(relfilenodeBefore).not.toBe("");
    expect(relfilenodeAfter).not.toBe(relfilenodeBefore);
    const bySeq = (await db.adminPool.query("SELECT event_id::text AS event_id FROM events ORDER BY seq")).rows.map((r) => (r as { event_id: string }).event_id);
    expect(bySeq).toEqual(Array.from({ length: N_OLD }, (_, i) => uuid(i + 1)));
  });

  it("seq er unik og ikke-null, tx_id er én felles verdi (migrasjonens transaksjon) og ligger under horisonten: gamle rader er leverbare", async () => {
    const r = (
      await db.adminPool.query(
        `SELECT count(DISTINCT seq)::int AS seqs, count(seq)::int AS seq_filled, count(DISTINCT tx_id)::int AS txs, count(tx_id)::int AS tx_filled,
                bool_and(tx_id < pg_snapshot_xmin(pg_current_snapshot())) AS deliverable FROM events`
      )
    ).rows[0] as Record<string, unknown>;
    expect(r).toEqual({ seqs: N_OLD, seq_filled: N_OLD, txs: 1, tx_filled: N_OLD, deliverable: true });
  });

  it("leveringsindeksen er (tenant, tx_id, seq), seq er GLOBALT unik, og identitetskolonnen er GENERATED ALWAYS", async () => {
    const idx = (await db.adminPool.query("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'events' AND indexname IN ('events_delivery_idx', 'events_seq_key') ORDER BY indexname")).rows as Array<{ indexname: string; indexdef: string }>;
    expect(idx.map((i) => i.indexdef)).toEqual([
      "CREATE INDEX events_delivery_idx ON public.events USING btree (tenant_id, tx_id, seq)",
      "CREATE UNIQUE INDEX events_seq_key ON public.events USING btree (seq)"
    ]);
    const col = (await db.adminPool.query("SELECT is_identity, identity_generation, is_nullable FROM information_schema.columns WHERE table_name = 'events' AND column_name = 'seq'")).rows[0] as Record<string, string>;
    expect(col).toMatchObject({ is_identity: "YES", identity_generation: "ALWAYS" });
    const tx = (await db.adminPool.query("SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'events' AND column_name = 'tx_id'")).rows[0] as Record<string, string>;
    expect(tx).toEqual({ data_type: "xid8", is_nullable: "NO" });
  });
});

describe("(c) append-only, FORCE RLS, policy og GRANT er uendret", () => {
  it("katalogen er lik før og etter, bortsett fra at stemplingsutløseren er lagt til", async () => {
    const after = (await db.adminPool.query(CATALOG_SQL)).rows[0] as { triggers: Array<[string, string]>; policies: unknown; rls: unknown; privileges: unknown };
    const b = beforeCatalog as { triggers: Array<[string, string]> };
    expect(after.policies).toEqual((beforeCatalog as { policies: unknown }).policies);
    expect(after.rls).toEqual([true, true]);
    expect(after.rls).toEqual((beforeCatalog as { rls: unknown }).rls);
    expect(after.privileges).toEqual((beforeCatalog as { privileges: unknown }).privileges);
    expect(after.privileges).toEqual([true, true, false, false, false]); // jarvis_app: kun SELECT og INSERT (aldri UPDATE/DELETE/TRUNCATE)
    const names = after.triggers.map((t) => t[0]);
    expect(names).toEqual(["events_append_only", "events_stamp_tx_trg"]);
    expect(after.triggers.find((t) => t[0] === "events_append_only")).toEqual(b.triggers.find((t) => t[0] === "events_append_only"));
    expect(after.triggers.find((t) => t[0] === "events_stamp_tx_trg")?.[1]).toMatch(/BEFORE INSERT ON public\.events FOR EACH ROW EXECUTE FUNCTION events_stamp_tx\(\)/);
  });

  it("UPDATE og DELETE avvises fortsatt av databasen (utløseren), også for superbrukeren: ingen vei forbi append-only", async () => {
    await expect(db.adminPool.query("UPDATE events SET type = 'x' WHERE event_id = $1", [uuid(1)])).rejects.toThrow(/append_only_table/);
    await expect(db.adminPool.query("DELETE FROM events WHERE event_id = $1", [uuid(1)])).rejects.toThrow(/append_only_table/);
    const c = await db.connect("app");
    try {
      await expect(tenantTx(c, TENANT_A, () => c.query("UPDATE events SET type = 'x'"))).rejects.toThrow();
      await expect(tenantTx(c, TENANT_A, () => c.query("DELETE FROM events"))).rejects.toThrow();
    } finally {
      await c.end();
    }
  });

  it("tenant-isolasjonen gjelder fortsatt: A ser kun sine 20 rader, B sine 20, og uten kontekst ser ingen noe", async () => {
    const c = await db.connect("app");
    try {
      expect((await tenantTx(c, TENANT_A, () => c.query("SELECT count(*)::int AS n FROM events"))).rows[0]).toMatchObject({ n: N_OLD / 2 });
      expect((await tenantTx(c, TENANT_B, () => c.query("SELECT count(*)::int AS n FROM events"))).rows[0]).toMatchObject({ n: N_OLD / 2 });
      expect((await c.query("SELECT count(*)::int AS n FROM events")).rows[0]).toMatchObject({ n: 0 });
    } finally {
      await c.end();
    }
  });
});

describe("(d) skriving som runtime-rolle", () => {
  it("INSERT uten seq/tx_id virker: seq gis av databasen (høyere enn alle gamle), tx_id = innsettende transaksjon", async () => {
    const c = await db.connect("app");
    try {
      await tenantTx(c, TENANT_A, async () => {
        expect(await insertRaw(c, TENANT_A)).toBeNull();
        const r = (await c.query("SELECT seq::text AS seq, tx_id::text AS tx, pg_current_xact_id()::text AS now_tx, (tx_id = pg_current_xact_id()) AS stamped FROM events WHERE tenant_id = $1 ORDER BY events.seq DESC LIMIT 1", [TENANT_A])).rows[0] as { seq: string; tx: string; now_tx: string; stamped: boolean };
        expect(r.stamped, JSON.stringify(r)).toBe(true);
        expect(Number(r.seq)).toBeGreaterThan(N_OLD);
      });
    } finally {
      await c.end();
    }
  });

  it("en egen tx_id kan IKKE settes: utløseren overstyrer med innsettende transaksjon (en hendelse kan ikke skjules for konsumentene ved å sette en lav verdi, eller sendes fremover med en høy)", async () => {
    const c = await db.connect("app");
    try {
      await tenantTx(c, TENANT_A, async () => {
        for (const forged of ["1", "0", "18446744073709551615", "4294967296"]) {
          expect(await insertRaw(c, TENANT_A, { tx_id: forged }), `tx_id=${forged}`).toBeNull();
          const r = (await c.query("SELECT (tx_id = pg_current_xact_id()) AS stamped, tx_id::text AS tx FROM events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1", [TENANT_A])).rows[0] as { stamped: boolean; tx: string };
          expect(r.stamped, `tx_id=${forged} ble ${r.tx}`).toBe(true);
        }
      });
    } finally {
      await c.end();
    }
  });

  it("seq er GENERATED ALWAYS: en eksplisitt verdi avvises. OVERRIDING SYSTEM VALUE er en bevisst, privilegert vei: seq er kun et sorteringsledd INNEN en transaksjon (tx_id stemples uansett), og den kan aldri kollidere (global unik indeks)", async () => {
    const c = await db.connect("app");
    try {
      await tenantTx(c, TENANT_A, async () => {
        const e = await insertRaw(c, TENANT_A, { seq: "999999" });
        expect(e?.message).toMatch(/cannot insert a non-DEFAULT value into column "seq"/);
        // Med OVERRIDING SYSTEM VALUE kan en skriver velge en LEDIG seq, men raden stemples fortsatt med innsettende tx_id, så den havner alltid ETTER alle markører i (tx_id, seq)-rekkefølgen.
        const overriding = async (seq: number): Promise<{ code?: string } | null> => {
          counter += 1;
          try {
            await c.query("SAVEPOINT ov");
            await c.query("INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at, seq) OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3,'t','t','internal','{}','2026-12-01T10:00:00Z', $4)", [uuid(counter), `ov-${counter}`, TENANT_A, seq]);
            await c.query("RELEASE SAVEPOINT ov");
            return null;
          } catch (err) {
            await c.query("ROLLBACK TO SAVEPOINT ov");
            return { code: (err as { code?: string }).code ?? "" };
          }
        };
        expect(await overriding(900_001)).toBeNull();
        const r = (await c.query("SELECT seq::text AS seq, (tx_id = pg_current_xact_id()) AS stamped FROM events WHERE seq = 900001")).rows[0] as { seq: string; stamped: boolean };
        expect(r).toEqual({ seq: "900001", stamped: true });
        expect(await overriding(900_001)).toEqual({ code: "23505" }); // samme seq to ganger: unikhetsbrudd
        expect(await overriding(7)).toEqual({ code: "23505" }); // en eksisterende (migrasjonens) seq kan heller ikke gjenbrukes
      });
    } finally {
      await c.end();
    }
  });

  it("rolled-back skriving etterlater ingen rad, men forbruker seq (hull i seq er normalt: derfor er horisonten, ikke seq, bevis på fullstendighet)", async () => {
    const c = await db.connect("app");
    try {
      const nextval = async (): Promise<number> => Number(((await db.adminPool.query("SELECT nextval(pg_get_serial_sequence('events', 'seq'))::text AS v")).rows[0] as { v: string }).v);
      const v0 = await nextval();
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_A]);
      expect(await insertRaw(c, TENANT_A, {}, "-rolled-back")).toBeNull();
      await c.query("ROLLBACK");
      expect((await db.adminPool.query("SELECT count(*)::int AS n FROM events WHERE idempotency_key LIKE '%-rolled-back'")).rows[0]).toMatchObject({ n: 0 });
      expect(await nextval()).toBe(v0 + 2); // den tilbakerullede raden forbrukte én seq-verdi (hullet), og denne nextval en til
    } finally {
      await c.end();
    }
  });
});

describe("(e) CHECK-en binder v2-feltene: alt eller ingenting", () => {
  let admin: pg.Client;
  // Superbruker i autocommit (ingen RLS-kontekst trengs; CHECK gjelder uansett rolle).
  const rejected = async (extra: Record<string, unknown>): Promise<string | undefined> => (await insertRaw(admin, TENANT_A, extra, "", false))?.code;
  beforeAll(async () => {
    admin = await db.connect("admin");
  });
  afterAll(async () => {
    await admin?.end();
  });

  it("en gyldig v2-rad (med og uten payload_ref) godtas", async () => {
    expect(await insertRaw(admin, TENANT_A, { ...V2 }, "", false)).toBeNull();
    expect(await insertRaw(admin, TENANT_A, { ...V2, parent_span_id: "00f067aa0ba902b7", memory_space_id: "personal", causal_parent_event_id: uuid(1) }, "", false)).toBeNull();
    expect(await insertRaw(admin, TENANT_A, { ...V2, payload_ref: JSON.stringify({ kind: "artifact", id: "art-1" }), payload: "{}" }, "", false)).toBeNull();
  });

  it("delvis v2 avvises (23514): hver påkrevd v2-kolonne fjernet, og v2-felt uten envelope_version", async () => {
    for (const key of ["envelope_version", "trace_id", "span_id", "observed_at", "payload_schema_version", "actor_ref", "component_id", "content_digest"]) {
      const partial: Record<string, unknown> = { ...V2 };
      delete partial[key];
      expect(await rejected(partial), `uten ${key}`).toBe("23514");
    }
    expect(await rejected({ trace_id: V2.trace_id })).toBe("23514");
    expect(await rejected({ memory_space_id: "personal" })).toBe("23514");
    expect(await rejected({ payload_ref: JSON.stringify({ kind: "task", id: "t" }) })).toBe("23514");
  });

  it("ugyldige verdier avvises: versjon, W3C-ID-er (alle-null, store bokstaver, feil lengde), forelder lik spennet, skjemaversjon, aktør, komponent, digest, rom, forelder-hendelse lik seg selv", async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ["envelope_version=1", { ...V2, envelope_version: 1 }],
      ["envelope_version=3", { ...V2, envelope_version: 3 }],
      ["trace alle-null", { ...V2, trace_id: "0".repeat(32) }],
      ["trace store bokstaver", { ...V2, trace_id: V2.trace_id.toUpperCase() }],
      ["trace for kort", { ...V2, trace_id: V2.trace_id.slice(1) }],
      ["span alle-null", { ...V2, span_id: "0".repeat(16) }],
      ["span for lang", { ...V2, span_id: `${V2.span_id}0` }],
      ["parent alle-null", { ...V2, parent_span_id: "0".repeat(16) }],
      ["parent lik span", { ...V2, parent_span_id: V2.span_id }],
      ["skjemaversjon 1.0", { ...V2, payload_schema_version: "1.0" }],
      ["skjemaversjon med ledende null", { ...V2, payload_schema_version: "01.0.0" }],
      ["aktør uten art", { ...V2, actor_ref: "p-1" }],
      ["aktør med mellomrom", { ...V2, actor_ref: "user:a b" }],
      ["aktør med kolon i id", { ...V2, actor_ref: "user:a:b" }],
      ["komponent uten punktum", { ...V2, component_id: "core" }],
      ["komponent med store bokstaver", { ...V2, component_id: "Core.policy" }],
      ["komponent for lang", { ...V2, component_id: `core.${"a".repeat(64)}` }],
      ["digest for kort", { ...V2, content_digest: "a".repeat(63) }],
      ["digest store bokstaver", { ...V2, content_digest: "A".repeat(64) }],
      ["ukjent rom", { ...V2, memory_space_id: "work" }],
      ["forelder-hendelse lik seg selv", { ...V2, event_id: uuid(5000), causal_parent_event_id: uuid(5000) }],
      ["payload_ref med innhold i payload", { ...V2, payload_ref: JSON.stringify({ kind: "task", id: "t" }), payload: JSON.stringify({ rå: "innhold" }) }],
      ["payload_ref som ikke er et objekt", { ...V2, payload_ref: JSON.stringify(["x"]), payload: "{}" }]
    ];
    for (const [name, extra] of bad) expect(await rejected(extra), name).toBe("23514");
  });

  it("dedupe: samme (tenant, idempotency_key) to ganger gir unikhetsbrudd (23505), uavhengig av v2-feltene", async () => {
    expect(await insertRaw(admin, TENANT_A, { ...V2, idempotency_key: "dup-key" }, "", false)).toBeNull();
    expect((await insertRaw(admin, TENANT_A, { ...V2, idempotency_key: "dup-key" }, "", false))?.code).toBe("23505");
    expect(await insertRaw(admin, TENANT_B, { ...V2, idempotency_key: "dup-key" }, "", false)).toBeNull(); // en annen tenant har sitt eget nøkkelrom
  });
});

describe("(f) event_consumer_cursors", () => {
  it("er ORG_OWNED-formet: RLS + FORCE, ett policy med WITH CHECK, grants kun SELECT/INSERT/UPDATE, ingen UPDATE av andres rader", async () => {
    const r = (
      await db.adminPool.query(
        `SELECT relrowsecurity, relforcerowsecurity, has_table_privilege('jarvis_app', 'event_consumer_cursors', 'SELECT') AS s, has_table_privilege('jarvis_app', 'event_consumer_cursors', 'INSERT') AS i,
                has_table_privilege('jarvis_app', 'event_consumer_cursors', 'UPDATE') AS u, has_table_privilege('jarvis_app', 'event_consumer_cursors', 'DELETE') AS d,
                has_table_privilege('jarvis_app', 'event_consumer_cursors', 'TRUNCATE') AS t, has_table_privilege('jarvis_app', 'event_consumer_cursors', 'REFERENCES') AS rf,
                has_table_privilege('jarvis_app', 'event_consumer_cursors', 'TRIGGER') AS tr FROM pg_class WHERE oid = 'event_consumer_cursors'::regclass`
      )
    ).rows[0] as Record<string, boolean>;
    expect(r).toEqual({ relrowsecurity: true, relforcerowsecurity: true, s: true, i: true, u: true, d: false, t: false, rf: false, tr: false });
    const pol = (await db.adminPool.query("SELECT polname, polcmd, polpermissive, pg_get_expr(polqual, polrelid) AS q, pg_get_expr(polwithcheck, polrelid) AS w FROM pg_policy WHERE polrelid = 'event_consumer_cursors'::regclass")).rows as Array<Record<string, unknown>>;
    expect(pol).toHaveLength(1);
    expect(pol[0]).toMatchObject({ polname: "event_consumer_cursors_tenant", polcmd: "*", polpermissive: true });
    expect(String(pol[0]?.["q"])).toBe("(tenant_id = current_setting('jarvis.tenant_id'::text, true))");
    expect(String(pol[0]?.["w"])).toBe("(tenant_id = current_setting('jarvis.tenant_id'::text, true))");
  });

  it("standardverdier: ny markør står i (0, 0), ikke blokkert; runtime kan sette inn og oppdatere, men ikke slette", async () => {
    const c = await db.connect("app");
    try {
      await tenantTx(c, TENANT_A, async () => {
        await c.query("INSERT INTO event_consumer_cursors (tenant_id, consumer_id) VALUES ($1, 'ci.test-consumer')", [TENANT_A]);
        const r = (await c.query("SELECT last_tx::text AS last_tx, last_seq::text AS last_seq, blocked_event_id, attempts, blocked_at, last_error_class FROM event_consumer_cursors WHERE consumer_id = 'ci.test-consumer'")).rows[0];
        expect(r).toEqual({ last_tx: "0", last_seq: "0", blocked_event_id: null, attempts: 0, blocked_at: null, last_error_class: null });
        await c.query("UPDATE event_consumer_cursors SET last_seq = 5, updated_at = now() WHERE consumer_id = 'ci.test-consumer'");
      });
      await expect(tenantTx(c, TENANT_A, () => c.query("DELETE FROM event_consumer_cursors"))).rejects.toThrow(/permission denied/);
      await expect(c.query("TRUNCATE event_consumer_cursors")).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });

  it("tenant-isolasjon: B ser ikke A sin markør, kan ikke skrive en rad for A, og uten kontekst er alt skjult", async () => {
    const c = await db.connect("app");
    try {
      expect((await tenantTx(c, TENANT_B, () => c.query("SELECT count(*)::int AS n FROM event_consumer_cursors"))).rows[0]).toMatchObject({ n: 0 });
      await expect(tenantTx(c, TENANT_B, () => c.query("INSERT INTO event_consumer_cursors (tenant_id, consumer_id) VALUES ($1, 'ci.smuglet')", [TENANT_A]))).rejects.toThrow(/row-level security/);
      expect((await tenantTx(c, TENANT_B, () => c.query("UPDATE event_consumer_cursors SET last_seq = 99"))).rowCount).toBe(0);
      expect((await tenantTx(c, TENANT_A, () => c.query("SELECT last_seq::text AS s FROM event_consumer_cursors WHERE consumer_id = 'ci.test-consumer'"))).rows[0]).toMatchObject({ s: "5" });
      expect((await c.query("SELECT count(*)::int AS n FROM event_consumer_cursors")).rows[0]).toMatchObject({ n: 0 });
      await expect(tenantTx(c, TENANT_A, () => c.query("UPDATE event_consumer_cursors SET tenant_id = $1", [TENANT_B]))).rejects.toThrow(/row-level security/);
    } finally {
      await c.end();
    }
  });

  it("CHECK-ene: konsument-ID-format, negativ posisjon, og blokkert-tilstanden er alt eller ingenting", async () => {
    const a = await db.connect("admin");
    try {
      const ins = async (cols: string, vals: unknown[]): Promise<string | undefined> => {
        try {
          await a.query(`INSERT INTO event_consumer_cursors (tenant_id, ${cols}) VALUES ($1, ${vals.map((_, i) => `$${i + 2}`).join(", ")})`, [TENANT_A, ...vals]);
          return undefined;
        } catch (e) {
          return (e as { code?: string }).code;
        }
      };
      for (const bad of ["", "Has.Upper", "1abc", "a b", "a..b", "a-", "-a", "x".repeat(65), "a/b"]) expect(await ins("consumer_id", [bad]), JSON.stringify(bad)).toBe("23514");
      for (const good of ["a", "ci.experience-ledger", "dx3_projector", "x".repeat(64)]) expect(await ins("consumer_id", [good]), good).toBeUndefined();
      expect(await ins("consumer_id, last_seq", ["neg-seq", -1])).toBe("23514");
      expect(await ins("consumer_id, attempts", ["neg-att", -1])).toBe("23514");
      // blokkert uten tidspunkt, uten forsøk, forsøk uten hendelse, feilklasse uten hendelse, ugyldig feilklasse
      expect(await ins("consumer_id, blocked_event_id, attempts", ["b1", uuid(1), 1])).toBe("23514");
      expect(await ins("consumer_id, blocked_event_id, blocked_at, attempts", ["b2", uuid(1), new Date().toISOString(), 0])).toBe("23514");
      expect(await ins("consumer_id, attempts", ["b3", 2])).toBe("23514");
      expect(await ins("consumer_id, last_error_class", ["b4", "Error"])).toBe("23514");
      expect(await ins("consumer_id, blocked_event_id, blocked_at, attempts, last_error_class", ["b5", uuid(1), new Date().toISOString(), 1, "has space"])).toBe("23514");
      expect(await ins("consumer_id, blocked_event_id, blocked_at, attempts, last_error_class", ["b6", uuid(1), new Date().toISOString(), 3, "TypeError"])).toBeUndefined();
    } finally {
      await a.end();
    }
  });
});

describe("(g) xid8-primitivene og logisk restore", () => {
  it("xid8-sammenligning og rad-sammenligning (tx_id, seq) finnes og er totalordnet på denne serveren; horisonten er <= neste ledige xid", async () => {
    const r = (
      await db.adminPool.query(
        `SELECT ((xid8 '5', 1::bigint) < (xid8 '6', 0::bigint)) AS lt_tx, ((xid8 '6', 1::bigint) > (xid8 '6', 0::bigint)) AS gt_seq, (xid8 '4294967296' > xid8 '4294967295') AS epoch_order,
                (pg_snapshot_xmin(pg_current_snapshot()) <= pg_snapshot_xmax(pg_current_snapshot())) AS horizon_ok, (xid8 '0' < pg_current_xact_id()) AS zero_below,
                (SELECT provolatile::text FROM pg_proc WHERE proname = 'pg_current_xact_id') AS volatility`
      )
    ).rows[0] as Record<string, unknown>;
    expect(r).toMatchObject({ lt_tx: true, gt_seq: true, epoch_order: true, horizon_ok: true, zero_below: true });
    // `pg_current_xact_id()` er STABLE (ikke volatil): DEFAULT-en gir alle eksisterende rader den ene verdien til migrasjonens transaksjon (runbook §3)
    expect(r["volatility"]).toBe("s");
  });

  const hasPgTools = spawnSync("pg_dump", ["--version"]).status === 0 && spawnSync("pg_restore", ["--version"]).status === 0;
  it.skipIf(!hasPgTools)("DATA-ONLY restore inn i et FERDIG MIGRERT skjema (utløseren finnes under COPY; IKKE slik repoets backup gjenoppretter, se testen under): tx_id normaliseres av utløseren til restore-transaksjonen, seq og rekkefølgen bevares, og seq-telleren fortsetter over de restaurerte", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-dx1-dump-"));
    const file = join(dir, "events.dump");
    const env = { ...process.env, PGPASSWORD: "pw" };
    const host = ["-h", "127.0.0.1", "-p", String(db.port), "-U", "postgres"];
    const dump = spawnSync("pg_dump", [...host, "-d", "jarvis_test", "--data-only", "-Fc", "-t", "events", "-t", "events_seq_seq", "-f", file], { env, encoding: "utf8" });
    expect(dump.status, dump.stderr).toBe(0);
    await db.adminPool.query("CREATE DATABASE jarvis_restore");
    const target = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_restore", user: "postgres", password: "pw" });
    target.on("error", () => undefined);
    try {
      await runMigrations(target);
      await seedDx1Tenants(target, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
      const restore = spawnSync("pg_restore", [...host, "-d", "jarvis_restore", "--data-only", file], { env, encoding: "utf8" });
      expect(restore.status, restore.stderr).toBe(0);
      // NB: `ORDER BY events.seq` (tallet), ikke `ORDER BY seq`: et utdatanavn `seq` (teksten) ville ellers sortert leksikografisk.
      const src = (await db.adminPool.query("SELECT seq::text AS seq, tx_id::text AS tx, event_id::text AS id FROM events ORDER BY events.seq")).rows as Array<{ seq: string; tx: string; id: string }>;
      const dst = (await target.query("SELECT seq::text AS seq, tx_id::text AS tx, event_id::text AS id FROM events ORDER BY events.seq")).rows as Array<{ seq: string; tx: string; id: string }>;
      const srcSeqCounter = BigInt(((await db.adminPool.query("SELECT last_value::text AS v FROM events_seq_seq")).rows[0] as { v: string }).v);
      const dstSeqCounter = BigInt(((await target.query("SELECT last_value::text AS v FROM events_seq_seq")).rows[0] as { v: string }).v);
      expect(dstSeqCounter).toBe(srcSeqCounter); // seq-telleren er flyttet med (pg_dump tar med setval for identitetssekvensen)
      expect(dst.length).toBe(src.length);
      expect(dst.map((r) => [r.seq, r.id])).toEqual(src.map((r) => [r.seq, r.id])); // seq og rekkefølge bevart
      expect(new Set(dst.map((r) => r.tx)).size).toBe(1); // én COPY = én transaksjon: alle restaurerte rader har restore-transaksjonens tx_id
      const restoreTx = BigInt((dst[0] as { tx: string }).tx);
      const srcMaxTx = src.reduce((m, r) => (BigInt(r.tx) > m ? BigInt(r.tx) : m), 0n);
      expect(restoreTx > srcMaxTx).toBe(true); // restore-transaksjonen er nyere enn alle opprinnelige: tx_id er overstyrt av utløseren (ikke bevart fra dumpen)
      // Telleren fortsetter over de restaurerte: en ny rad får et høyere seq og en høyere tx_id enn alle restaurerte (ordningen mellom gammelt og nytt er bevart)
      const c = await target.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_A]);
        expect(await insertRaw(c, TENANT_A, {}, "-after-restore")).toBeNull();
        await c.query("COMMIT");
      } finally {
        c.release();
      }
      const last = (await target.query("SELECT seq::text AS seq, tx_id::text AS tx FROM events WHERE idempotency_key LIKE '%-after-restore'")).rows[0] as { seq: string; tx: string };
      expect(BigInt(last.seq)).toBeGreaterThan(srcSeqCounter); // over alle seq som GENERATOREN har gitt (en tvunget høy verdi fra OVERRIDING-testen er ikke generert)
      expect(BigInt(last.tx)).toBeGreaterThan(restoreTx);
    } finally {
      await target.end();
    }
  }, 120_000);

  it.skipIf(!hasPgTools)(
    "FIKS-RUNDE 1 (MEDIUM-1): EKTE full restore, slik ops/backup gjør det (pg_dump -Fc av hele databasen -> TOM database i en ANNEN klynge -> pg_restore --exit-on-error): tx_id og markører bevares ORDRETT (utløseren opprettes ETTER dataene), levering feiler LUKKET til radene er normalisert, og markøren må settes om (oppskrift 1) før den leverer igjen",
    async () => {
      const dst = await startDx1Db("dx1mdst");
      const tenant = "dx1-m-restore-t";
      const person = "dx1-m-restore-p";
      try {
        // Kilden: løft xid-telleren (en eldre produksjonsklynge har høyere xid enn en ny), så kildens tx_id er «fra fremtiden» for den nye klyngen.
        const burner = await db.connect("admin");
        try {
          await burner.query("SET synchronous_commit = off");
          await burner.query("DO $$ BEGIN FOR i IN 1..12000 LOOP PERFORM pg_current_xact_id(); COMMIT; END LOOP; END $$");
        } finally {
          await burner.end();
        }
        await seedDx1Tenants(db.adminPool, [{ tenant_id: tenant, person_id: person }]);
        const ids: string[] = [];
        for (let i = 0; i < 4; i += 1) ids.push(((await appendEventV2(db.appPool, restoreEvent(tenant, person, i))) as { event_id: string }).event_id);
        const delivered: string[] = [];
        expect(await consumeEvents(db.appPool, tenant, "c1", (e) => void delivered.push(e.envelope.event_id), { limit: 3 })).toMatchObject({ outcome: "limit", delivered: 3 });
        expect(delivered).toEqual(ids.slice(0, 3));
        const src = (await db.adminPool.query("SELECT seq::text AS seq, tx_id::text AS tx, event_id::text AS id FROM events WHERE tenant_id = $1 ORDER BY events.seq", [tenant])).rows as Array<{ seq: string; tx: string; id: string }>;
        const srcCursor = (await db.adminPool.query("SELECT last_tx::text AS tx, last_seq::text AS seq FROM event_consumer_cursors WHERE tenant_id = $1 AND consumer_id = 'c1'", [tenant])).rows[0] as { tx: string; seq: string };
        expect(src.map((r) => r.id)).toEqual(ids);

        // Repoets backup: pg_dump -Fc (hele databasen) og pg_restore --exit-on-error inn i en TOM database (ops/backup/lib/backup.mjs og restore-verify.mjs)
        const dir = await mkdtemp(join(tmpdir(), "jarvis-dx1-full-"));
        const file = join(dir, "full.dump");
        const env = { ...process.env, PGPASSWORD: "pw" };
        const dump = spawnSync("pg_dump", ["-h", "127.0.0.1", "-p", String(db.port), "-U", "postgres", "-d", "jarvis_test", "-Fc", "-f", file], { env, encoding: "utf8" });
        expect(dump.status, dump.stderr).toBe(0);
        await dst.adminPool.query("CREATE DATABASE jarvis_full");
        const restore = spawnSync("pg_restore", ["-h", "127.0.0.1", "-p", String(dst.port), "-U", "postgres", "-d", "jarvis_full", "--exit-on-error", file], { env, encoding: "utf8" });
        expect(restore.status, restore.stderr).toBe(0);
        const admin = new pg.Pool({ host: "127.0.0.1", port: dst.port, database: "jarvis_full", user: "postgres", password: "pw" });
        admin.on("error", () => undefined);
        const app = createPool({ host: "127.0.0.1", port: dst.port, database: "jarvis_full", user: "jarvis_dx1", password: "pw2" });
        app.on("error", () => undefined);
        try {
          // utløserne finnes i målet (de ble opprettet ETTER dataene), men utløste ikke under COPY: tx_id er bevart ordrett
          const triggers = (await admin.query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'events'::regclass AND NOT tgisinternal ORDER BY 1")).rows.map((r) => (r as { tgname: string }).tgname);
          expect(triggers).toEqual(expect.arrayContaining(["events_append_only", "events_stamp_tx_trg"]));
          const dstRows = (await admin.query("SELECT seq::text AS seq, tx_id::text AS tx, event_id::text AS id FROM events WHERE tenant_id = $1 ORDER BY events.seq", [tenant])).rows as Array<{ seq: string; tx: string; id: string }>;
          expect(dstRows).toEqual(src); // seq, tx_id og rekkefølge: IDENTISK med kilden
          expect((await admin.query("SELECT last_tx::text AS tx, last_seq::text AS seq FROM event_consumer_cursors WHERE tenant_id = $1 AND consumer_id = 'c1'", [tenant])).rows[0]).toEqual(srcCursor); // markøren likeså
          const dstXmax = BigInt(((await admin.query("SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS x")).rows[0] as { x: string }).x);
          expect(BigInt(src[0]?.tx as string) >= dstXmax, "forutsetningen: kildens tx_id er >= målklyngens xmax (ellers beviser ikke testen noe)").toBe(true);

          // levering feiler LUKKET, både for den gamle markøren og for en ny konsument; ingenting leveres og ingenting endres
          const handler = (e: DeliveredEvent): void => void delivered.push(e.envelope.event_id);
          const before = delivered.length;
          for (const consumer of ["c1", "fresh"]) {
            const err = await consumeEvents(app, tenant, consumer, handler).catch((e: unknown) => e);
            expect(err, consumer).toBeInstanceOf(EventOutboxError);
            expect(err, consumer).toMatchObject({ reason: "xid_horizon_regression", code: "DB_DATA.CORRUPT_DATA" });
          }
          expect(delivered.length).toBe(before);

          // oppskrift 3 (OBLIGATORISK FØRST, mens produsentene er stoppet): normaliser radene som superbruker; en NY konsument leverer så alt, i kildens rekkefølge
          const fix = await admin.connect();
          try {
            await fix.query("BEGIN");
            await fix.query("ALTER TABLE events DISABLE TRIGGER events_append_only");
            await fix.query("UPDATE events SET tx_id = pg_current_xact_id() WHERE tx_id >= pg_snapshot_xmax(pg_current_snapshot())");
            await fix.query("ALTER TABLE events ENABLE TRIGGER events_append_only");
            await fix.query("COMMIT");
          } finally {
            fix.release();
          }
          const freshSeen: string[] = [];
          expect(await consumeEvents(app, tenant, "fresh", (e) => void freshSeen.push(e.envelope.event_id))).toMatchObject({ outcome: "drained", delivered: 4 });
          expect(freshSeen).toEqual(ids);
          // den GAMLE markøren står fortsatt i fremtiden (markører normaliseres ikke av radnormaliseringen): fortsatt lukket
          expect(await consumeEvents(app, tenant, "c1", handler).catch((e: unknown) => e)).toMatchObject({ reason: "xid_horizon_regression" });
          // oppskrift 1: nullstill markøren og la konsumenten gjenta (handlere er idempotente): alt leveres igjen, i samme rekkefølge
          await admin.query("UPDATE event_consumer_cursors SET last_tx = '0'::xid8, last_seq = 0 WHERE tenant_id = $1 AND consumer_id = 'c1'", [tenant]);
          const replay: string[] = [];
          expect(await consumeEvents(app, tenant, "c1", (e) => void replay.push(e.envelope.event_id))).toMatchObject({ outcome: "drained", delivered: 4 });
          expect(replay).toEqual(ids);
          // og identitetssekvensen ble restaurert (pg_dump tar med setval): en ny hendelse får et seq over alle restaurerte
          const added = (await appendEventV2(app, restoreEvent(tenant, person, 9))) as { event_id: string; seq: string };
          expect(BigInt(added.seq)).toBeGreaterThan(BigInt(src[src.length - 1]?.seq as string));
        } finally {
          await app.end();
          await admin.end();
        }
      } finally {
        await dst.stop();
      }
    },
    280_000
  );
});

describe("(h) lock_timeout: migrasjonen blokkerer ikke alle skrivere", () => {
  it("FIKS-RUNDE 1 (I5): venter ALTER TABLE events på en åpen transaksjon, feiler migrasjonen etter lock_timeout (10 s) i stedet for å stå i kø foran alle skrivere; ingenting er endret og ingenting registrert, og samme migrasjon lykkes når låsen er borte", async () => {
    const lockDb = await startDx1Db("dx1mlock", { stopBefore: 250 });
    const holder = await lockDb.connect("admin");
    // sikkerhetsnett: uten en låsetimeout i migrasjonen ville ALTER stått for evig; slipp låsen etter 45 s så testen feiler i stedet for å henge
    const safety = setTimeout(() => void holder.query("ROLLBACK").catch(() => undefined), 45_000);
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE events IN ACCESS SHARE MODE"); // konflikter med ALTERs ACCESS EXCLUSIVE
      const started = Date.now();
      const outcome = await lockDb.migrateRemaining().then(() => null, (e: unknown) => e as Error);
      const waited = Date.now() - started;
      expect(outcome, "migrasjonen skulle feilet på låsetimeouten").toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/250_event_envelope_outbox/);
      expect((outcome as Error).message).toMatch(/lock timeout/i);
      expect(waited).toBeGreaterThanOrEqual(9000);
      expect(waited).toBeLessThan(40_000);
      // transaksjonell DDL: ingenting er endret, og migrasjonen er ikke registrert som anvendt
      expect((await lockDb.adminPool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'events' AND column_name IN ('seq', 'tx_id', 'trace_id')")).rows[0]).toEqual({ n: 0 });
      expect((await lockDb.adminPool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name LIKE '250\\_%'")).rows[0]).toEqual({ n: 0 });
      await holder.query("ROLLBACK");
      expect((await lockDb.migrateRemaining()).some((f) => f.startsWith("250_"))).toBe(true);
      expect((await lockDb.adminPool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'events' AND column_name IN ('seq', 'tx_id', 'trace_id')")).rows[0]).toEqual({ n: 3 });
      // innstillingen lekker ikke ut av migratorens transaksjon (SET LOCAL, ikke SET): tilkoblingen migratoren brukte (den som nå står ledig i poolen) har standard timeout etter at migrasjonen COMMITTET
      expect((await lockDb.adminPool.query("SHOW lock_timeout")).rows[0]).toEqual({ lock_timeout: "0" });
    } finally {
      clearTimeout(safety);
      await holder.end();
      await lockDb.stop();
    }
  }, 240_000);
});

/** En gyldig TaskCompleted-hendelse for restore-testen (nye ID-er hver gang). */
function restoreEvent(tenant: string, person: string, n: number): Record<string, unknown> {
  const hex = (len: number): string => Array.from({ length: len }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("").replace(/^0+$/, "1".repeat(len));
  return {
    envelope_version: 2,
    event_id: randomUUID(),
    event_type: "TaskCompleted",
    payload_schema_version: "1.0.0",
    trace_id: hex(32),
    span_id: hex(16),
    tenant_id: tenant,
    actor_ref: `user:${person}`,
    source_system: "core.event-transport",
    occurred_at: "2026-12-01T10:00:00.000Z",
    observed_at: "2026-12-01T10:00:05.000Z",
    payload: { task_family: "tool_execution_read", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: `exec-${n}` }, risk_class: "A", completed_at: "2026-12-01T10:00:00.000Z" },
    dedupe_key: `dx1-m-restore-${n}-${randomUUID().slice(0, 8)}`,
    trust_level: "internal"
  };
}
