import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { SECURITY_RISK_LEVELS, type SecurityEvent } from "@jarvis/contracts";
import { resolveSecurityRuleConfig, withTenantTransaction } from "@jarvis/core";
import { acknowledgeSecurityAlert, resolveSecurityAlert } from "../src/security-events/alerts.ts";
import { loadSecurityEventWindow } from "../src/security-events/store.ts";
import { startDx1Db } from "./support/dx1-db.ts";
import { FakeSink, createMc13aRig } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a fiks-runde 1: HULL som mutantkjøringen avdekket i de øvrige testene (en mutant som overlevde ble til en test her). Hver test navngir mutanten den dreper.
 */
const rig = createMc13aRig("mc13a-gaps", "a600");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const { freshTenant, evt, make, rows, recorded, uuid } = rig;
const tx = <T>(tenant: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(rig.db.appPool, tenant, fn);
/** Setter inn en hendelse med EKSPLISITTE tidspunkt (stempel-triggeren er av og slås på igjen som ALWAYS). */
async function insertRaw(t: string, row: { occurredMs: number; recordedMs: number }): Promise<string> {
  const id = uuid();
  const pool = rig.db.adminPool;
  await pool.query("ALTER TABLE security_events DISABLE TRIGGER security_events_stamp_trg");
  try {
    await pool.query(
      `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at, recorded_at)
       VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'other', 'policy_gateway', 'person', 'p-1', $3, $4::timestamptz, $5::timestamptz)`,
      [t, id, `c-${id.slice(-8)}`, new Date(row.occurredMs).toISOString(), new Date(row.recordedMs).toISOString()]
    );
  } finally {
    await pool.query("ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_stamp_trg");
  }
  return id;
}
const deviceRevoke =(t: string): SecurityEvent => evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" });
const recovery = (t: string): SecurityEvent => evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "high" });

describe("sammendraget og intensjonene i sveipet", () => {
  it("et sveip der KUN en oppgivelse skjer gir health_alert (intensjonen følger `abandoned`, ikke bare feil): dreper «oppgitt lavalvor gir ikke health_alert»", async () => {
    const t = await freshTenant();
    const id = recorded(await make(null).record(deviceRevoke(t))).alerts[0]!.alert_id; // middels, ingen sink: ett mislykket forsøk
    await rows("UPDATE security_alerts SET notify_attempts = 8 WHERE alert_id = $1", [id]);
    const summary = await make(new FakeSink()).dispatchPending({ tenantIds: [t] });
    expect(summary).toMatchObject({ attempted: 0, delivered: 0, failed: 0, deferred: 0, abandoned: 1, stalled: 0 });
    expect(summary.intents).toEqual(["health_alert"]);
    expect((await rows("SELECT notify_abandoned_at IS NOT NULL AS abandoned FROM security_alerts WHERE alert_id = $1", [id]))[0]).toEqual({ abandoned: true });
    // et sveip uten noe å melde gir ingen intensjoner
    expect(await make(new FakeSink()).dispatchPending({ tenantIds: [t] })).toMatchObject({ abandoned: 0, intents: [] });
  });
});

describe("loadSecurityEventWindow: forhåndsfilteret er like strengt som den effektive tiden", () => {
  it("en rad med gammel hendelsestid og en lagringstid mellom `since` og `since + skjevhet` har effektiv tid FØR vinduet og hentes ikke; uten skjevhet er den innenfor og hentes (dreper «bakdaterte rader hentes ikke»-varianten av filteret)", async () => {
    const t = await freshTenant();
    const T = Date.now();
    const min = 60_000;
    const G = await insertRaw(t, { occurredMs: T - 20 * min, recordedMs: T - 9 * min });
    const load = async (skewMs: number): Promise<unknown[]> => (await tx(t, (c) => loadSecurityEventWindow(c, t, ["class_d.deny"], T - 10 * min, T + 60_000, 100, skewMs))).map((e) => e.event["event_id"]);
    expect(await load(5 * min)).toEqual([]); // effektiv tid T-14 min: utenfor vinduet
    expect(await load(0)).toEqual([G]); // uten skjevhet er den effektive tiden T-9 min: innenfor
    expect(await load(1 * min)).toEqual([]); // effektiv tid T-10 min er nøyaktig `since`: halvåpent, utenfor
    expect(await load(30_000)).toEqual([G]); // effektiv tid T-9,5 min: akkurat innenfor
  });
});

describe("skjema: detail-størrelsen og indeksene er pinnet", () => {
  const insertDetail = (t: string, detail: unknown): Promise<unknown> =>
    rows(
      `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at, detail)
       VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'other', 'policy_gateway', 'person', 'p-1', $3, now(), $4::jsonb)`,
      [t, uuid(), `c-${uuid().slice(-8)}`, JSON.stringify(detail)]
    );

  it("detail-CHECK: høyst 600 byte som tekst, med presis grense (en verdi uten lange rekker, så kjørelengde-regelen ikke avviser den før størrelsesregelen): dreper «detail-lengdegrense fjernet»", async () => {
    const t = await freshTenant();
    const overhead = Number((await rows("SELECT octet_length(($1::jsonb)::text) AS n", [JSON.stringify({ device_kind: "x".repeat(10) })]))[0]!["n"]) - 10;
    const max = 600 - overhead;
    await expect(insertDetail(t, { device_kind: "x".repeat(max) })).resolves.toBeDefined();
    await expect(insertDetail(t, { device_kind: "x".repeat(max + 1) })).rejects.toThrow(/violates check constraint "security_events_detail_ck"/);
    await expect(insertDetail(t, { channel: "a b ".repeat(300) })).rejects.toThrow(/violates check constraint "security_events_detail_ck"/);
  });

  it("indeksene på de to tabellene er nøyaktig disse (navn, kolonner, retning og predikat; unike der de skal være): dreper «indeks fjernet» og «indeks uten scope eller tenant»", async () => {
    const found = await rows("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename IN ('security_events', 'security_alerts') ORDER BY indexname");
    const actual = Object.fromEntries(found.map((r) => [String(r["indexname"]), String(r["indexdef"]).replace(/^CREATE (UNIQUE )?INDEX \S+ ON public\.\S+ USING btree /, (_m, u: string | undefined) => (u === undefined ? "" : "UNIQUE "))]));
    expect(actual).toEqual({
      security_events_pkey: "UNIQUE (tenant_id, event_id)",
      security_events_tenant_action_time_idx: "(tenant_id, action, occurred_at DESC)",
      security_events_tenant_action_recorded_idx: "(tenant_id, action, recorded_at DESC)",
      security_events_tenant_time_idx: "(tenant_id, occurred_at DESC)",
      security_events_tenant_recorded_idx: "(tenant_id, scope, recorded_at DESC)",
      security_events_tenant_correlation_idx: "(tenant_id, correlation_id)",
      security_alerts_pkey: "UNIQUE (tenant_id, alert_id)",
      security_alerts_dedupe_uq: "UNIQUE (tenant_id, dedupe_key) WHERE (state <> 'resolved'::text)",
      security_alerts_tenant_state_idx: "(tenant_id, state, created_at DESC)",
      security_alerts_pending_idx: "(tenant_id, created_at) WHERE (notify_required AND (notified_at IS NULL) AND (state <> 'resolved'::text))"
    });
  });
});

describe("skjema: alvor kan aldri senkes (hele matrisen), updated_at stemples av databasen, schema_version er 1", () => {
  const RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };
  const insertAlertRow = async (t: string, severity: string): Promise<string> => {
    const id = uuid();
    await rows(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
       VALUES ($1, $2, 'org', 'tenant_escape_attempt', $3, $4, $5, 1, now(), now(), ARRAY['notify_owner']::text[])`,
      [t, id, `tenant_escape_attempt:${id}`, severity, uuid()]
    );
    return id;
  };

  it("hver av de 16 kombinasjonene (fra, til): en senkning avvises av triggeren (security_alerts_downgrade), alt annet er lov (A M42, M43, M44, M45, M46)", async () => {
    const t = await freshTenant();
    for (const from of SECURITY_RISK_LEVELS) {
      for (const to of SECURITY_RISK_LEVELS) {
        const id = await insertAlertRow(t, from);
        const update = rows("UPDATE security_alerts SET severity = $2 WHERE alert_id = $1", [id, to]);
        if ((RANK[to] as number) < (RANK[from] as number)) await expect(update, `${from} -> ${to}`).rejects.toThrow(/security_alerts_downgrade/);
        else await expect(update, `${from} -> ${to}`).resolves.toBeDefined();
      }
    }
  });

  it("updated_at stemples av databasen ved HVER oppdatering (en forfalsket verdi overstyres): dreper «updated_at ikke oppdatert» (A M60)", async () => {
    const t = await freshTenant();
    const id = await insertAlertRow(t, "high");
    const before = (await rows("SELECT created_at, updated_at FROM security_alerts WHERE alert_id = $1", [id]))[0]!;
    expect((before["updated_at"] as Date).getTime()).toBe((before["created_at"] as Date).getTime());
    await rows("UPDATE security_alerts SET event_count = 2, updated_at = '2000-01-01T00:00:00Z' WHERE alert_id = $1", [id]);
    const after = (await rows("SELECT created_at, updated_at FROM security_alerts WHERE alert_id = $1", [id]))[0]!;
    expect((after["updated_at"] as Date).getTime()).toBeGreaterThan((before["updated_at"] as Date).getTime());
    expect((after["updated_at"] as Date).getFullYear()).toBeGreaterThanOrEqual(2026);
  });

  it("schema_version må være nøyaktig 1: 0 og 2 avvises, standard og 1 er lov (A M90)", async () => {
    const t = await freshTenant();
    const insertVersion = (version: number | null): Promise<unknown> =>
      rows(
        `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at${version === null ? "" : ", schema_version"})
         VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'other', 'policy_gateway', 'person', 'p-1', $3, now()${version === null ? "" : ", " + String(version)})`,
        [t, uuid(), `c-${uuid().slice(-8)}`]
      );
    await expect(insertVersion(null)).resolves.toBeDefined();
    await expect(insertVersion(1)).resolves.toBeDefined();
    for (const bad of [0, 2, 3]) await expect(insertVersion(bad), `schema_version ${bad}`).rejects.toThrow(/security_events_schema_version_ck/);
  });

  it("tenant_id har en fremmednøkkel mot tenants i begge tabeller, uten CASCADE: en ukjent tenant avvises, og sletting av en tenant med rader avvises som et FK-brudd (ikke som en kaskade), uten å røre radene (A M95-M98)", async () => {
    const admin = rig.db.adminPool;
    const eventFor = (tenant: string): Promise<unknown> =>
      admin.query(
        `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at)
         VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'other', 'policy_gateway', 'person', 'p-1', $3, now())`,
        [tenant, uuid(), `c-${uuid().slice(-8)}`]
      );
    const alertFor = (tenant: string): Promise<unknown> =>
      admin.query(
        `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
         VALUES ($1, $2, 'org', 'tenant_escape_attempt', $3, 'high', $4, 1, now(), now(), ARRAY['notify_owner']::text[])`,
        [tenant, uuid(), `tenant_escape_attempt:${uuid()}`, uuid()]
      );
    const ghost = `t-gap-ghost-${uuid().slice(-8)}`;
    await expect(eventFor(ghost)).rejects.toThrow(/violates foreign key constraint "security_events_tenant_id_fkey"/);
    await expect(alertFor(ghost)).rejects.toThrow(/violates foreign key constraint "security_alerts_tenant_id_fkey"/);
    const owned = `t-gap-owned-${uuid().slice(-8)}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [owned]);
    await eventFor(owned);
    await alertFor(owned);
    await expect(admin.query("DELETE FROM tenants WHERE tenant_id = $1", [owned])).rejects.toThrow(/violates foreign key constraint/);
    expect((await admin.query("SELECT (SELECT count(*) FROM security_events WHERE tenant_id = $1)::int AS e, (SELECT count(*) FROM security_alerts WHERE tenant_id = $1)::int AS a", [owned])).rows[0]).toEqual({ e: 1, a: 1 });
    // hver tabell for seg: en tenant med KUN hendelser eller KUN varsler avvises også som et FK-brudd av nettopp den tabellens nøkkel (den andre tabellens nøkkel maskerer ellers en kaskade, A M97)
    for (const table of ["events", "alerts"] as const) {
      const only = `t-gap-only-${table}-${uuid().slice(-8)}`;
      await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [only]);
      await (table === "events" ? eventFor(only) : alertFor(only));
      await expect(admin.query("DELETE FROM tenants WHERE tenant_id = $1", [only]), table).rejects.toThrow(new RegExp(`violates foreign key constraint "security_${table}_tenant_id_fkey"`));
      expect((await admin.query(`SELECT count(*)::int AS n FROM security_${table} WHERE tenant_id = $1`, [only])).rows[0]).toEqual({ n: 1 });
    }
  });

  it("CHECK-ene på forsøks- og utsettelsestelleren er en egen forsvarslinje uten triggeren: negative tall avvises selv når vakten er av (A M109, egen NS-B4)", async () => {
    const admin = rig.db.adminPool;
    const tenant = await rig.freshTenant();
    const alertId = uuid();
    await admin.query(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
       VALUES ($1, $2, 'org', 'tenant_escape_attempt', $3, 'high', $4, 1, now(), now(), ARRAY['notify_owner']::text[])`,
      [tenant, alertId, `tenant_escape_attempt:${uuid()}`, uuid()]
    );
    await admin.query("ALTER TABLE security_alerts DISABLE TRIGGER security_alerts_guard_trg");
    try {
      await expect(admin.query("UPDATE security_alerts SET notify_attempts = -1 WHERE tenant_id = $1 AND alert_id = $2", [tenant, alertId])).rejects.toThrow(/security_alerts_notify_attempts_ck/);
      await expect(admin.query("UPDATE security_alerts SET notify_deferred_count = -1 WHERE tenant_id = $1 AND alert_id = $2", [tenant, alertId])).rejects.toThrow(/security_alerts_notify_deferred_ck/);
      await expect(admin.query("UPDATE security_alerts SET notify_attempts = 0, notify_deferred_count = 0 WHERE tenant_id = $1 AND alert_id = $2", [tenant, alertId])).resolves.toBeDefined(); // null er lov
    } finally {
      await admin.query("ALTER TABLE security_alerts ENABLE ALWAYS TRIGGER security_alerts_guard_trg");
    }
  });
});

describe("164 anvendt på nytt ETTER alle andre migrasjoner (en eksisterende database): funksjonene har selv låst search_path, og triggerne er ALWAYS", () => {
  const MIGRATION = resolve(import.meta.dirname, "../src/db/migrations/164_security_event_plane.sql");
  const FUNCTIONS = ["security_alerts_forbid_delete", "security_alerts_guard", "security_events_forbid_mutation", "security_events_stamp"];

  it("etter drop og ny anvendelse av 164 alene (migrasjon 290 sin løkke kjører ikke på nytt) har hver funksjon `search_path = pg_catalog, public, pg_temp`, er INVOKER, og alle seks triggere er `tgenabled = A` (A M71-M76)", async () => {
    const db2 = await startDx1Db("mc13a-fwd");
    try {
      const admin = db2.adminPool;
      await admin.query("DROP TABLE security_alerts, security_events CASCADE");
      for (const fn of FUNCTIONS) await admin.query(`DROP FUNCTION ${fn}()`);
      await admin.query(readFileSync(MIGRATION, "utf8"));
      const fns = (await admin.query("SELECT proname, prosecdef, proconfig FROM pg_proc WHERE proname = ANY($1::text[]) ORDER BY proname", [FUNCTIONS])).rows as Array<{ proname: string; prosecdef: boolean; proconfig: string[] | null }>;
      expect(fns.map((f) => f.proname)).toEqual(FUNCTIONS);
      for (const f of fns) {
        expect(f.prosecdef, f.proname).toBe(false);
        expect(f.proconfig, f.proname).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      }
      const triggers = (await admin.query("SELECT t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname IN ('security_events', 'security_alerts') AND NOT t.tgisinternal ORDER BY t.tgname")).rows;
      expect(triggers).toHaveLength(6);
      for (const trg of triggers) expect((trg as { tgenabled: string }).tgenabled, (trg as { tgname: string }).tgname).toBe("A");
    } finally {
      await db2.stop();
    }
  }, 300_000);
});

describe("regelkonfigurasjon: grensene per felt gjelder i tillegg til forholdsregelen", () => {
  it("nedre vindusgrense 60 s gjelder selv når forholdet terskel per tid ellers er lovlig: {59 999 ms, terskel 1} avvises og {60 000 ms, terskel 1} godtas for klasse D (B R18)", () => {
    expect(() => resolveSecurityRuleConfig({ rules: { class_d_repeated_deny: { window_ms: 59_999, threshold: 1 } } })).toThrow(/window_ms_out_of_range/);
    expect(() => resolveSecurityRuleConfig({ rules: { class_d_repeated_deny: { window_ms: 60_000, threshold: 1 } } })).not.toThrow();
    // forholdsregelen avviser fortsatt en svakere regel selv innenfor grensene: 3 per 10 min er standard, 10 per 5 min er mer enn fire ganger svakere (men 10 per 10 min er lov)
    expect(() => resolveSecurityRuleConfig({ rules: { class_d_repeated_deny: { window_ms: 300_000, threshold: 10 } } })).toThrow(/rate_too_weak/);
    expect(() => resolveSecurityRuleConfig({ rules: { class_d_repeated_deny: { window_ms: 600_000, threshold: 10 } } })).not.toThrow();
  });
});

describe("stempelet (checkStamp) direkte: forsvar i dybden foran recorderens egen validering", () => {
  it("acknowledgeSecurityAlert og resolveSecurityAlert avviser en ugyldig aktør (invalid_actor), en tjeneste eller et system (actor_not_person), en token-lignende referanse (secret_detected) og en ukjent årsak (invalid_reason) FØR noe skrives (A A12)", async () => {
    const t = await freshTenant();
    const id = uuid();
    await rows(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
       VALUES ($1, $2, 'org', 'tenant_escape_attempt', $3, 'high', $4, 1, now(), now(), ARRAY['notify_owner']::text[])`,
      [t, id, `tenant_escape_attempt:${id}`, uuid()]
    );
    const tokenLike = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const cases: Array<[string, unknown, unknown, string]> = [
      ["ukjent aktørtype", { kind: "robot", ref: "p-1" }, "mitigated", "invalid_actor"],
      ["ingen aktør", null, "mitigated", "invalid_actor"],
      ["referanse med mellomrom", { kind: "person", ref: "a b" }, "mitigated", "invalid_actor"],
      ["tjeneste", { kind: "service", ref: "svc-1" }, "mitigated", "actor_not_person"],
      ["system", { kind: "system", ref: "sys-1" }, "mitigated", "actor_not_person"],
      ["token-lignende referanse", { kind: "person", ref: tokenLike }, "mitigated", "secret_detected"],
      ["ukjent årsak", { kind: "person", ref: "p-1" }, "fordi", "invalid_reason"]
    ];
    for (const [name, actor, reason, code] of cases) {
      await expect(tx(t, (c) => acknowledgeSecurityAlert(c, t, id, actor as never, reason as never)), `ack: ${name}`).rejects.toMatchObject({ code });
      await expect(tx(t, (c) => resolveSecurityAlert(c, t, id, actor as never, reason as never)), `resolve: ${name}`).rejects.toMatchObject({ code });
    }
    expect((await rows("SELECT state, acknowledged_at FROM security_alerts WHERE alert_id = $1", [id]))[0]).toEqual({ state: "open", acknowledged_at: null });
  });
});

describe("flomvern: en undertrykt hendelse beholder intensjonene fra sin egen enkeltregel (A-F3)", () => {
  it("etter det HARDE taket gir en hemmelighetsanomali og et tenant-escape-forsøk likevel deny_scope_mismatch, elevate_risk og session_review (i tillegg til flom-intensjonene): dreper «undertrykt hendelse gir ikke sine egne intensjoner»", async () => {
    const t = await freshTenant();
    const FLOOD = { per_action_cap: 10, tenant_cap: 20, high_reserve: 0, critical_reserve: 5 }; // NF-5: høy-reserven er 0 her (hardt tak 25); høy-reserven testes i wpmc13a-recorder (NF-5) og wpmc13a-flood
    const rec = make(new FakeSink(), { flood: FLOOD });
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(evt(t, { action: "class_d.deny" }))).status).toBe("recorded");
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(evt(t, { action: "org.switch", reason: "unusual_frequency", source: "org_session", actor: { kind: "person", ref: `p-gap${i}` } }))).status).toBe("recorded");
    for (let i = 0; i < 5; i += 1) expect(recorded(await rec.record(recovery(t))).status, `reserve ${i}`).toBe("recorded"); // kritisk bruker reserven (20 + 5 = det harde taket)
    const anomaly = recorded(await rec.record(evt(t, { action: "secret.resolution_anomaly", reason: "secret_unavailable", source: "secret_resolver", risk: "high" })));
    expect(anomaly).toMatchObject({ status: "flooded", suppressed: "hard_cap" });
    expect(anomaly.intents).toEqual(expect.arrayContaining(["deny_scope_mismatch", "notify_owner", "notify_security_channel", "preserve_evidence"]));
    const escape = recorded(await rec.record(evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" })));
    expect(escape).toMatchObject({ status: "flooded", suppressed: "hard_cap" });
    expect(escape.intents).toEqual(expect.arrayContaining(["elevate_risk", "session_review", "notify_owner", "notify_security_channel", "preserve_evidence"]));
    // et hendelse uten egen enkeltregel (klasse D) gir kun flom-intensjonene
    const plain = recorded(await rec.record(evt(t, { action: "class_d.deny" })));
    expect(plain.status).toBe("flooded");
    expect(plain.intents).not.toContain("deny_scope_mismatch");
    expect(plain.intents).not.toContain("elevate_risk");
  });
});
