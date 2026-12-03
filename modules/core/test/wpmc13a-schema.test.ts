import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MINIMUM_RESPONSE_INTENTS, SECURITY_ACTOR_KINDS, SECURITY_ALERT_REASON_CODES, SECURITY_ALERT_TRIAGE_ACTOR_KINDS, SECURITY_EVENT_ACTIONS, SECURITY_EVENT_REASONS, SECURITY_EVENT_SOURCES, SECURITY_RISK_LEVELS, SECURITY_RULE_IDS, securityRefRunLengthOk
} from "@jarvis/contracts";
import { withTenantTransaction } from "@jarvis/core";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "./support/dx1-db.ts";

/**
 * WP-MC13a K4 (mot ekte Postgres 16): skjemaet for Security Event Plane (migrasjon 164). Det som bevises her er INVARIANTENE som holder selv mot en kompromittert runtime-rolle med rå SQL: append-only (også for admin),
 * tenant-isolasjon (to tenants, runtime-rollen er et NOSUPERUSER/NOBYPASSRLS-medlem av jarvis_app), tilstandsmaskinen open -> acknowledged -> resolved med aktør og årsakskode, kun-opp-regelen for alvor/antall/intensjoner,
 * dedupe (partiell unik indeks), minimale grants og at CHECK-vokabularene er identiske med kontrakten. Kjøres som en vanlig bruker (embedded Postgres nekter root).
 */
let db: Dx1Db;
const T_A = "t-sec-a";
const T_B = "t-sec-b";

beforeAll(async () => {
  db = await startDx1Db("mc13a-schema");
  await seedDx1Tenants(db.adminPool, [{ tenant_id: T_A, person_id: "p-sec-a" }, { tenant_id: T_B, person_id: "p-sec-b" }]);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

let n = 0;
const uuid = (): string => {
  n += 1;
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
};

interface EventRow { event_id?: string; scope?: string; action?: string; risk?: string; reason?: string; source?: string; actor_kind?: string; actor_ref?: string; device_ref?: string | null; correlation_id?: string; occurred_at?: string; detail?: unknown; recorded_at?: string }
async function insertEvent(c: pg.PoolClient | pg.Pool, tenant: string, over: EventRow = {}): Promise<string> {
  const id = over.event_id ?? uuid();
  await c.query(
    `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, device_ref, correlation_id, occurred_at, detail${over.recorded_at === undefined ? "" : ", recorded_at"})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13${over.recorded_at === undefined ? "" : ", $14"})`,
    [tenant, id, over.scope ?? "org", over.action ?? "class_d.deny", over.risk ?? "low", over.reason ?? "other", over.source ?? "policy_gateway", over.actor_kind ?? "person", over.actor_ref ?? "p-1", over.device_ref ?? null,
      over.correlation_id ?? "corr-1", over.occurred_at ?? new Date().toISOString(), over.detail === undefined ? null : JSON.stringify(over.detail), ...(over.recorded_at === undefined ? [] : [over.recorded_at])]
  );
  return id;
}

interface AlertRow { alert_id?: string; scope?: string; rule_id?: string; dedupe_key?: string; severity?: string; first_event_id?: string; event_count?: number; window_start?: string; window_end?: string; minimum_response?: string[] }
async function insertAlert(c: pg.PoolClient | pg.Pool, tenant: string, over: AlertRow = {}): Promise<string> {
  const id = over.alert_id ?? uuid();
  await c.query(
    `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [tenant, id, over.scope ?? "org", over.rule_id ?? "class_d_repeated_deny", over.dedupe_key ?? `k-${id}`, over.severity ?? "high", over.first_event_id ?? uuid(), over.event_count ?? 3,
      over.window_start ?? "2026-12-03T06:00:00.000Z", over.window_end ?? "2026-12-03T06:05:00.000Z", over.minimum_response ?? ["rate_limit", "notify_owner"]]
  );
  return id;
}
const app = <T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(db.appPool, tenant, fn);
const sql = async (text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => (await db.adminPool.query(text, params)).rows as Record<string, unknown>[];

describe("A: katalogen - klassifisering, RLS, minimale grants, funksjoner med låst search_path", () => {
  it("begge tabellene finnes, har FORCE RLS og nøyaktig én tenant-policy med WITH CHECK", async () => {
    for (const table of ["security_events", "security_alerts"]) {
      const [t] = await sql("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass", [table]);
      expect(t, table).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
      const policies = await sql("SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS using_expr, pg_get_expr(polwithcheck, polrelid) AS check_expr, polpermissive FROM pg_policy WHERE polrelid = $1::regclass", [table]);
      expect(policies, table).toHaveLength(1);
      expect(policies[0]).toMatchObject({ polcmd: "*", polpermissive: true });
      expect(String(policies[0]!["using_expr"])).toContain("tenant_id = current_setting('jarvis.tenant_id'::text, true)");
      expect(String(policies[0]!["check_expr"])).toContain("tenant_id = current_setting('jarvis.tenant_id'::text, true)");
    }
  });

  it("runtime-rollen har KUN det tabellene trenger: events = SELECT+INSERT, alerts = SELECT+INSERT+UPDATE; aldri DELETE/TRUNCATE/REFERENCES/TRIGGER; ingen kolonne-grants; PUBLIC har ingenting", async () => {
    const privs = async (table: string): Promise<string[]> => {
      const out: string[] = [];
      for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        const [row] = await sql("SELECT has_table_privilege('jarvis_app', $1, $2) AS ok", [table, p]);
        if (row!["ok"] === true) out.push(p);
      }
      return out;
    };
    expect(await privs("security_events")).toEqual(["SELECT", "INSERT"]);
    expect(await privs("security_alerts")).toEqual(["SELECT", "INSERT", "UPDATE"]);
    for (const table of ["security_events", "security_alerts"]) {
      expect(await sql("SELECT 1 FROM information_schema.column_privileges WHERE table_name = $1 AND grantee = 'PUBLIC' LIMIT 1", [table])).toHaveLength(0);
      expect(await sql("SELECT 1 FROM information_schema.table_privileges WHERE table_name = $1 AND grantee = 'PUBLIC' LIMIT 1", [table])).toHaveLength(0);
      expect(await sql("SELECT 1 FROM information_schema.table_privileges WHERE table_name = $1 AND grantee = 'jarvis_definer' LIMIT 1", [table])).toHaveLength(0);
    }
    const [owner] = await sql("SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'security_events'::regclass");
    expect(owner!["owner"]).not.toBe("jarvis_app");
  });

  it("alle nye funksjoner har kanonisk låst search_path (pg_catalog først, pg_temp sist), er INVOKER og kan ikke kalles direkte av runtime som en vei forbi vaktene", async () => {
    const fns = await sql(
      `SELECT p.proname, p.prosecdef, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname IN ('security_events_forbid_mutation', 'security_events_stamp', 'security_alerts_guard', 'security_alerts_forbid_delete') ORDER BY 1`
    );
    expect(fns.map((f) => f["proname"])).toEqual(["security_alerts_forbid_delete", "security_alerts_guard", "security_events_forbid_mutation", "security_events_stamp"]);
    for (const f of fns) {
      expect(f["prosecdef"], String(f["proname"])).toBe(false);
      expect(f["proconfig"], String(f["proname"])).toEqual(["search_path=pg_catalog, public, pg_temp"]);
    }
  });

  it("trigger-oppsettet: events har to rad-/setningstriggere + stempel; alerts har vakt + sletteforbud", async () => {
    const trg = await sql("SELECT tgname, tgtype FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('security_events'::regclass, 'security_alerts'::regclass) ORDER BY 1");
    expect(trg.map((t) => t["tgname"])).toEqual([
      "security_alerts_guard_trg", "security_alerts_no_delete", "security_alerts_no_truncate", "security_events_no_truncate", "security_events_no_update_delete", "security_events_stamp_trg"
    ]);
  });

  it("ALLE seks triggere er ENABLE ALWAYS (`tgenabled = 'A'`): de gjelder også under session_replication_role = replica (A-I1)", async () => {
    const trg = await sql("SELECT tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('security_events'::regclass, 'security_alerts'::regclass) ORDER BY 1");
    expect(trg).toHaveLength(6);
    for (const t of trg) expect(t["tgenabled"], String(t["tgname"])).toBe("A");
  });

  it("session_replication_role = replica omgår ikke triggerne for administrator: UPDATE, DELETE og TRUNCATE avvises fortsatt, og en tilstandsovergang som er ulovlig avvises", async () => {
    const eventId = await insertEvent(db.adminPool, T_A);
    const alertId = await insertAlert(db.adminPool, T_A);
    const admin = await db.connect("admin");
    try {
      await admin.query("SET session_replication_role = replica");
      await expect(admin.query("UPDATE security_events SET risk = 'low' WHERE event_id = $1", [eventId])).rejects.toThrow(/append_only_table: security_events tillater ikke UPDATE/);
      await expect(admin.query("DELETE FROM security_events WHERE event_id = $1", [eventId])).rejects.toThrow(/append_only_table/);
      await expect(admin.query("TRUNCATE security_events")).rejects.toThrow(/append_only_table/);
      await expect(admin.query("DELETE FROM security_alerts WHERE alert_id = $1", [alertId])).rejects.toThrow(/append_only_table/);
      await expect(admin.query("UPDATE security_alerts SET state = 'resolved' WHERE alert_id = $1", [alertId])).rejects.toThrow(/security_alerts_invalid_transition|violates check constraint/);
    } finally {
      await admin.end();
    }
  });

  it("mutantkontroll: en trigger som ikke er ALWAYS gir seg for replica-rollen (det er derfor ALWAYS er satt)", async () => {
    await sql("ALTER TABLE security_events ENABLE TRIGGER security_events_no_update_delete"); // origin: virker IKKE under replica (tgenabled = 'O')
    const [mid] = await sql("SELECT tgenabled FROM pg_trigger WHERE tgname = 'security_events_no_update_delete'");
    expect(mid!["tgenabled"]).toBe("O");
    const id = await insertEvent(db.adminPool, T_A);
    const admin = await db.connect("admin");
    try {
      await admin.query("SET session_replication_role = replica");
      const res = await admin.query("UPDATE security_events SET risk = 'medium' WHERE event_id = $1", [id]);
      expect(res.rowCount).toBe(1); // omgått: dette er hullet ENABLE ALWAYS lukker
    } finally {
      await admin.end();
      await sql("ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_no_update_delete");
    }
    const [row] = await sql("SELECT tgenabled FROM pg_trigger WHERE tgname = 'security_events_no_update_delete'");
    expect(row!["tgenabled"]).toBe("A");
  });

  it("indeksene: tenant først i alle, partiell unik dedupe-indeks for ikke-løste varsler", async () => {
    const idx = await sql("SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('security_events', 'security_alerts') ORDER BY 1");
    for (const i of idx) expect(String(i["indexdef"]), String(i["indexname"])).toMatch(/\(tenant_id[,)]/);
    const dedupe = idx.find((i) => i["indexname"] === "security_alerts_dedupe_uq");
    expect(String(dedupe!["indexdef"])).toContain("UNIQUE");
    expect(String(dedupe!["indexdef"])).toContain("(tenant_id, dedupe_key)");
    expect(String(dedupe!["indexdef"])).toMatch(/WHERE \(+state <> 'resolved'::text\)/);
  });
});

/** Hent verdiene i en CHECK-IN-liste fra katalogen (`'x'::text`), slik at kode og skjema ikke kan drive fra hverandre. */
async function checkValues(table: string, constraint: string): Promise<string[]> {
  const [row] = await sql("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2", [table, constraint]);
  expect(row, `${table}.${constraint}`).toBeDefined();
  return [...String(row!["def"]).matchAll(/'([^']+)'::text/g)].map((m) => m[1] as string);
}

describe("B: CHECK-vokabularene er identiske med kontrakten (kode og skjema kan ikke drive fra hverandre)", () => {
  const cases: Array<[string, string, readonly string[]]> = [
    ["security_events", "security_events_action_ck", SECURITY_EVENT_ACTIONS],
    ["security_events", "security_events_risk_ck", SECURITY_RISK_LEVELS],
    ["security_events", "security_events_reason_ck", SECURITY_EVENT_REASONS],
    ["security_events", "security_events_source_ck", SECURITY_EVENT_SOURCES],
    ["security_events", "security_events_actor_kind_ck", SECURITY_ACTOR_KINDS],
    ["security_alerts", "security_alerts_rule_id_ck", SECURITY_RULE_IDS],
    ["security_alerts", "security_alerts_severity_ck", SECURITY_RISK_LEVELS],
    ["security_alerts", "security_alerts_ack_reason_ck", SECURITY_ALERT_REASON_CODES],
    ["security_alerts", "security_alerts_res_reason_ck", SECURITY_ALERT_REASON_CODES],
    // en tjeneste eller et system kan aldri anerkjenne eller løse: databasen tillater kun en PERSON (kontrakten har alle tre aktørtyper for hendelser, men kun personer for stempler)
    ["security_alerts", "security_alerts_ack_kind_ck", SECURITY_ALERT_TRIAGE_ACTOR_KINDS],
    ["security_alerts", "security_alerts_res_kind_ck", SECURITY_ALERT_TRIAGE_ACTOR_KINDS]
  ];
  for (const [table, constraint, expected] of cases) {
    it(`${constraint} = kontraktlisten (samme verdier, samme rekkefølge)`, async () => {
      expect(await checkValues(table, constraint)).toEqual([...expected]);
    });
  }

  it("minimum_response-CHECK har nøyaktig de ni intensjonene, og detail-CHECK nøyaktig de ti nøklene", async () => {
    expect((await checkValues("security_alerts", "security_alerts_minimum_response_ck")).sort()).toEqual([...MINIMUM_RESPONSE_INTENTS].sort());
    // `'object'::text` er jsonb_typeof-sjekken i samme uttrykk, `target_ref` står også i kjørelengde-regelen (`detail ->> 'target_ref'`) og regexene er ikke nøkler; resten er nøkkellisten.
    const keys = [...new Set((await checkValues("security_events", "security_events_detail_ck")).filter((v) => /^[a-z_]+$/.test(v) && v !== "object"))].sort();
    expect(keys).toEqual(["amount_minor", "attempts", "channel", "currency", "device_kind", "limit_class", "suppressed_count", "target_kind", "target_ref", "window_seconds"]);
  });

  it("databasen avviser hver verdi utenfor kodelisten (action, risk, reason, source, aktørtype) og hver id/ref/korrelasjon med utrygge tegn", async () => {
    for (const [field, bad] of [["action", "class_d.allow"], ["risk", "extreme"], ["reason", "because"], ["source", "somewhere"], ["actor_kind", "robot"], ["scope", "global"]] as const) {
      await expect(insertEvent(db.adminPool, T_A, { [field]: bad } as EventRow), `${field}=${bad}`).rejects.toThrow(/violates check constraint/);
    }
    for (const [field, bad] of [["actor_ref", "has space"], ["actor_ref", "a@b"], ["actor_ref", ""], ["actor_ref", "x".repeat(101)], ["device_ref", "a/b"], ["correlation_id", "x".repeat(129)], ["correlation_id", "a b"], ["event_id", "not-a-uuid"], ["event_id", "11111111-1111-4111-8111-11111111111G"]] as const) {
      await expect(insertEvent(db.adminPool, T_A, { [field]: bad } as EventRow), `${field}=${bad}`).rejects.toThrow(/violates check constraint/);
    }
  });

  it("databasen godtar hver kodeliste-verdi (ingen verdi i kontrakten er stengt ute av skjemaet)", async () => {
    for (const action of SECURITY_EVENT_ACTIONS) await insertEvent(db.adminPool, T_A, { action });
    for (const reason of SECURITY_EVENT_REASONS) await insertEvent(db.adminPool, T_A, { reason });
    for (const source of SECURITY_EVENT_SOURCES) await insertEvent(db.adminPool, T_A, { source });
    for (const risk of SECURITY_RISK_LEVELS) await insertEvent(db.adminPool, T_A, { risk });
    for (const actor_kind of SECURITY_ACTOR_KINDS) await insertEvent(db.adminPool, T_A, { actor_kind });
    for (const rule_id of SECURITY_RULE_IDS) await insertAlert(db.adminPool, T_A, { rule_id });
  });

  it("detail: kun lukkede nøkler og maks 600 byte; ikke-objekt avvises", async () => {
    await insertEvent(db.adminPool, T_A, { detail: { attempts: 3, channel: "web", currency: "NOK" } });
    await insertEvent(db.adminPool, T_A, { detail: {} });
    for (const bad of [{ message: "x" }, { attempts: 3, password: "x" }, [1], "text", 5, { target_ref: "x".repeat(700) }]) {
      await expect(insertEvent(db.adminPool, T_A, { detail: bad }), JSON.stringify(bad).slice(0, 40)).rejects.toThrow(/violates check constraint/);
    }
  });
});

describe("C: security_events er append-only og tidsstemplet av databasen", () => {
  it("UPDATE og DELETE avvises av triggeren OGSÅ for administrator (superbruker/eier), og TRUNCATE også", async () => {
    const id = await insertEvent(db.adminPool, T_A);
    await expect(db.adminPool.query("UPDATE security_events SET risk = 'low' WHERE event_id = $1", [id])).rejects.toThrow(/append_only_table: security_events tillater ikke UPDATE/);
    await expect(db.adminPool.query("DELETE FROM security_events WHERE event_id = $1", [id])).rejects.toThrow(/append_only_table: security_events tillater ikke DELETE/);
    await expect(db.adminPool.query("TRUNCATE security_events")).rejects.toThrow(/append_only_table: security_events tillater ikke TRUNCATE/);
    const [still] = await sql("SELECT count(*)::int AS c FROM security_events WHERE event_id = $1", [id]);
    expect(still!["c"]).toBe(1);
  });

  it("runtime-rollen har ikke engang rettighetene (permission denied) - og en UPDATE med tom WHERE rører ingenting", async () => {
    const id = await insertEvent(db.adminPool, T_A);
    await app(T_A, async (c) => {
      await expect(c.query("UPDATE security_events SET risk = 'low'")).rejects.toThrow(/permission denied/);
    });
    await app(T_A, async (c) => {
      await expect(c.query("DELETE FROM security_events")).rejects.toThrow(/permission denied/);
    });
    await app(T_A, async (c) => {
      await expect(c.query("TRUNCATE security_events")).rejects.toThrow(/permission denied/);
    });
    const [row] = await sql("SELECT risk FROM security_events WHERE event_id = $1", [id]);
    expect(row!["risk"]).toBe("low");
  });

  it("recorded_at stemples av databasen: en bakdatert eller fremdatert recorded_at fra skriveren overstyres", async () => {
    const id = await insertEvent(db.adminPool, T_A, { recorded_at: "2020-01-01T00:00:00.000Z" });
    const [row] = await sql("SELECT recorded_at > now() - interval '1 minute' AS fresh FROM security_events WHERE event_id = $1", [id]);
    expect(row!["fresh"]).toBe(true);
    const id2 = await insertEvent(db.adminPool, T_A, { recorded_at: "2099-01-01T00:00:00.000Z" });
    const [row2] = await sql("SELECT recorded_at < now() + interval '1 minute' AS sane FROM security_events WHERE event_id = $1", [id2]);
    expect(row2!["sane"]).toBe(true);
  });

  it("en hendelse mer enn 10 minutter frem i tid avvises; 9 minutter godtas; en gammel hendelse godtas", async () => {
    await expect(insertEvent(db.adminPool, T_A, { occurred_at: new Date(Date.now() + 11 * 60_000).toISOString() })).rejects.toThrow(/security_events_future_event/);
    await insertEvent(db.adminPool, T_A, { occurred_at: new Date(Date.now() + 9 * 60_000).toISOString() });
    await insertEvent(db.adminPool, T_A, { occurred_at: "2020-01-01T00:00:00.000Z" });
  });

  it("(tenant, event_id) er unik: samme id to ganger avvises, men samme id i en annen tenant er lov (ingen eksistensorakel på tvers av tenants via nøkkelen)", async () => {
    const id = uuid();
    await insertEvent(db.adminPool, T_A, { event_id: id });
    await expect(insertEvent(db.adminPool, T_A, { event_id: id })).rejects.toThrow(/duplicate key/);
    await insertEvent(db.adminPool, T_B, { event_id: id });
  });

  it("ON CONFLICT DO NOTHING gir idempotent innsetting (recorderens mønster)", async () => {
    const id = uuid();
    await insertEvent(db.adminPool, T_A, { event_id: id });
    const res = await db.adminPool.query(
      `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at)
       VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'other', 'policy_gateway', 'person', 'p-1', 'c', now()) ON CONFLICT (tenant_id, event_id) DO NOTHING`, [T_A, id]);
    expect(res.rowCount).toBe(0);
  });
});

describe("D: tenant-isolasjon (to tenants, ekte Postgres, runtime-rollen)", () => {
  it("en tenant ser kun sine egne hendelser og varsler; ufiltrert lesing gir aldri den andres rader", async () => {
    const ea = await insertEvent(db.adminPool, T_A, { correlation_id: "iso-a" });
    const eb = await insertEvent(db.adminPool, T_B, { correlation_id: "iso-b" });
    const aa = await insertAlert(db.adminPool, T_A, { dedupe_key: "iso-a-key" });
    const ab = await insertAlert(db.adminPool, T_B, { dedupe_key: "iso-b-key" });
    const seenA = await app(T_A, async (c) => ({
      events: (await c.query("SELECT event_id FROM security_events WHERE correlation_id LIKE 'iso-%'")).rows.map((r) => (r as { event_id: string }).event_id),
      alerts: (await c.query("SELECT alert_id FROM security_alerts WHERE dedupe_key LIKE 'iso-%'")).rows.map((r) => (r as { alert_id: string }).alert_id)
    }));
    expect(seenA).toEqual({ events: [ea], alerts: [aa] });
    const seenB = await app(T_B, async (c) => ({
      events: (await c.query("SELECT event_id FROM security_events WHERE correlation_id LIKE 'iso-%'")).rows.map((r) => (r as { event_id: string }).event_id),
      alerts: (await c.query("SELECT alert_id FROM security_alerts WHERE dedupe_key LIKE 'iso-%'")).rows.map((r) => (r as { alert_id: string }).alert_id)
    }));
    expect(seenB).toEqual({ events: [eb], alerts: [ab] });
  });

  it("skriving for en annen tenant avvises av WITH CHECK (events og alerts), også med riktige kolonner", async () => {
    await app(T_A, async (c) => {
      await expect(insertEvent(c, T_B)).rejects.toThrow(/row-level security/);
    });
    await app(T_A, async (c) => {
      await expect(insertAlert(c, T_B)).rejects.toThrow(/row-level security/);
    });
    await app(T_B, async (c) => {
      await expect(insertEvent(c, T_A)).rejects.toThrow(/row-level security/);
    });
  });

  it("uten tenant-kontekst (aldri satt, og tom streng) er tabellene tomme og skriving avvises", async () => {
    await insertEvent(db.adminPool, T_A);
    const fresh = await db.connect("app");
    try {
      expect((await fresh.query("SELECT count(*)::int AS c FROM security_events")).rows[0]).toEqual({ c: 0 });
      expect((await fresh.query("SELECT count(*)::int AS c FROM security_alerts")).rows[0]).toEqual({ c: 0 });
      await expect(insertEvent(fresh as unknown as pg.PoolClient, T_A)).rejects.toThrow(/row-level security/);
      await fresh.query("SELECT set_config('jarvis.tenant_id', '', false)");
      expect((await fresh.query("SELECT count(*)::int AS c FROM security_events")).rows[0]).toEqual({ c: 0 });
    } finally {
      await fresh.end();
    }
  });

  it("en alert kan ikke flyttes til en annen tenant (UPDATE SET tenant_id) og en tenant kan ikke endre den andres varsel", async () => {
    const id = await insertAlert(db.adminPool, T_A, { dedupe_key: "move-1" });
    await app(T_A, async (c) => {
      await expect(c.query("UPDATE security_alerts SET tenant_id = $1 WHERE alert_id = $2", [T_B, id])).rejects.toThrow(/row-level security|security_alerts_identity_immutable/);
    });
    await app(T_B, async (c) => {
      const res = await c.query("UPDATE security_alerts SET severity = 'critical' WHERE alert_id = $1", [id]);
      expect(res.rowCount).toBe(0);
    });
  });
});

const stamp = (kind = "person", ref = "p-ack", reason = "under_investigation"): string[] => [kind, ref, reason];
async function acknowledge(c: pg.PoolClient | pg.Pool, tenant: string, id: string, who = stamp()): Promise<pg.QueryResult> {
  return c.query(
    `UPDATE security_alerts SET state = 'acknowledged', acknowledged_at = now(), acknowledged_by_kind = $3, acknowledged_by_ref = $4, acknowledged_reason = $5 WHERE tenant_id = $1 AND alert_id = $2`, [tenant, id, ...who]
  );
}
async function resolve(c: pg.PoolClient | pg.Pool, tenant: string, id: string, who = stamp("person", "p-res", "mitigated")): Promise<pg.QueryResult> {
  return c.query(`UPDATE security_alerts SET state = 'resolved', resolved_at = now(), resolved_by_kind = $3, resolved_by_ref = $4, resolved_reason = $5 WHERE tenant_id = $1 AND alert_id = $2`, [tenant, id, ...who]);
}

describe("E: tilstandsmaskinen open -> acknowledged -> resolved håndheves av databasen", () => {
  it("lovlig vei: open -> acknowledged (aktør + årsakskode) -> resolved (aktør + årsakskode)", async () => {
    const id = await insertAlert(db.adminPool, T_A);
    await app(T_A, async (c) => {
      expect((await acknowledge(c, T_A, id)).rowCount).toBe(1);
    });
    await app(T_A, async (c) => {
      expect((await resolve(c, T_A, id)).rowCount).toBe(1);
    });
    const [row] = await sql("SELECT state, acknowledged_by_ref, acknowledged_reason, resolved_by_ref, resolved_reason FROM security_alerts WHERE alert_id = $1", [id]);
    expect(row).toEqual({ state: "resolved", acknowledged_by_ref: "p-ack", acknowledged_reason: "under_investigation", resolved_by_ref: "p-res", resolved_reason: "mitigated" });
  });

  it("ulovlige kanter avvises: open -> resolved, acknowledged -> open, resolved -> hva som helst, open -> open med stempel", async () => {
    const a = await insertAlert(db.adminPool, T_A);
    await expect(resolve(db.adminPool, T_A, a)).rejects.toThrow(/security_alerts_invalid_transition|violates check constraint/);
    await acknowledge(db.adminPool, T_A, a);
    await expect(db.adminPool.query("UPDATE security_alerts SET state = 'open' WHERE alert_id = $1", [a])).rejects.toThrow(/violates check constraint|security_alerts_invalid_transition/);
    await expect(db.adminPool.query(
      `UPDATE security_alerts SET state = 'open', acknowledged_at = NULL, acknowledged_by_kind = NULL, acknowledged_by_ref = NULL, acknowledged_reason = NULL WHERE alert_id = $1`, [a]
    )).rejects.toThrow(/security_alerts_invalid_transition/);
    await resolve(db.adminPool, T_A, a);
    for (const to of ["open", "acknowledged", "resolved"]) {
      await expect(db.adminPool.query("UPDATE security_alerts SET state = $2 WHERE alert_id = $1", [a, to]), `resolved -> ${to}`).rejects.toThrow(/security_alerts_resolved_immutable/);
    }
    await expect(db.adminPool.query("UPDATE security_alerts SET event_count = event_count + 1 WHERE alert_id = $1", [a])).rejects.toThrow(/security_alerts_resolved_immutable/);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_attempts = notify_attempts + 1 WHERE alert_id = $1", [a])).rejects.toThrow(/security_alerts_resolved_immutable/);
  });

  it("hoppkanten open -> resolved avvises av TRIGGEREN selv med komplette stempler (ikke bare av CHECK-en som krever acknowledged-stempel)", async () => {
    const a = await insertAlert(db.adminPool, T_A);
    await expect(db.adminPool.query(
      `UPDATE security_alerts SET state = 'resolved', acknowledged_at = now(), acknowledged_by_kind = 'person', acknowledged_by_ref = 'p-1', acknowledged_reason = 'reviewed_benign',
         resolved_at = now(), resolved_by_kind = 'person', resolved_by_ref = 'p-1', resolved_reason = 'mitigated' WHERE alert_id = $1`, [a]
    )).rejects.toThrow(/security_alerts_invalid_transition/);
    expect((await sql("SELECT state FROM security_alerts WHERE alert_id = $1", [a]))[0]).toEqual({ state: "open" });
  });

  it("acknowledged og resolved krever aktør OG årsakskode (hvert av de fire stempelfeltene)", async () => {
    const id = await insertAlert(db.adminPool, T_A);
    for (const missing of ["acknowledged_at", "acknowledged_by_kind", "acknowledged_by_ref", "acknowledged_reason"]) {
      const cols = ["acknowledged_at = now()", "acknowledged_by_kind = 'person'", "acknowledged_by_ref = 'p-x'", "acknowledged_reason = 'under_investigation'"].filter((c) => !c.startsWith(missing));
      await expect(db.adminPool.query(`UPDATE security_alerts SET state = 'acknowledged', ${cols.join(", ")} WHERE alert_id = $1`, [id]), missing).rejects.toThrow(/security_alerts_state_stamps_ck/);
    }
    await acknowledge(db.adminPool, T_A, id);
    for (const missing of ["resolved_at", "resolved_by_kind", "resolved_by_ref", "resolved_reason"]) {
      const cols = ["resolved_at = now()", "resolved_by_kind = 'person'", "resolved_by_ref = 'p-x'", "resolved_reason = 'mitigated'"].filter((c) => !c.startsWith(missing));
      await expect(db.adminPool.query(`UPDATE security_alerts SET state = 'resolved', ${cols.join(", ")} WHERE alert_id = $1`, [id]), missing).rejects.toThrow(/security_alerts_state_stamps_ck/);
    }
  });

  it("årsakskoden og aktørtypen er lukkede lister (fritekst avvises)", async () => {
    const id = await insertAlert(db.adminPool, T_A);
    await expect(acknowledge(db.adminPool, T_A, id, ["person", "p-x", "because I said so"])).rejects.toThrow(/security_alerts_ack_reason_ck/);
    await expect(acknowledge(db.adminPool, T_A, id, ["robot", "p-x", "mitigated"])).rejects.toThrow(/security_alerts_ack_kind_ck/);
    await expect(acknowledge(db.adminPool, T_A, id, ["person", "has space", "mitigated"])).rejects.toThrow(/security_alerts_ack_ref_ck/);
  });

  it("kun en PERSON kan anerkjenne eller løse i databasen: `service` og `system` avvises av CHECK (A-L1: en tjeneste er aldri en menneskelig anerkjennelse)", async () => {
    const id = await insertAlert(db.adminPool, T_A);
    for (const kind of ["service", "system"]) {
      await expect(acknowledge(db.adminPool, T_A, id, [kind, "svc-1", "mitigated"]), `ack ${kind}`).rejects.toThrow(/security_alerts_ack_kind_ck/);
    }
    await acknowledge(db.adminPool, T_A, id);
    for (const kind of ["service", "system"]) {
      await expect(resolve(db.adminPool, T_A, id, [kind, "svc-1", "mitigated"]), `resolve ${kind}`).rejects.toThrow(/security_alerts_res_kind_ck/);
    }
    expect((await sql("SELECT state FROM security_alerts WHERE alert_id = $1", [id]))[0]).toEqual({ state: "acknowledged" });
  });

  it("stempler uten tilstandsendring avvises (open med ack-felt satt), og stempelet kan ikke omskrives etterpå", async () => {
    const id = await insertAlert(db.adminPool, T_A);
    await expect(db.adminPool.query("UPDATE security_alerts SET acknowledged_at = now(), acknowledged_by_kind = 'person', acknowledged_by_ref = 'p', acknowledged_reason = 'duplicate' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_state_stamps_ck/);
    await acknowledge(db.adminPool, T_A, id);
    await expect(db.adminPool.query("UPDATE security_alerts SET acknowledged_by_ref = 'someone-else' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_stamp_immutable/);
    await expect(db.adminPool.query("UPDATE security_alerts SET acknowledged_reason = 'false_positive' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_stamp_immutable/);
    await expect(db.adminPool.query("UPDATE security_alerts SET acknowledged_at = now() + interval '1 hour' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_stamp_immutable/);
    await expect(db.adminPool.query("UPDATE security_alerts SET resolved_at = now(), resolved_by_kind = 'person', resolved_by_ref = 'p', resolved_reason = 'mitigated' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_stamp_immutable/); // triggeren (ikke først CHECK-en) avviser et resolved-stempel uten overgang (A M41)
  });

  it("identiteten er uforanderlig: regel, nøkkel, første hendelse, vindusstart, scope, alert-id og opprettelsestid", async () => {
    const id = await insertAlert(db.adminPool, T_A, { dedupe_key: "ident-1" });
    for (const set of [
      "rule_id = 'break_glass'", "dedupe_key = 'other'", `first_event_id = '${uuid()}'`, "window_start = window_start - interval '1 hour'", "scope = 'platform'", `alert_id = '${uuid()}'`, "created_at = created_at - interval '1 day'", `tenant_id = '${T_B}'`
    ]) {
      await expect(db.adminPool.query(`UPDATE security_alerts SET ${set} WHERE alert_id = $1`, [id]), set).rejects.toThrow(/security_alerts_identity_immutable/);
    }
  });

  it("alvor, antall, vindusslutt og intensjoner kan bare gå OPP (nedgradering avvises, oppgradering lovlig)", async () => {
    const id = await insertAlert(db.adminPool, T_A, { severity: "high", event_count: 3, minimum_response: ["rate_limit", "notify_owner"] });
    for (const [set, re] of [
      ["severity = 'medium'", /severity|downgrade/], ["severity = 'low'", /downgrade/], ["event_count = 2", /downgrade/], ["window_end = window_end - interval '1 minute'", /downgrade/],
      ["minimum_response = ARRAY['rate_limit']", /downgrade/], ["minimum_response = ARRAY['preserve_evidence', 'health_alert']", /downgrade/]
    ] as const) {
      await expect(db.adminPool.query(`UPDATE security_alerts SET ${set} WHERE alert_id = $1`, [id]), set).rejects.toThrow(re);
    }
    await db.adminPool.query("UPDATE security_alerts SET severity = 'critical', event_count = 5, window_end = window_end + interval '1 minute', minimum_response = ARRAY['rate_limit', 'notify_owner', 'pause_class_d'] WHERE alert_id = $1", [id]);
    const [row] = await sql("SELECT severity, event_count, minimum_response FROM security_alerts WHERE alert_id = $1", [id]);
    expect(row).toEqual({ severity: "critical", event_count: 5, minimum_response: ["rate_limit", "notify_owner", "pause_class_d"] });
    // en vilkårlig oppgradering til en uendret verdi er lov (idempotent oppdatering)
    await db.adminPool.query("UPDATE security_alerts SET severity = 'critical', event_count = 5 WHERE alert_id = $1", [id]);
  });

  it("DELETE og TRUNCATE finnes ikke (heller ikke for administrator)", async () => {
    const id = await insertAlert(db.adminPool, T_A);
    await expect(db.adminPool.query("DELETE FROM security_alerts WHERE alert_id = $1", [id])).rejects.toThrow(/append_only_table: security_alerts tillater ikke DELETE/);
    await expect(db.adminPool.query("TRUNCATE security_alerts")).rejects.toThrow(/append_only_table: security_alerts tillater ikke TRUNCATE/);
    await app(T_A, async (c) => {
      await expect(c.query("DELETE FROM security_alerts")).rejects.toThrow(/permission denied/);
    });
  });

  it("et nytt varsel er alltid open med tomt varslingsbokhold (insert som acknowledged/resolved eller med levert-stempel avvises)", async () => {
    await expect(db.adminPool.query(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, state, first_event_id, event_count, window_start, window_end, minimum_response, acknowledged_at, acknowledged_by_kind, acknowledged_by_ref, acknowledged_reason)
       VALUES ($1, $2, 'org', 'break_glass', 'ins-1', 'high', 'acknowledged', $3, 1, now(), now(), ARRAY['notify_owner'], now(), 'person', 'p', 'duplicate')`, [T_A, uuid(), uuid()])).rejects.toThrow(/security_alerts_invalid_insert/);
    await expect(db.adminPool.query(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response, notified_at)
       VALUES ($1, $2, 'org', 'break_glass', 'ins-2', 'high', $3, 1, now(), now(), ARRAY['notify_owner'], now())`, [T_A, uuid(), uuid()])).rejects.toThrow(/security_alerts_invalid_insert/);
    await expect(db.adminPool.query(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response, notify_attempts)
       VALUES ($1, $2, 'org', 'break_glass', 'ins-3', 'high', $3, 1, now(), now(), ARRAY['notify_owner'], 2)`, [T_A, uuid(), uuid()])).rejects.toThrow(/security_alerts_invalid_insert/);
    // leveringsmodellens nye felt starter også tomme (lease, pause, utsettelser, oppgivelse)
    for (const [i, set] of [["notify_lease_until", "now() + interval '1 minute'"], ["notify_next_attempt_at", "now() + interval '1 minute'"], ["notify_deferred_count", "3"], ["notify_abandoned_at", "now()"]].entries()) {
      await expect(db.adminPool.query(
        `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response, ${set![0]})
         VALUES ($1, $2, 'org', 'break_glass', 'ins-n${i}', 'low', $3, 1, now(), now(), ARRAY['notify_owner'], ${set![1]})`, [T_A, uuid(), uuid()]), set![0]).rejects.toThrow(/security_alerts_invalid_insert/);
    }
  });

  it("CHECK-grensene på varselet: minimum_response 1-9 gyldige verdier, vindu start <= slutt, antall >= 1", async () => {
    await expect(insertAlert(db.adminPool, T_A, { minimum_response: [] })).rejects.toThrow(/security_alerts_minimum_response_ck/);
    await expect(insertAlert(db.adminPool, T_A, { minimum_response: ["do_anything"] })).rejects.toThrow(/security_alerts_minimum_response_ck/);
    await expect(insertAlert(db.adminPool, T_A, { event_count: 0 })).rejects.toThrow(/security_alerts_event_count_ck/);
    await expect(insertAlert(db.adminPool, T_A, { window_start: "2026-12-03T06:05:00.000Z", window_end: "2026-12-03T06:00:00.000Z" })).rejects.toThrow(/security_alerts_window_ck/);
    await expect(insertAlert(db.adminPool, T_A, { dedupe_key: "" })).rejects.toThrow(/security_alerts_dedupe_key_ck/);
    await expect(insertAlert(db.adminPool, T_A, { dedupe_key: "k".repeat(401) })).rejects.toThrow(/security_alerts_dedupe_key_ck/);
    await expect(insertAlert(db.adminPool, T_A, { first_event_id: "nope" })).rejects.toThrow(/security_alerts_first_event_id_ck/);
    await expect(insertAlert(db.adminPool, T_A, { severity: "extreme" })).rejects.toThrow(/security_alerts_severity_ck/);
  });
});

describe("F: dedupe (partiell unik indeks) og samtidige skrivere", () => {
  it("to ikke-løste varsler med samme nøkkel avvises; et løst varsel hindrer ikke et nytt", async () => {
    const key = "dedupe-1";
    const first = await insertAlert(db.adminPool, T_A, { dedupe_key: key });
    await expect(insertAlert(db.adminPool, T_A, { dedupe_key: key })).rejects.toThrow(/security_alerts_dedupe_uq/);
    await acknowledge(db.adminPool, T_A, first);
    await expect(insertAlert(db.adminPool, T_A, { dedupe_key: key }), "acknowledged er fortsatt ikke-løst").rejects.toThrow(/security_alerts_dedupe_uq/);
    await resolve(db.adminPool, T_A, first);
    const second = await insertAlert(db.adminPool, T_A, { dedupe_key: key });
    expect(second).not.toBe(first);
    await expect(insertAlert(db.adminPool, T_A, { dedupe_key: key })).rejects.toThrow(/security_alerts_dedupe_uq/);
  });

  it("samme nøkkel i to tenants er lov (nøkkelen er per tenant)", async () => {
    await insertAlert(db.adminPool, T_A, { dedupe_key: "per-tenant" });
    await insertAlert(db.adminPool, T_B, { dedupe_key: "per-tenant" });
  });

  it("ON CONFLICT ... DO UPDATE (recorderens upsert) utvider det eksisterende varselet i stedet for å lage et nytt, og vakten gjelder også der", async () => {
    const key = "upsert-1";
    const id = await insertAlert(db.adminPool, T_A, { dedupe_key: key, event_count: 3, severity: "high" });
    const upsert = (count: number, severity: string): Promise<pg.QueryResult> =>
      db.adminPool.query(
        `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
         VALUES ($1, $2, 'org', 'class_d_repeated_deny', $3, $4, $5, $6, '2026-12-03T06:00:00.000Z', '2026-12-03T06:09:00.000Z', ARRAY['rate_limit'])
         ON CONFLICT (tenant_id, dedupe_key) WHERE state <> 'resolved'
         DO UPDATE SET event_count = GREATEST(security_alerts.event_count, EXCLUDED.event_count), severity = EXCLUDED.severity, window_end = GREATEST(security_alerts.window_end, EXCLUDED.window_end),
                       minimum_response = (SELECT array_agg(DISTINCT x) FROM unnest(security_alerts.minimum_response || EXCLUDED.minimum_response) x)
         RETURNING alert_id`, [T_A, uuid(), key, severity, uuid(), count]);
    const res = await upsert(4, "high");
    expect(res.rows[0]).toEqual({ alert_id: id });
    const [row] = await sql("SELECT event_count, window_end FROM security_alerts WHERE alert_id = $1", [id]);
    expect(row!["event_count"]).toBe(4);
    // en upsert som ville senke alvoret avvises av vakten (også via ON CONFLICT)
    await expect(upsert(5, "low")).rejects.toThrow(/security_alerts_downgrade/);
  });

  it("samtidige innsettinger med samme nøkkel: nøyaktig ÉN vinner, de øvrige får unikhetsfeil (ingen dobbelt varsel)", async () => {
    const key = "race-1";
    // uten tenant-kontekst avvises ALLE av RLS (ingen vinner): kontrollen under bruker riktig kontekst
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => insertAlert(db.appPool, T_A, { dedupe_key: key })));
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    const concurrent = await Promise.allSettled(Array.from({ length: 6 }, () => app(T_A, (c) => insertAlert(c, T_A, { dedupe_key: key }))));
    expect(concurrent.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.filter((r) => r.status === "rejected")).toHaveLength(5);
    const [row] = await sql("SELECT count(*)::int AS c FROM security_alerts WHERE dedupe_key = $1", [key]);
    expect(row!["c"]).toBe(1);
  });
});

describe("G: varslingsbokholdet (utboks) og utledet notify_required", () => {
  it("notify_required utledes av intensjonene og kan ikke forfalskes (insert og update)", async () => {
    const withNotify = await insertAlert(db.adminPool, T_A, { minimum_response: ["notify_security_channel"] });
    const without = await insertAlert(db.adminPool, T_A, { minimum_response: ["rate_limit", "pause_class_d"] });
    expect((await sql("SELECT notify_required FROM security_alerts WHERE alert_id = $1", [withNotify]))[0]!["notify_required"]).toBe(true);
    expect((await sql("SELECT notify_required FROM security_alerts WHERE alert_id = $1", [without]))[0]!["notify_required"]).toBe(false);
    await db.adminPool.query("INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response, notify_required) VALUES ($1, $2, 'org', 'break_glass', 'forged-1', 'high', $3, 1, now(), now(), ARRAY['notify_owner'], false)", [T_A, uuid(), uuid()]);
    expect((await sql("SELECT notify_required FROM security_alerts WHERE dedupe_key = 'forged-1'"))[0]!["notify_required"]).toBe(true);
    await db.adminPool.query("UPDATE security_alerts SET notify_required = false WHERE alert_id = $1", [withNotify]);
    expect((await sql("SELECT notify_required FROM security_alerts WHERE alert_id = $1", [withNotify]))[0]!["notify_required"]).toBe(true);
    await db.adminPool.query("UPDATE security_alerts SET minimum_response = ARRAY['rate_limit', 'pause_class_d', 'notify_owner'] WHERE alert_id = $1", [without]);
    expect((await sql("SELECT notify_required FROM security_alerts WHERE alert_id = $1", [without]))[0]!["notify_required"]).toBe(true);
  });

  it("levert-tidspunktet settes én gang og er deretter uforanderlig; forsøksteller kan ikke senkes; feilkoden er en kort kode", async () => {
    const id = await insertAlert(db.adminPool, T_A, { minimum_response: ["notify_owner"] });
    await db.adminPool.query("UPDATE security_alerts SET notify_attempts = 1, notify_last_attempt_at = now(), notify_last_error = 'channel_send_failed' WHERE alert_id = $1", [id]);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_attempts = 0 WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_downgrade/);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_last_error = 'Kanalen sa: du er stoerst!' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_error_ck/);
    await db.adminPool.query("UPDATE security_alerts SET notified_at = now(), notify_attempts = 2, notify_last_error = NULL WHERE alert_id = $1", [id]);
    await expect(db.adminPool.query("UPDATE security_alerts SET notified_at = NULL WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_immutable/);
    await expect(db.adminPool.query("UPDATE security_alerts SET notified_at = now() + interval '1 hour' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_immutable/);
  });

  it("utboks-indeksen finner kun krevende, ikke-leverte, ikke-løste varsler", async () => {
    const plan = await sql("EXPLAIN (FORMAT TEXT) SELECT alert_id FROM security_alerts WHERE tenant_id = 'x' AND notify_required AND notified_at IS NULL AND state <> 'resolved'");
    expect(plan.length).toBeGreaterThan(0);
    const pending = await insertAlert(db.adminPool, T_B, { dedupe_key: "pend-1", minimum_response: ["notify_security_channel"] });
    const delivered = await insertAlert(db.adminPool, T_B, { dedupe_key: "pend-2", minimum_response: ["notify_security_channel"] });
    await db.adminPool.query("UPDATE security_alerts SET notified_at = now(), notify_attempts = 1 WHERE alert_id = $1", [delivered]);
    const quiet = await insertAlert(db.adminPool, T_B, { dedupe_key: "pend-3", minimum_response: ["rate_limit"] });
    const rows = await app(T_B, async (c) => (await c.query("SELECT alert_id FROM security_alerts WHERE notify_required AND notified_at IS NULL AND state <> 'resolved' AND dedupe_key LIKE 'pend-%'")).rows.map((r) => (r as { alert_id: string }).alert_id));
    expect(rows).toEqual([pending]);
    expect(rows).not.toContain(delivered);
    expect(rows).not.toContain(quiet);
  });

  it("den partielle utboks-indeksen finnes og er delvis på nøyaktig det varslingssveipet søker etter", async () => {
    const [idx] = await sql("SELECT indexdef FROM pg_indexes WHERE indexname = 'security_alerts_pending_idx'");
    expect(String(idx!["indexdef"])).toMatch(/\(tenant_id, created_at\)/);
    expect(String(idx!["indexdef"])).toMatch(/WHERE .*notify_required.*notified_at IS NULL.*state <> 'resolved'::text/);
  });
});

/**
 * H (A-F2/B MEDIUM-3/L4: fix-runde 1): kjørelengde-regelen på opake referanser. Det som lagres i en referansekolonne er en kort, lesbar id (konto-id, enhets-id, korrelasjon, målreferanse) - aldri et token, en nøkkel eller en passfrase.
 * Regelen: ingen sammenhengende rekke på 25 eller flere bokstaver/sifre, med ett unntak: en hel streng som er nøyaktig 32 små heksadesimale tegn (en W3C-trace-id eller en unntaks-UUID uten bindestrek). Samme regel står i kontrakten
 * (`securityRefRunLengthOk`), og DATABASEN er siste forsvarslinje (en kompromittert skriver kan ikke lagre et token som et referansefelt).
 */
describe("H: kjørelengde-CHECK på referansefeltene (databasen = kontrakten)", () => {
  const hex = (n: number, c = "a"): string => c.repeat(n);
  // (verdi, lovlig?) - grensene 24/25, den ene heksadesimale unntaksformen, og de tre lekkasjeformene som ga funn (64 hex = SHA-256/HMAC, 43 base64url-tegn = 32 tilfeldige byte, passfrase uten skilletegn)
  const vectors: Array<[string, string, boolean]> = [
    ["24 tegn", "a1".repeat(12), true],
    ["25 tegn", "a1".repeat(12) + "b", false],
    ["32 hex (unntaket)", "0123456789abcdef0123456789abcdef", true],
    ["32 hex der ett tegn er stor bokstav", "0123456789ABCDEF0123456789abcdef", false],
    ["31 hex", hex(31), false],
    ["33 hex", hex(33), false],
    ["64 hex (SHA-256)", ["9f86d081884c7d659a2feaa0c55ad015", "a3bf4f1b2b0b822cd15d6c15b0f00a08"].join(""), false],
    ["43 tegn base64url", "Xk3j9Qw2LmN8pRt5VyB7cDe1FgH4iJoKaS6uZ0xWnMq".slice(0, 43), false],
    ["passfrase uten skilletegn", "correcthorsebatterystaplecorrecthorse", false],
    ["passfrase med bindestrek (korte ord)", "correct-horse-battery-staple-xy", true],
    ["32 tegn som ikke er hex", "g".repeat(32), false],
    ["tall og punktum", "tenant.v2:build-20260101", true]
  ];

  it("kontrakten og databasen gir samme dom for hver vektor, i hver av de seks kolonnene + detail.target_ref", async () => {
    for (const [name, value, ok] of vectors) {
      expect(securityRefRunLengthOk(value), `kontrakt: ${name}`).toBe(ok);
      // events: actor_ref, device_ref, correlation_id (maks 100/100/128 tegn: alle vektorene er kortere)
      for (const field of ["actor_ref", "device_ref", "correlation_id"] as const) {
        const insert = insertEvent(db.adminPool, T_A, { [field]: value } as EventRow);
        if (ok) await expect(insert, `${field}: ${name}`).resolves.toBeTypeOf("string");
        else await expect(insert, `${field}: ${name}`).rejects.toThrow(/violates check constraint/);
      }
      const target = insertEvent(db.adminPool, T_A, { detail: { target_ref: value } });
      if (ok) await expect(target, `target_ref: ${name}`).resolves.toBeTypeOf("string");
      else await expect(target, `target_ref: ${name}`).rejects.toThrow(/security_events_detail_ck/);
      // alerts: anerkjent av og løst av
      const ackId = await insertAlert(db.adminPool, T_A);
      const ack = acknowledge(db.adminPool, T_A, ackId, ["person", value, "mitigated"]);
      if (ok) await expect(ack, `ack_ref: ${name}`).resolves.toBeDefined();
      else await expect(ack, `ack_ref: ${name}`).rejects.toThrow(/security_alerts_ack_ref_ck/);
      const resId = await insertAlert(db.adminPool, T_A);
      await acknowledge(db.adminPool, T_A, resId);
      const res = resolve(db.adminPool, T_A, resId, ["person", value, "mitigated"]);
      if (ok) await expect(res, `res_ref: ${name}`).resolves.toBeDefined();
      else await expect(res, `res_ref: ${name}`).rejects.toThrow(/security_alerts_res_ref_ck/);
    }
  });

  it("run-lengde-regelen er en sjekk på HELE strengen: en lang rekke midt i en ellers kort id avvises, og 32-hex-unntaket gjelder bare når strengen er nøyaktig 32 hex", async () => {
    await expect(insertEvent(db.adminPool, T_A, { actor_ref: `p-${hex(30)}-x` })).rejects.toThrow(/security_events_actor_ref_ck/);
    await expect(insertEvent(db.adminPool, T_A, { actor_ref: `p:${"0123456789abcdef0123456789abcdef"}` })).rejects.toThrow(/security_events_actor_ref_ck/);
    await expect(insertEvent(db.adminPool, T_A, { correlation_id: `${"0123456789abcdef0123456789abcdef"}-1` })).rejects.toThrow(/security_events_correlation_ck/);
    await insertEvent(db.adminPool, T_A, { correlation_id: "0123456789abcdef0123456789abcdef" });
    await insertEvent(db.adminPool, T_A, { device_ref: "0123456789abcdef0123456789abcdef" });
  });

  it("katalogkontroll: kjørelengde-regelen og 32-hex-unntaket står i hver av de seks referanse-CHECK-ene og i detail-CHECK-en", async () => {
    for (const [table, constraint] of [["security_events", "security_events_actor_ref_ck"], ["security_events", "security_events_device_ref_ck"], ["security_events", "security_events_correlation_ck"], ["security_events", "security_events_detail_ck"], ["security_alerts", "security_alerts_ack_ref_ck"], ["security_alerts", "security_alerts_res_ref_ck"]] as const) {
      const [row] = await sql("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2", [table, constraint]);
      const def = String(row!["def"]);
      expect(def, constraint).toContain("[A-Za-z0-9]{25,}");
      expect(def, constraint).toContain("[0-9a-f]{32}");
    }
  });
});

/**
 * I (fix-runde 1, leveringsmodellen): databasen håndhever de nye utboksfeltene selv mot en kompromittert runtime-rolle: lease og pause er begrenset i tid, utsettelsesantallet og forsøksantallet kan ikke senkes, og en OPPGIVELSE
 * (`notify_abandoned_at`) er synlig, settes én gang, og kan aldri settes på et høyt/kritisk eller et levert varsel (det er det som gjør at et høyt varsel aldri kan «gis opp i det stille»).
 */
describe("I: leveringsbokholdets nye felt (lease, pause, utsettelse, oppgivelse)", () => {
  it("lease, pause og siste forsøk er tidsbegrenset: lease inntil 1 time, pause inntil 2 timer, siste forsøk ikke i fremtiden", async () => {
    const id = await insertAlert(db.adminPool, T_A, { minimum_response: ["notify_owner"] });
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_lease_until = now() + interval '61 minutes' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_bounds/);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_next_attempt_at = now() + interval '121 minutes' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_bounds/);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_last_attempt_at = now() + interval '2 minutes' WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_bounds/);
    await db.adminPool.query("UPDATE security_alerts SET notify_lease_until = now() + interval '59 minutes', notify_next_attempt_at = now() + interval '119 minutes', notify_last_attempt_at = now() WHERE alert_id = $1", [id]);
    const [row] = await sql("SELECT notify_lease_until IS NOT NULL AS l, notify_next_attempt_at IS NOT NULL AS n FROM security_alerts WHERE alert_id = $1", [id]);
    expect(row).toEqual({ l: true, n: true });
  });

  it("utsettelsesantallet er et tall >= 0 og kan ikke senkes; forsøksantallet kan ikke senkes", async () => {
    const id = await insertAlert(db.adminPool, T_A, { minimum_response: ["notify_owner"] });
    // vakten (BEFORE-trigger) avviser et negativt tall som en nedgang før CHECK-en rekker å se det; begge er forsvar i dybden
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_deferred_count = -1 WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_deferred_ck|security_alerts_downgrade/);
    await db.adminPool.query("UPDATE security_alerts SET notify_deferred_count = 3, notify_attempts = 2 WHERE alert_id = $1", [id]);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_deferred_count = 2 WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_downgrade/);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_attempts = 1 WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_downgrade/);
    await db.adminPool.query("UPDATE security_alerts SET notify_deferred_count = 4 WHERE alert_id = $1", [id]);
  });

  it("oppgivelse: lav/medium kan oppgis ÉN gang (synlig stempel), og stempelet er deretter uforanderlig", async () => {
    for (const severity of ["low", "medium"]) {
      const id = await insertAlert(db.adminPool, T_A, { severity, minimum_response: ["notify_owner"] });
      await db.adminPool.query("UPDATE security_alerts SET notify_abandoned_at = now() WHERE alert_id = $1", [id]);
      const [row] = await sql("SELECT notify_abandoned_at IS NOT NULL AS a FROM security_alerts WHERE alert_id = $1", [id]);
      expect(row, severity).toEqual({ a: true });
      await expect(db.adminPool.query("UPDATE security_alerts SET notify_abandoned_at = NULL WHERE alert_id = $1", [id]), `${severity}: tilbakestille`).rejects.toThrow(/security_alerts_notify_immutable/);
      await expect(db.adminPool.query("UPDATE security_alerts SET notify_abandoned_at = now() + interval '1 minute' WHERE alert_id = $1", [id]), `${severity}: flytte`).rejects.toThrow(/security_alerts_notify_immutable/);
    }
  });

  it("et høyt eller kritisk varsel kan ALDRI oppgis (heller ikke for administrator), og et allerede levert varsel kan ikke oppgis", async () => {
    for (const severity of ["high", "critical"]) {
      const id = await insertAlert(db.adminPool, T_A, { severity, minimum_response: ["notify_owner"] });
      await expect(db.adminPool.query("UPDATE security_alerts SET notify_abandoned_at = now() WHERE alert_id = $1", [id]), severity).rejects.toThrow(/security_alerts_never_abandon_high/);
    }
    const delivered = await insertAlert(db.adminPool, T_A, { severity: "low", minimum_response: ["notify_owner"] });
    await db.adminPool.query("UPDATE security_alerts SET notified_at = now(), notify_attempts = 1 WHERE alert_id = $1", [delivered]);
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_abandoned_at = now() WHERE alert_id = $1", [delivered])).rejects.toThrow(/security_alerts_notify_immutable/);
  });

  it("oppgivelse og levering samtidig i én UPDATE (notified_at og notify_abandoned_at) avvises", async () => {
    const id = await insertAlert(db.adminPool, T_A, { severity: "low", minimum_response: ["notify_owner"] });
    await expect(db.adminPool.query("UPDATE security_alerts SET notified_at = now(), notify_abandoned_at = now() WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_immutable/);
  });

  it("en lavalvor-oppgivelse som senere oppgraderes til høy beholder stempelet (det er historikk), men oppgivelsen kan ikke settes på nytt eller flyttes", async () => {
    const id = await insertAlert(db.adminPool, T_A, { severity: "low", minimum_response: ["notify_owner"] });
    await db.adminPool.query("UPDATE security_alerts SET notify_abandoned_at = now() WHERE alert_id = $1", [id]);
    await db.adminPool.query("UPDATE security_alerts SET severity = 'high' WHERE alert_id = $1", [id]);
    const [row] = await sql("SELECT severity, notify_abandoned_at IS NOT NULL AS a FROM security_alerts WHERE alert_id = $1", [id]);
    expect(row).toEqual({ severity: "high", a: true });
    await expect(db.adminPool.query("UPDATE security_alerts SET notify_abandoned_at = NULL WHERE alert_id = $1", [id])).rejects.toThrow(/security_alerts_notify_immutable/);
  });

  it("runtime-rollen kan skrive de nye feltene (lease, pause, utsettelse) for sin egen tenant og ikke for en annen", async () => {
    const id = await insertAlert(db.adminPool, T_A, { minimum_response: ["notify_owner"] });
    await app(T_A, async (c) => {
      const res = await c.query("UPDATE security_alerts SET notify_lease_until = now() + interval '2 minutes', notify_deferred_count = notify_deferred_count + 1 WHERE tenant_id = $1 AND alert_id = $2", [T_A, id]);
      expect(res.rowCount).toBe(1);
    });
    await app(T_B, async (c) => {
      const res = await c.query("UPDATE security_alerts SET notify_lease_until = now() + interval '2 minutes' WHERE alert_id = $1", [id]);
      expect(res.rowCount).toBe(0);
    });
  });
});
