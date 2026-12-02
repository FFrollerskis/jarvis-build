import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_LIFECYCLE_STATES, orgLifecycleCapabilities } from "@jarvis/contracts";
import { OrgLifecycleService, createOrgWriteGate, createPool, readOrgLifecycleState, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 K5: org-livssyklusen som tjeneste (`OrgLifecycleService`) og skrive-porten (`createOrgWriteGate`) mot EKTE Postgres.
 *  A. hele den lovlige kjeden active -> ... -> deleted med krav per overgang; hver endring har nøyaktig én hendelsesrad og én audit-rad i SAMME transaksjon.
 *  B. avslag skriver ingen tilstandsendring og ingen hendelse, men en audit-rad (DENY); ukjent organisasjon/aktør; karensen BEREGNES (en oppgitt cooling_off_elapsed teller aldri).
 *  C. serialisering: to samtidige overganger vurderes etter hverandre mot den ferske tilstanden (FOR UPDATE).
 *  D. runtime-rollen kan ikke endre livssyklusen (ingen UPDATE-grant): admin-/CLI-bane i MC-2.
 *  E. skrive-porten: nekter nøyaktig der `writes_allowed` er usann, tillater uten profil, og feiler LUKKET når tilstanden ikke kan leses.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: OrgLifecycleService;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-lc-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_lc LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_lc");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_lc", password: "pw2" });
  svc = new OrgLifecycleService(admin);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const ACTOR = "p-mc2-lc-actor";
async function org(state = "active"): Promise<string> {
  seq += 1;
  const tenant = `t-mc2-lc-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Aktør') ON CONFLICT DO NOTHING", [ACTOR]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, state]);
  return tenant;
}
const stateOf = async (tenant: string): Promise<string> => ((await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [tenant])).rows[0] as { lifecycle_state: string }).lifecycle_state;
const events = async (tenant: string): Promise<Array<Record<string, unknown>>> => (await admin.query("SELECT from_state, to_state, actor_kind, actor_person_id, reason, evidence_ref, facts FROM org_lifecycle_events WHERE tenant_id = $1 ORDER BY occurred_at, event_id", [tenant])).rows;
const audits = async (tenant: string, type: string): Promise<Array<Record<string, unknown>>> => (await admin.query("SELECT type, decision, reason, person_id, session_id, device_id, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;
const go = (tenant: string, to: string, extra: Record<string, unknown> = {}) => svc.transition({ tenant_id: tenant, to, reason: "begrunnelse", actor_person_id: ACTOR, ...extra });
/**
 * Flytter tidspunktet for innmeldingen i gjeldende tilstand bakover (simulerer at tid er gått). Databasevakten tillater aldri å endre `lifecycle_changed_at` uten tilstandsendring (karensen kan ikke forkortes), så testen bruker
 * `replica`-modus (kun superbruker; alle triggere er av) - det samme en restore gjør.
 */
async function backdate(tenant: string, interval: string): Promise<void> {
  const c = await admin.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role = replica");
    await c.query(`UPDATE organizations SET lifecycle_changed_at = now() - interval '${interval}' WHERE tenant_id = $1`, [tenant]);
    await c.query("COMMIT");
  } catch (error) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

describe("A0: fritekst skannes før den lagres (WP-SEC2 K7e)", () => {
  it("en hemmelighetslignende verdi i `reason` og `evidence_ref` ligger aldri rå i hendelsesraden; ordinær tekst er uendret", async () => {
    const t = await org();
    const token = ["gh", "p_", "T".repeat(36)].join("");
    const r = await go(t, "suspended", { reason: `mistenkelig, token ${token} limt inn`, evidence_ref: `ticket/${token}` });
    expect(r).toMatchObject({ ok: true, to: "suspended" });
    const [ev] = await events(t);
    expect(String(ev?.["reason"])).not.toContain(token);
    expect(String(ev?.["reason"])).toContain("mistenkelig");
    expect(String(ev?.["reason"])).toMatch(/REDACTED/);
    expect(String(ev?.["evidence_ref"])).not.toContain(token);
    expect(String(ev?.["reason"]).length).toBeLessThanOrEqual(500);
    expect(String(ev?.["evidence_ref"]).length).toBeLessThanOrEqual(200);
  });
});

describe("A: den lovlige kjeden", () => {
  it("active -> suspended -> active: tilstand, hendelser (eier som aktør) og audit-rader stemmer; lifecycle_changed_at flyttes", async () => {
    const t = await org();
    const before = ((await admin.query("SELECT lifecycle_changed_at FROM organizations WHERE tenant_id = $1", [t])).rows[0] as { lifecycle_changed_at: Date }).lifecycle_changed_at;
    await new Promise((r) => setTimeout(r, 25));
    const suspended = await go(t, "suspended", { reason: "  mistenkelig aktivitet  ", session_id: "s-lc", device_id: "d-lc" });
    expect(suspended).toMatchObject({ ok: true, from: "active", to: "suspended", capabilities_after: { sessions_allowed: true, writes_allowed: false } });
    expect(await stateOf(t)).toBe("suspended");
    const changed = ((await admin.query("SELECT lifecycle_changed_at FROM organizations WHERE tenant_id = $1", [t])).rows[0] as { lifecycle_changed_at: Date }).lifecycle_changed_at;
    expect(changed.getTime()).toBeGreaterThan(before.getTime());
    const back = await go(t, "active", { reason: "avklart" });
    expect(back).toMatchObject({ ok: true, from: "suspended", to: "active", capabilities_after: { sessions_allowed: true, writes_allowed: true } });
    expect(await events(t)).toEqual([
      { from_state: "active", to_state: "suspended", actor_kind: "owner", actor_person_id: ACTOR, reason: "mistenkelig aktivitet", evidence_ref: null, facts: {} },
      { from_state: "suspended", to_state: "active", actor_kind: "owner", actor_person_id: ACTOR, reason: "avklart", evidence_ref: null, facts: {} }
    ]);
    const log = await audits(t, "org.lifecycle_changed");
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ decision: "ALLOW", reason: "active>suspended", person_id: ACTOR, session_id: "s-lc", device_id: "d-lc", payload: { from: "active", to: "suspended", event_id: expect.stringMatching(/^orgev-/) } });
    expect(log[1]).toMatchObject({ decision: "ALLOW", reason: "suspended>active", session_id: null, device_id: null });
    // hendelses-id-en i auditen er den samme som i hendelsesraden (sporbar begge veier)
    const ev = (await admin.query("SELECT event_id FROM org_lifecycle_events WHERE tenant_id = $1 AND to_state = 'suspended'", [t])).rows[0] as { event_id: string };
    expect((log[0]?.["payload"] as { event_id: string }).event_id).toBe(ev.event_id);
  });

  it("hele veien ut: offboarding (krever eierbekreftelse) -> archived (3 fakta) -> delete_pending (3 fakta) -> deleted (karens + evidens); faktaene lagres på hendelsen", async () => {
    const t = await org();
    expect(await go(t, "offboarding", { facts: { owner_confirmed: true } })).toMatchObject({ ok: true });
    expect(await go(t, "archived", { facts: { connections_revoked: true, export_handled: true, retention_evaluated: true } })).toMatchObject({ ok: true, capabilities_after: { sessions_allowed: false, writes_allowed: false } });
    expect(await go(t, "delete_pending", { facts: { owner_confirmed: true, legal_hold_clear: true, retention_evaluated: true } })).toMatchObject({ ok: true });
    // for tidlig: karensen er ikke utløpt, og en oppgitt cooling_off_elapsed=true teller ALDRI (beregnes fra databasens tidspunkt for innmeldingen i delete_pending)
    const early = await go(t, "deleted", { facts: { owner_confirmed: true, legal_hold_clear: true, retention_evaluated: true, cooling_off_elapsed: true }, evidence_ref: "erasure-receipt-1" });
    expect(early).toEqual({ ok: false, code: "facts_missing", missing_facts: ["cooling_off_elapsed"] });
    expect(await stateOf(t)).toBe("delete_pending");
    // databasevakten (fiks-runde 1) avviser også «deleted» før karensen: tjenesten og triggeren er enige (en test i wpmc2-fix1-schema holder grensen i takt med kontrakten)
    await backdate(t, "31 days");
    const missingEvidence = await go(t, "deleted", { facts: { owner_confirmed: true, legal_hold_clear: true, retention_evaluated: true } });
    expect(missingEvidence).toEqual({ ok: false, code: "evidence_ref_required" });
    const done = await go(t, "deleted", { facts: { owner_confirmed: true, legal_hold_clear: true, retention_evaluated: true }, evidence_ref: "erasure-receipt-1" });
    expect(done).toMatchObject({ ok: true, from: "delete_pending", to: "deleted", capabilities_after: { sessions_allowed: false, writes_allowed: false } });
    expect(await stateOf(t)).toBe("deleted");
    const ev = await events(t);
    expect(ev.map((e) => `${e["from_state"]}>${e["to_state"]}`)).toEqual(["active>offboarding", "offboarding>archived", "archived>delete_pending", "delete_pending>deleted"]);
    expect(ev[1]?.["facts"]).toEqual({ connections_revoked: true, export_handled: true, retention_evaluated: true });
    expect(ev[3]).toMatchObject({ evidence_ref: "erasure-receipt-1", facts: { owner_confirmed: true, cooling_off_elapsed: true, legal_hold_clear: true, retention_evaluated: true } });
    // terminal: ingenting kommer ut av deleted
    for (const to of ORG_LIFECYCLE_STATES) expect(await go(t, to), to).toMatchObject({ ok: false, code: to === "deleted" ? "same_state" : "illegal_transition" });
  });

  it("tilbakeveier: offboarding -> suspended -> active og delete_pending -> archived -> suspended -> active virker (ingen direkte retur til active)", async () => {
    const t = await org();
    expect(await go(t, "offboarding", { facts: { owner_confirmed: true } })).toMatchObject({ ok: true });
    expect(await go(t, "active")).toMatchObject({ ok: false, code: "illegal_transition" });
    expect(await go(t, "suspended")).toMatchObject({ ok: true });
    expect(await go(t, "active")).toMatchObject({ ok: true });
    const u = await org("delete_pending");
    expect(await go(u, "archived")).toMatchObject({ ok: true });
    expect(await go(u, "suspended")).toMatchObject({ ok: true });
    expect(await go(u, "active")).toMatchObject({ ok: true });
    expect(await stateOf(u)).toBe("active");
  });

  it("ukjente fakta-nøkler fra kalleren lagres aldri på hendelsen (kun de påkrevde og bekreftede)", async () => {
    const t = await org();
    await go(t, "offboarding", { facts: { owner_confirmed: true, hemmelig: "x", legal_hold_clear: true } });
    expect((await events(t))[0]?.["facts"]).toEqual({ owner_confirmed: true });
  });
});

describe("B: avslag", () => {
  it("ulovlig overgang, manglende årsak og manglende fakta: INGEN tilstandsendring og INGEN hendelse - men en DENY-rad i audit (uten årsakstekst)", async () => {
    const t = await org();
    expect(await go(t, "archived")).toEqual({ ok: false, code: "illegal_transition" });
    expect(await go(t, "suspended", { reason: "   " })).toEqual({ ok: false, code: "reason_required" });
    expect(await go(t, "offboarding")).toEqual({ ok: false, code: "facts_missing", missing_facts: ["owner_confirmed"] });
    expect(await go(t, "active")).toEqual({ ok: false, code: "same_state" });
    expect(await go(t, "banan")).toEqual({ ok: false, code: "unknown_state" });
    expect(await stateOf(t)).toBe("active");
    expect(await events(t)).toEqual([]);
    const denied = await audits(t, "org.lifecycle_denied");
    expect(denied.map((d) => d["reason"])).toEqual(["illegal_transition", "reason_required", "facts_missing", "same_state", "unknown_state"]);
    for (const d of denied) expect(d).toMatchObject({ decision: "DENY", person_id: ACTOR });
    expect(denied[2]?.["payload"]).toEqual({ from: "active", to: "offboarding", missing_facts: ["owner_confirmed"] });
    expect(denied[4]?.["payload"]).toEqual({ from: "active", to: "banan" });
    expect(JSON.stringify(denied)).not.toContain("begrunnelse");
  });

  it("ukjent organisasjon og en ukjent aktør gir egne koder; en for lang `to`-verdi avkortes i audit", async () => {
    expect(await go("t-finnes-ikke", "suspended")).toEqual({ ok: false, code: "org_not_found" });
    const t = await org();
    expect(await go(t, "suspended", { actor_person_id: "p-finnes-ikke" })).toEqual({ ok: false, code: "actor_invalid" });
    expect(await stateOf(t)).toBe("active");
    expect(await events(t)).toEqual([]);
    await go(t, "x".repeat(500));
    const payload = ((await audits(t, "org.lifecycle_denied"))[0]?.["payload"] as { to: string }).to;
    expect(payload.length).toBeLessThanOrEqual(40);
  });

  it("en tenant uten profil kan ikke endres (ingen profil å endre, ingen hendelse), og personlige tenants får aldri en profil av tjenesten", async () => {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mc2-lc-person', 'p', 'person')");
    expect(await go("t-mc2-lc-person", "suspended")).toEqual({ ok: false, code: "org_not_found" });
    expect((await admin.query("SELECT count(*)::int AS n FROM organizations WHERE tenant_id = 't-mc2-lc-person'")).rows[0]).toEqual({ n: 0 });
  });
});

describe("C: serialisering", () => {
  it("to samtidige active -> suspended: den ene lykkes, den andre vurderes mot den ferske tilstanden (same_state), og det finnes nøyaktig én hendelse", async () => {
    const t = await org();
    const [a, b] = await Promise.all([go(t, "suspended", { reason: "a" }), go(t, "suspended", { reason: "b" })]);
    const results = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
    expect(results).toEqual(["ok", "same_state"]);
    expect(await events(t)).toHaveLength(1);
    expect(await stateOf(t)).toBe("suspended");
  });

  it("to samtidige motstridende overganger (suspended og offboarding fra active): begge kan lykkes i rekkefølge, men aldri en ulovlig tilstand, og hver endring har en hendelse", async () => {
    const t = await org();
    const [a, b] = await Promise.all([go(t, "suspended"), go(t, "offboarding", { facts: { owner_confirmed: true } })]);
    expect([a, b].filter((r) => r.ok).length).toBeGreaterThanOrEqual(1);
    const ev = await events(t);
    expect(ev.length).toBe([a, b].filter((r) => r.ok).length);
    // kjeden følges via fra/til-tilstandene (ikke via tidsstempel: `occurred_at` er transaksjonens START, som ikke trenger å følge rekkefølgen radlåsen ga)
    let cursor = "active";
    const remaining = [...ev];
    while (remaining.length > 0) {
      const index = remaining.findIndex((e) => e["from_state"] === cursor);
      expect(index, `neste hendelse fra ${cursor}`).toBeGreaterThanOrEqual(0);
      cursor = (remaining.splice(index, 1)[0] as Record<string, unknown>)["to_state"] as string;
    }
    expect(await stateOf(t)).toBe(cursor);
  });
});

describe("D: runtime-rollen har ingen vei til å endre livssyklusen", () => {
  it("tjenesten kjørt med app-rollen feiler med permission denied og endrer ingenting (MC-2: admin-/CLI-bane; UPDATE-grant kommer med en rute)", async () => {
    const t = await org();
    const asApp = new OrgLifecycleService(app);
    await expect(asApp.transition({ tenant_id: t, to: "suspended", reason: "x", actor_person_id: ACTOR })).rejects.toThrow(/permission denied/);
    expect(await stateOf(t)).toBe("active");
    expect(await events(t)).toEqual([]);
  });
});

describe("E: skrive-porten", () => {
  it("nekter skriving nøyaktig for suspended/offboarding/archived/delete_pending/deleted og tillater active - mot de rene kapabilitetene", async () => {
    const gate = createOrgWriteGate(app);
    for (const state of ORG_LIFECYCLE_STATES) {
      const t = await org(state);
      const r = await gate(t);
      const writes = orgLifecycleCapabilities(state).writes_allowed;
      expect(r.denied, state).toBe(!writes);
      if (!writes) expect(r).toEqual({ denied: true, reason: `org_write_denied:${state}` });
    }
  });

  it("en tenant UTEN profil (personlig/ikke org-styrt) og en ukjent tenant nektes aldri", async () => {
    const gate = createOrgWriteGate(app);
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mc2-lc-noprofile', 'p', 'person') ON CONFLICT DO NOTHING");
    expect(await gate("t-mc2-lc-noprofile")).toEqual({ denied: false });
    expect(await gate("t-finnes-ikke")).toEqual({ denied: false });
  });

  it("porten leser under tenantens egen RLS-kontekst (en annen tenants tilstand påvirker den ikke) og følger tilstanden umiddelbart", async () => {
    const gate = createOrgWriteGate(app);
    const a = await org();
    const b = await org();
    expect(await gate(a)).toEqual({ denied: false });
    await go(b, "suspended");
    expect(await gate(a)).toEqual({ denied: false });
    expect(await gate(b)).toEqual({ denied: true, reason: "org_write_denied:suspended" });
    await go(b, "active");
    expect(await gate(b)).toEqual({ denied: false });
  });

  it("FEIL LUKKET: kan ikke tilstanden leses (tilkobling feiler), nektes skriving med en egen årsak (aldri «tillat alt»)", async () => {
    const broken = { connect: () => Promise.reject(new Error("db nede")) } as unknown as pg.Pool;
    expect(await createOrgWriteGate(broken)("t-hva-som-helst")).toEqual({ denied: true, reason: "org_write_gate_unavailable" });
  });

  it("readOrgLifecycleState: null uten profil, ellers tilstanden (under tenant-RLS)", async () => {
    const t = await org("suspended");
    expect(await withTenantTransaction(app, t, (c) => readOrgLifecycleState(c, t))).toBe("suspended");
    expect(await withTenantTransaction(app, "t-mc2-lc-noprofile", (c) => readOrgLifecycleState(c, "t-mc2-lc-noprofile"))).toBeNull();
    // en annen tenants profil er usynlig
    expect(await withTenantTransaction(app, "t-mc2-lc-noprofile", (c) => readOrgLifecycleState(c, t))).toBeNull();
  });
});
