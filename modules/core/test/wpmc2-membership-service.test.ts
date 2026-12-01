import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MembershipService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 K4: `MembershipService` - endring av medlemskap (status, typede roller, grenser, gyldighet) med pure validering, epoke fra databasevakten, audit per endring og en invariant mot å miste siste brukbare eier.
 *  A. status: hele den lovlige kjeden med riktig epoke etter hvert skritt; avslag endrer ingenting og revideres.
 *  B. roller: kun Day-1-aktiverte, kanonisk rekkefølge, no-op endrer ikke epoken, legacy `role` er urørt.
 *  C. grenser og gyldighet.
 *  D. invarianten «aldri uten en brukbar eier»: gjelder status, roller og vindu; to samtidige fjerninger kan ikke begge lykkes.
 *  E. runtime-rollen har ingen vei (ingen UPDATE-grant): admin-/CLI-bane.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: MembershipService;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-ms-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_ms LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_ms");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_ms", password: "pw2" });
  svc = new MembershipService(admin);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const ACTOR = "p-mc2-ms-actor";
interface Org { tenant: string; owner: string; member: string }
/** En tenant med to personer: en eier (typet) og et vanlig medlem. */
async function org(opts: { ownerRoles?: string; extraOwner?: boolean } = {}): Promise<Org & { owner2?: string }> {
  seq += 1;
  const tenant = `t-mc2-ms-${seq}`;
  const owner = `p-mc2-ms-owner-${seq}`;
  const member = `p-mc2-ms-member-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'o'), ($2, 'm'), ($3, 'a') ON CONFLICT DO NOTHING", [owner, member, ACTOR]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', $3::text[]), ($4, $2, 'member', '{}')", [owner, tenant, opts.ownerRoles ?? "{owner}", member]);
  if (opts.extraOwner) {
    const owner2 = `p-mc2-ms-owner2-${seq}`;
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'o2')", [owner2]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', '{owner}')", [owner2, tenant]);
    return { tenant, owner, member, owner2 };
  }
  return { tenant, owner, member };
}
const row = async (tenant: string, person: string): Promise<Record<string, unknown>> => (await admin.query("SELECT role, org_roles, status, status_reason, limits, valid_from, valid_to, membership_epoch FROM person_tenants WHERE tenant_id = $1 AND person_id = $2", [tenant, person])).rows[0];
const audits = async (tenant: string, type: string): Promise<Array<Record<string, unknown>>> => (await admin.query("SELECT type, decision, reason, person_id, session_id, device_id, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;
const base = (o: { tenant: string }, person: string) => ({ tenant_id: o.tenant, person_id: person, actor_person_id: ACTOR });

describe("A: status", () => {
  it("hele kjeden active -> suspended -> active -> revoked -> invited -> active: epoke +1 per skritt, årsak lagret, én audit-rad per skritt", async () => {
    const o = await org();
    const chain: Array<[string, number]> = [["suspended", 2], ["active", 3], ["revoked", 4], ["invited", 5], ["active", 6]];
    for (const [to, epoch] of chain) {
      const r = await svc.setStatus({ ...base(o, o.member), to, reason: `  ${to}-grunn  `, session_id: "s-ms", device_id: "d-ms" });
      expect(r, to).toMatchObject({ ok: true, membership_epoch: epoch, previous_epoch: epoch - 1, changed: true });
      expect(await row(o.tenant, o.member), to).toMatchObject({ status: to, status_reason: `${to}-grunn`, membership_epoch: String(epoch) });
    }
    const log = await audits(o.tenant, "membership.status_changed");
    expect(log.map((l) => l["reason"])).toEqual(["active>suspended", "suspended>active", "active>revoked", "revoked>invited", "invited>active"]);
    expect(log[0]).toMatchObject({ decision: "ALLOW", person_id: ACTOR, session_id: "s-ms", device_id: "d-ms", payload: { person_id: o.member, from: "active", to: "suspended", epoch_before: 1, epoch_after: 2 } });
    expect(JSON.stringify(log)).not.toContain("-grunn"); // årsakstekst ligger på raden, ikke i audit-payload
  });

  it("årsaken er eierens FRITEKST og skannes før den lagres (WP-SEC2 K7e): en hemmelighetslignende verdi ligger aldri rå i `status_reason`; ordinær tekst er uendret og revisjonen bærer ingen årsakstekst", async () => {
    const o = await org();
    const token = ["gh", "p_", "S".repeat(36)].join("");
    const r = await svc.setStatus({ ...base(o, o.member), to: "suspended", reason: `mistenkelig, token ${token} limt inn` });
    expect(r).toMatchObject({ ok: true, changed: true });
    const stored = (await row(o.tenant, o.member))["status_reason"] as string;
    expect(stored).not.toContain(token);
    expect(stored).toContain("mistenkelig");
    expect(stored).toMatch(/REDACTED/);
    expect(stored.length).toBeLessThanOrEqual(500);
    expect(JSON.stringify(await audits(o.tenant, "membership.status_changed"))).not.toContain(token);
  });

  it("avslag: ukjent person, ukjent status, samme status, ulovlig overgang, manglende/ugyldig årsak - ingen endring, epoken står, og en DENY-rad revideres", async () => {
    const o = await org();
    const out = await Promise.all([
      svc.setStatus({ ...base(o, "p-finnes-ikke"), to: "suspended", reason: "x" }),
      svc.setStatus({ ...base(o, o.member), to: "banan", reason: "x" }),
      svc.setStatus({ ...base(o, o.member), to: "active", reason: "x" }),
      svc.setStatus({ ...base(o, o.member), to: "invited", reason: "x" }),
      svc.setStatus({ ...base(o, o.member), to: "suspended", reason: "" }),
      svc.setStatus({ ...base(o, o.member), to: "suspended", reason: "x".repeat(501) }),
      svc.setStatus({ ...base(o, o.member), to: "suspended", reason: undefined })
    ]);
    expect(out).toEqual([
      { ok: false, code: "membership_not_found" }, { ok: false, code: "unknown_status" }, { ok: false, code: "same_status" }, { ok: false, code: "illegal_transition" },
      { ok: false, code: "reason_required" }, { ok: false, code: "reason_invalid" }, { ok: false, code: "reason_required" }
    ]);
    expect(await row(o.tenant, o.member)).toMatchObject({ status: "active", membership_epoch: "1", status_reason: null });
    const denied = await audits(o.tenant, "membership.change_denied");
    expect(denied.map((d) => d["reason"]).sort()).toEqual(["illegal_transition", "membership_not_found", "reason_invalid", "reason_required", "reason_required", "same_status", "unknown_status"]);
    for (const d of denied) expect(d).toMatchObject({ decision: "DENY", person_id: ACTOR });
  });

  it("en person i en ANNEN tenant kan ikke endres via denne tenanten (medlemskapet slås opp per (tenant, person))", async () => {
    const a = await org();
    const b = await org();
    expect(await svc.setStatus({ ...base(a, b.member), to: "suspended", reason: "x" })).toEqual({ ok: false, code: "membership_not_found" });
    expect(await row(b.tenant, b.member)).toMatchObject({ status: "active", membership_epoch: "1" });
  });

  it("en ukjent aktør (finnes ikke i people) gir actor_invalid uten å endre noe", async () => {
    const o = await org();
    expect(await svc.setStatus({ ...base(o, o.member), actor_person_id: "p-finnes-ikke", to: "suspended", reason: "x" })).toEqual({ ok: false, code: "actor_invalid" });
    expect(await row(o.tenant, o.member)).toMatchObject({ status: "active", membership_epoch: "1" });
  });
});

describe("B: typede roller", () => {
  it("tildeling lagres i kanonisk rekkefølge, øker epoken én gang, og legacy-rollen røres ikke", async () => {
    const o = await org();
    const r = await svc.setRoles({ ...base(o, o.member), roles: ["system", "viewer_auditor"] });
    expect(r).toMatchObject({ ok: true, membership_epoch: 2, previous_epoch: 1, changed: true });
    expect(await row(o.tenant, o.member)).toMatchObject({ role: "member", org_roles: ["viewer_auditor", "system"], membership_epoch: "2" });
    expect((await audits(o.tenant, "membership.roles_changed"))[0]).toMatchObject({ decision: "ALLOW", reason: "roles_changed", payload: { person_id: o.member, from: [], to: ["viewer_auditor", "system"], epoch_before: 1, epoch_after: 2 } });
  });

  it("samme sett i en annen rekkefølge er en NO-OP: ingen endring, ingen ny epoke, ingen audit-rad", async () => {
    const o = await org();
    await svc.setRoles({ ...base(o, o.member), roles: ["viewer_auditor", "system"] });
    const again = await svc.setRoles({ ...base(o, o.member), roles: ["system", "viewer_auditor"] });
    expect(again).toMatchObject({ ok: true, membership_epoch: 2, previous_epoch: 2, changed: false });
    expect(await audits(o.tenant, "membership.roles_changed")).toHaveLength(1);
  });

  it("avslag: modellerte-men-ikke-aktiverte roller, ukjent, tom, duplikat og ikke-liste - ingen endring", async () => {
    const o = await org();
    const out = await Promise.all([
      svc.setRoles({ ...base(o, o.member), roles: ["finance"] }), svc.setRoles({ ...base(o, o.member), roles: ["superuser"] }), svc.setRoles({ ...base(o, o.member), roles: [] }),
      svc.setRoles({ ...base(o, o.member), roles: ["system", "system"] }), svc.setRoles({ ...base(o, o.member), roles: "owner" })
    ]);
    expect(out).toEqual([
      { ok: false, code: "role_not_activated" }, { ok: false, code: "role_unknown" }, { ok: false, code: "roles_empty" }, { ok: false, code: "role_duplicate" }, { ok: false, code: "roles_invalid" }
    ]);
    expect(await row(o.tenant, o.member)).toMatchObject({ org_roles: [], membership_epoch: "1" });
  });
});

describe("C: grenser og gyldighet", () => {
  it("limits: gyldig lagres (epoke +1), tomt objekt nullstiller, ugyldig avvises (limits_invalid)", async () => {
    const o = await org();
    expect(await svc.setLimits({ ...base(o, o.member), limits: { approval_limit_minor: 5000, approval_currency: "NOK" } })).toMatchObject({ ok: true, membership_epoch: 2 });
    expect(await row(o.tenant, o.member)).toMatchObject({ limits: { approval_limit_minor: 5000, approval_currency: "NOK" } });
    expect(await svc.setLimits({ ...base(o, o.member), limits: { approval_limit_minor: 5000, approval_currency: "NOK" } })).toMatchObject({ ok: true, changed: false, membership_epoch: 2 });
    expect(await svc.setLimits({ ...base(o, o.member), limits: {} })).toMatchObject({ ok: true, membership_epoch: 3 });
    expect(await row(o.tenant, o.member)).toMatchObject({ limits: {} });
    expect(await svc.setLimits({ ...base(o, o.member), limits: { approval_limit_minor: 1 } })).toEqual({ ok: false, code: "limits_invalid" });
    expect((await audits(o.tenant, "membership.limits_changed")).map((a) => (a["payload"] as { epoch_after: number }).epoch_after)).toEqual([2, 3]);
  });

  it("gyldighetsvindu: to > from, nuller (ubegrenset), ugyldig dato og omvendt vindu avvises, lik verdi er no-op", async () => {
    const o = await org();
    const from = new Date("2026-01-01T00:00:00.000Z");
    const to = new Date("2026-02-01T00:00:00.000Z");
    expect(await svc.setValidity({ ...base(o, o.member), valid_from: from, valid_to: to })).toMatchObject({ ok: true, membership_epoch: 2 });
    expect(await svc.setValidity({ ...base(o, o.member), valid_from: from, valid_to: to })).toMatchObject({ ok: true, changed: false, membership_epoch: 2 });
    expect(await svc.setValidity({ ...base(o, o.member), valid_from: to, valid_to: from })).toEqual({ ok: false, code: "validity_invalid" });
    expect(await svc.setValidity({ ...base(o, o.member), valid_from: from, valid_to: from })).toEqual({ ok: false, code: "validity_invalid" });
    expect(await svc.setValidity({ ...base(o, o.member), valid_from: new Date("invalid"), valid_to: null })).toEqual({ ok: false, code: "validity_invalid" });
    expect(await svc.setValidity({ ...base(o, o.member), valid_from: null, valid_to: null })).toMatchObject({ ok: true, membership_epoch: 3 });
    expect(await row(o.tenant, o.member)).toMatchObject({ valid_from: null, valid_to: null });
    expect((await audits(o.tenant, "membership.validity_changed"))[0]?.["payload"]).toMatchObject({ person_id: o.member, valid_from: from.toISOString(), valid_to: to.toISOString(), epoch_after: 2 });
  });
});

describe("D: aldri uten en brukbar eier", () => {
  it("den ENE eieren kan ikke suspenderes, tilbakekalles, miste eierrollen eller få utløpt vindu (last_active_owner); tilstanden er uendret", async () => {
    const o = await org();
    expect(await svc.setStatus({ ...base(o, o.owner), to: "suspended", reason: "x" })).toEqual({ ok: false, code: "last_active_owner" });
    expect(await svc.setStatus({ ...base(o, o.owner), to: "revoked", reason: "x" })).toEqual({ ok: false, code: "last_active_owner" });
    expect(await svc.setRoles({ ...base(o, o.owner), roles: ["viewer_auditor"] })).toEqual({ ok: false, code: "last_active_owner" });
    expect(await svc.setValidity({ ...base(o, o.owner), valid_from: null, valid_to: new Date(Date.now() - 3_600_000) })).toEqual({ ok: false, code: "last_active_owner" });
    expect(await svc.setValidity({ ...base(o, o.owner), valid_from: new Date(Date.now() + 3_600_000), valid_to: null })).toEqual({ ok: false, code: "last_active_owner" });
    expect(await row(o.tenant, o.owner)).toMatchObject({ status: "active", org_roles: ["owner"], valid_from: null, valid_to: null, membership_epoch: "1" });
    expect((await audits(o.tenant, "membership.change_denied")).map((a) => a["reason"])).toEqual(new Array(5).fill("last_active_owner"));
  });

  it("med en annen brukbar eier kan den første suspenderes - men da er den andre den siste", async () => {
    const o = await org({ extraOwner: true });
    expect(await svc.setStatus({ ...base(o, o.owner), to: "suspended", reason: "x" })).toMatchObject({ ok: true });
    expect(await svc.setStatus({ ...base(o, o.owner2 as string), to: "suspended", reason: "x" })).toEqual({ ok: false, code: "last_active_owner" });
    // gjenopprettes den første, kan den andre byttes
    expect(await svc.setStatus({ ...base(o, o.owner), to: "active", reason: "tilbake" })).toMatchObject({ ok: true });
    expect(await svc.setStatus({ ...base(o, o.owner2 as string), to: "suspended", reason: "x" })).toMatchObject({ ok: true });
  });

  it("en eier som ikke er brukbar fra før (suspendert) teller ikke som «siste»: et vanlig medlem kan endres fritt, og en ikke-eier berøres ikke av invarianten", async () => {
    const o = await org();
    expect(await svc.setStatus({ ...base(o, o.member), to: "suspended", reason: "x" })).toMatchObject({ ok: true });
    expect(await svc.setRoles({ ...base(o, o.member), roles: ["viewer_auditor"] })).toMatchObject({ ok: true });
    const none = await org({ ownerRoles: "{viewer_auditor}" }); // legacy-eier uten typet eierrolle: ingen brukbar eier fra før, så invarianten er ikke i spill
    expect(await svc.setStatus({ ...base(none, none.owner), to: "suspended", reason: "x" })).toMatchObject({ ok: true });
  });

  it("legacy-eier uten typede roller (role = 'owner', org_roles = {}) teller som eier", async () => {
    const o = await org({ ownerRoles: "{}" });
    expect(await svc.setStatus({ ...base(o, o.owner), to: "suspended", reason: "x" })).toEqual({ ok: false, code: "last_active_owner" });
  });

  it("to samtidige fjerninger av de to eierne: nøyaktig én lykkes, den andre får last_active_owner (radene låses i fast rekkefølge)", async () => {
    for (let i = 0; i < 3; i += 1) {
      const o = await org({ extraOwner: true });
      const [a, b] = await Promise.all([
        svc.setStatus({ ...base(o, o.owner), to: "suspended", reason: "a" }),
        svc.setStatus({ ...base(o, o.owner2 as string), to: "revoked", reason: "b" })
      ]);
      expect([a, b].map((r) => (r.ok ? "ok" : r.code)).sort()).toEqual(["last_active_owner", "ok"]);
      const usable = (await admin.query("SELECT count(*)::int AS n FROM person_tenants WHERE tenant_id = $1 AND status = 'active' AND role = 'owner'", [o.tenant])).rows[0] as { n: number };
      expect(usable.n).toBe(1);
    }
  });
});

describe("E: runtime-rollen", () => {
  it("tjenesten kjørt med app-rollen feiler med permission denied og endrer ingenting (MC-2: admin-/CLI-bane)", async () => {
    const o = await org();
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [ACTOR, o.tenant]); // aktøren er medlem (synlig under RLS), så det er grant-sjekken som stopper, ikke aktørsjekken
    const asApp = new MembershipService(app);
    await expect(asApp.setStatus({ ...base(o, o.member), to: "suspended", reason: "x" })).rejects.toThrow(/permission denied/);
    expect(await row(o.tenant, o.member)).toMatchObject({ status: "active", membership_epoch: "1" });
  });
});
