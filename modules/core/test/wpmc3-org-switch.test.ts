import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_SWITCH_DENIAL_CODES, SESSION_GRANT_TTL_MS, type AuthStrength, type IdentityContext, type IdpHealthState, type StepUpBindingMode, type SwitchStepUpMode } from "@jarvis/contracts";
import {
  ContextBuilder, DeviceService, IdentityService, MessageStore, OrgSessionService, SessionGrantService, SessionService, createPool, fingerprintPem, grantIdFromToken, runMigrations, withTenantTransaction,
  type OrgSwitchOutcome, type VerifiedSessionGrant
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC3 K5/K6/K7: org-switch og medlemskapslisten mot EKTE Postgres (runtime-rolle, RLS).
 *  A. en bestått switch utstedte et NYTT grant for måltenanten (epoke-bundet, kappet til kildens utløp), nytt segment, revisjon på begge sider, kilde-grantet revokeres IKKE.
 *  B. hver avslagsgrunn (fast kode, ingenting skrevet i måltenanten, revisjon kun i kilden), og step-up-regelens bruk (ekstern, tier, passive, always).
 *  C. kontekstsegmentering: ingen historikk, ingen vedlegg og ingen oppgaver krysser org; kilde-sesjonen er urørt; én aktiv sesjon pr person pr organisasjon.
 *  D. `/me/memberships`-grunnlaget: kun brukbare medlemskap, kun eget, kun klientsikre felt.
 *  E. samtidighet, kjeder og replay.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;
const stepUpSatisfied = (identity: IdentityContext): boolean => identity.auth_strength === "signed";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3-sw-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc3_sw LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc3_sw");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc3_sw", password: "pw2" });
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

interface Org { tenant: string; kind: "business" | "person"; device: string; session: string }
interface Cast { person: string; pem: string; fingerprint: string; orgs: Org[] }

interface OrgOpts {
  kind?: "business" | "person";
  status?: string;
  validFrom?: string;
  validTo?: string;
  profile?: { relation?: "owner_controlled" | "external"; tier?: string | null; lifecycle?: string } | null;
  /** Rollene på medlemskapet (typede). */
  roles?: string[];
  /** Enhet i denne organisasjonen med SAMME nøkkel som personens kildeenhet (standard), en ANNEN nøkkel (`other`), tilbakekalt (`revoked`) eller ingen (`none`). */
  device?: "same" | "other" | "revoked" | "none";
  /** Enhetstype (WP-S1) satt ved opprettelsen (en senere endring er forbudt av en trigger). */
  deviceKind?: string;
  spaces?: string[];
}

async function addOrg(cast: Cast, opts: OrgOpts = {}): Promise<Org> {
  seq += 1;
  const tenant = `t-mc3-sw-${seq}`;
  const kind = opts.kind ?? "business";
  const device = `d-mc3-sw-${seq}`;
  const session = `sess-mc3-sw-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, $3)", [tenant, `Org ${seq}`, kind]);
  const status = opts.status ?? "active";
  const reason = status === "suspended" || status === "revoked" ? "'test'" : "NULL";
  await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, role, status, status_reason, valid_from, valid_to) VALUES ($1, $2, 'member', $3, ${reason}, ${opts.validFrom ?? "NULL"}, ${opts.validTo ?? "NULL"})`, [cast.person, tenant, status]);
  if (opts.roles !== undefined) await admin.query("UPDATE person_tenants SET org_roles = $3 WHERE person_id = $1 AND tenant_id = $2", [cast.person, tenant, opts.roles]);
  for (const space of opts.spaces ?? [kind === "business" ? "business" : "personal"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
  }
  const deviceMode = opts.device ?? "same";
  if (deviceMode !== "none") {
    const pem = deviceMode === "other" ? pemOf(generateKeyPairSync("ed25519")) : cast.pem;
    const kindColumns = opts.deviceKind === undefined ? "" : ", device_kind, device_kind_source";
    const kindValues = opts.deviceKind === undefined ? "" : ", $5, 'trusted_provisioning'";
    await admin.query(`INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, revoked_at${kindColumns}) VALUES ($1, $2, $3, 'web', $4, ${deviceMode === "revoked" ? "now()" : "NULL"}${kindValues})`, [device, tenant, cast.person, pem, ...(opts.deviceKind === undefined ? [] : [opts.deviceKind])]);
  }
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [session, tenant, cast.person, device]);
  if (opts.profile !== null && opts.profile !== undefined) {
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, security_tier, lifecycle_state) VALUES ($1, $2, $2, $3, $4, $5)", [`org-${tenant}`, tenant, opts.profile.relation ?? "owner_controlled", opts.profile.tier ?? null, opts.profile.lifecycle ?? "active"]);
  }
  const org: Org = { tenant, kind, device, session };
  cast.orgs.push(org);
  return org;
}

async function newCast(): Promise<Cast> {
  seq += 1;
  const person = `p-mc3-sw-${seq}`;
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  const pem = pemOf(generateKeyPairSync("ed25519"));
  return { person, pem, fingerprint: fingerprintPem(pem), orgs: [] };
}

interface Services { grants: SessionGrantService; sessions: SessionService; devices: DeviceService; identity: IdentityService; orgs: OrgSessionService }
function services(opts: { idp?: IdpHealthState; mode?: SwitchStepUpMode; binding?: StepUpBindingMode } = {}): Services {
  const grants = new SessionGrantService(app, { orgSessions: true, ...(opts.idp !== undefined ? { idpHealth: { current: () => opts.idp as IdpHealthState } } : {}) });
  const sessions = new SessionService(app);
  const devices = new DeviceService(app);
  const identity = new IdentityService(app, { membershipV2: true });
  const orgs = new OrgSessionService({ pool: app, devices, sessions, identity, grants, switchStepUp: opts.mode ?? "default", channelBindingMode: opts.binding ?? "observe", stepUpSatisfied });
  return { grants, sessions, devices, identity, orgs };
}

/** Utsteder et kilde-grant i `source` (med den gitte styrken) og verifiserer det, så testene bruker nøyaktig det `resolveFromGrant` gir. */
async function sourceGrant(svc: Services, cast: Cast, source: Org, strength: AuthStrength = "signed", nowMs = Date.now()): Promise<{ token: string; identity: IdentityContext; grant: VerifiedSessionGrant }> {
  const space = source.kind === "business" ? "business" : "personal";
  const issued = await withTenantTransaction(app, source.tenant, (client) => svc.grants.issueOn(client, {
    tenant_id: source.tenant, person_id: cast.person, device_id: source.device, session_id: source.session, memory_space: space, channel: "web", auth_strength: strength, device_key_fingerprint: cast.fingerprint
  }, nowMs));
  const verified = await svc.grants.verify(issued.grant_token, nowMs);
  if (!verified.ok) throw new Error(`source_grant_invalid:${verified.reason}`);
  const identity = svc.identity.buildContext({ person_id: cast.person, tenant_id: source.tenant, memory_space: space, session_id: source.session, device_id: source.device, channel: "web", auth_strength: strength });
  return { token: issued.grant_token, identity, grant: verified.grant };
}

const count = async (sql: string, params: unknown[]): Promise<number> => (await admin.query(sql, params)).rows[0].n as number;
const auditRows = async (tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; session_id: string | null; device_id: string | null }>> =>
  (await admin.query("SELECT decision, reason, payload, person_id, session_id, device_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;

async function expectDenied(svc: Services, cast: Cast, source: Org, target: unknown, code: string, strength: AuthStrength = "signed", issuer: Services = svc): Promise<void> {
  const src = await sourceGrant(issuer, cast, source, strength);
  const targetTenant = typeof target === "string" ? target : "t-ukjent";
  // (Revisjonen av selve avslaget er i KILDE-tenanten; ved `same_tenant` er den også måltenanten, så den raden holdes utenfor tellingen.)
  const audit = (): Promise<number> => count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type <> 'session.org_switch_denied'", [targetTenant]);
  const before = { grants: await count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [targetTenant]), sessions: await count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [targetTenant]), audit: await audit() };
  const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: target });
  expect(outcome, code).toEqual({ ok: false, code });
  // INGENTING er skrevet i måltenanten (verken sesjon, grant eller revisjon: en utenforstående fyller aldri en annen organisasjons logg).
  expect(await count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [targetTenant])).toBe(before.grants);
  expect(await count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [targetTenant])).toBe(before.sessions);
  expect(await audit()).toBe(before.audit);
  // Revisjonen er i KILDE-tenanten, med fast kode og kun en tilfeldig referanse (`switch_ref`; aldri noe avledet av målet).
  const rows = await auditRows(source.tenant, "session.org_switch_denied");
  const last = rows.at(-1);
  expect(last).toMatchObject({ decision: "DENY", reason: code });
  expect(JSON.stringify(last)).not.toContain(targetTenant === "t-ukjent" ? "NOPE" : targetTenant);
  expect(String((last?.payload as Record<string, unknown>)["switch_ref"])).toMatch(/^[0-9a-f]{16}$/);
  expect("target_ref" in (last?.payload as Record<string, unknown>)).toBe(false);
  // kilde-grantet er urørt
  expect((await svc.grants.verify(src.token)).ok).toBe(true);
}

describe("A: en bestått switch", () => {
  it("utsteder et NYTT grant for måltenanten, epoke-bundet og kappet til kildens utløp; kilde-grantet revokeres IKKE; nytt segment; revisjon på begge sider", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    const oldSegment = b.session; // personens eksisterende aktive sesjon i B
    const now = Date.now();
    const src = await sourceGrant(svc, cast, a, "active", now - 5 * 60_000);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant }, now);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    // det nye grantet: måltenant, måltenantens enhet, standard-space, kildens styrke og kanal, kappet utløp
    expect(outcome.grant.tenant_id).toBe(b.tenant);
    expect(outcome.grant.device_id).toBe(b.device);
    expect(outcome.grant.memory_space).toBe("business");
    expect(outcome.grant.auth_strength).toBe("active");
    expect(outcome.grant.channel).toBe("web");
    expect(outcome.grant.person_id).toBe(cast.person);
    expect(outcome.grant.expires_at_ms).toBe(src.grant.expires_at_ms);
    expect(outcome.grant.expires_at_ms).toBeLessThan(now + SESSION_GRANT_TTL_MS);
    expect(outcome.step_up_required).toBe(false);
    expect(outcome.identity.tenant_id).toBe(b.tenant);
    expect("membership_epoch" in outcome.identity).toBe(false); // identiteten som returneres til klienten bærer aldri org-bindingen

    // raden i databasen: epoken til MÅLET (ikke kilden), policy_version NULL
    const row = (await admin.query("SELECT tenant_id, membership_epoch, policy_version, session_id, revoked_at FROM session_grants WHERE grant_id = $1", [grantIdFromToken(outcome.grant.grant_token)])).rows[0];
    expect(row.tenant_id).toBe(b.tenant);
    expect(row.membership_epoch).toBe("1");
    expect(row.policy_version).toBeNull();
    expect(row.revoked_at).toBeNull();

    // grantet virker: verify ok, med epoken
    const verified = await svc.grants.verify(outcome.grant.grant_token, now);
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.grant.membership_epoch).toBe(1);

    // kilde-grantet er IKKE revokert og kilde-sesjonen urørt
    expect((await svc.grants.verify(src.token, now)).ok).toBe(true);
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [a.session])).rows[0].status).toBe("active");

    // nytt segment i måltenanten: den gamle sesjonen er lukket, én ny aktiv
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [oldSegment])).rows[0].status).toBe("closed");
    expect(outcome.session_id).not.toBe(oldSegment);
    expect((await admin.query("SELECT status FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [b.tenant, cast.person])).rows.map((r) => r.status).length).toBe(1);

    // revisjon: BEGGE sider, ingen token/grant-id/PII
    const inRow = (await auditRows(b.tenant, "session.org_switch"))[0];
    const outRow = (await auditRows(a.tenant, "session.org_switch")).at(-1);
    expect(inRow).toMatchObject({ decision: "ALLOW", payload: { direction: "in", channel: "web", memory_space: "business", new_segment: true, step_up_required: false } });
    expect(outRow).toMatchObject({ decision: "ALLOW", payload: { direction: "out", channel: "web", memory_space: "business", new_segment: true, step_up_required: false } });
    expect(inRow?.session_id).toBe(outcome.session_id);
    expect(outRow?.session_id).toBe(a.session);
    for (const text of [JSON.stringify(inRow), JSON.stringify(outRow)]) {
      expect(text).not.toContain(outcome.grant.grant_token);
      expect(text).not.toContain(src.token);
      expect(text).not.toContain(grantIdFromToken(outcome.grant.grant_token));
      expect(text).not.toContain(cast.fingerprint);
    }
    expect(JSON.stringify(inRow)).not.toContain(a.tenant);
    expect(JSON.stringify(outRow)).not.toContain(b.tenant);
    expect(String((inRow?.payload as Record<string, unknown>)["switch_ref"])).toMatch(/^[0-9a-f]{16}$/);
    expect("counterpart_ref" in (inRow?.payload as Record<string, unknown>)).toBe(false);
    // utstedelsesraden i måltenanten bærer opphavet
    const issuedRow = (await auditRows(b.tenant, "session.org_grant_issued")).at(-1);
    expect(issuedRow?.payload).toMatchObject({ origin: "org_switch", membership_epoch: 1 });
  });

  it("måltenantens standard-space følger tenant-typen og overføres aldri fra kilden (personlig tenant -> personal)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast, { spaces: ["business", "health"] });
    const p = await addOrg(cast, { kind: "person", spaces: ["personal", "health"] });
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: p.tenant });
    expect(outcome.ok && outcome.grant.memory_space).toBe("personal");
  });

  it("eierens egen organisasjon uten tier: `active` er nok (ingen kunstig sperre); `passive` trenger step-up", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { profile: { relation: "owner_controlled", tier: null } });
    const active = await sourceGrant(svc, cast, a, "active");
    expect((await svc.orgs.switchOrg({ identity: active.identity, grant: active.grant, target_tenant_id: b.tenant })).ok).toBe(true);
    await expectDenied(svc, cast, a, b.tenant, "step_up_required", "passive");
  });

  it("step-up-regelen: ekstern organisasjon og organisasjon med tier krever signert økt; mode `always` krever det for HVER switch", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const external = await addOrg(cast, { profile: { relation: "external" } });
    const tiered = await addOrg(cast, { profile: { relation: "owner_controlled", tier: "high" } });
    const own = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    // active (ikke signert) nektes mot ekstern og tier
    await expectDenied(svc, cast, a, external.tenant, "step_up_required", "active");
    await expectDenied(svc, cast, a, tiered.tenant, "step_up_required", "active");
    // signed passerer, og svaret sier at step-up var påkrevd
    const signed = await sourceGrant(svc, cast, a, "signed");
    const ext = await svc.orgs.switchOrg({ identity: signed.identity, grant: signed.grant, target_tenant_id: external.tenant });
    expect(ext.ok && ext.step_up_required).toBe(true);
    const tier = await svc.orgs.switchOrg({ identity: signed.identity, grant: signed.grant, target_tenant_id: tiered.tenant });
    expect(tier.ok && tier.step_up_required).toBe(true);
    // `always`: også mot eierens egen org
    const strict = services({ mode: "always" });
    await expectDenied(strict, cast, a, own.tenant, "step_up_required", "active");
    const strictOk = await sourceGrant(strict, cast, a, "signed");
    expect((await strict.orgs.switchOrg({ identity: strictOk.identity, grant: strictOk.grant, target_tenant_id: own.tenant })).ok).toBe(true);
  });

  it("step-up avgjøres av injisert kontroll: kaster den, eller mangler den, regnes det IKKE som oppfylt (fail closed)", async () => {
    const cast = await newCast();
    const a = await addOrg(cast);
    const external = await addOrg(cast, { profile: { relation: "external" } });
    for (const check of [undefined, () => { throw new Error("feil"); }, () => false]) {
      const base = services();
      const orgs = new OrgSessionService({ pool: app, devices: base.devices, sessions: base.sessions, identity: base.identity, grants: base.grants, ...(check === undefined ? {} : { stepUpSatisfied: check as (identity: IdentityContext) => boolean }) });
      const src = await sourceGrant(base, cast, a, "signed");
      expect(await orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: external.tenant })).toEqual({ ok: false, code: "step_up_required" });
    }
  });
});

describe("B: avslag (fast kode, ingenting i måltenanten, revisjon i kilden)", () => {
  it("samme tenant", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    await expectDenied(svc, cast, a, a.tenant, "same_tenant");
  });

  it.each([[undefined], [null], [""], [42], [{}], [["x"]], ["x".repeat(129)]])("ugyldig måltenant %j gir target_membership_missing (ingen databasetilgang mot en tenant)", async (target) => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: target })).toEqual({ ok: false, code: "target_membership_missing" });
    expect((await auditRows(a.tenant, "session.org_switch_denied")).at(-1)).toMatchObject({ reason: "target_membership_missing" });
  });

  it("måltenanten finnes ikke, eller personen er ikke medlem (samme kode: ingen orakel for andre organisasjoners eksistens)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const other = await newCast();
    const foreign = await addOrg(other); // en annen persons organisasjon
    await expectDenied(svc, cast, a, "t-finnes-ikke", "target_membership_missing");
    await expectDenied(svc, cast, a, foreign.tenant, "target_membership_missing");
  });

  it.each([["invited"], ["suspended"], ["revoked"]])("medlemskap %s i måltenanten", async (status) => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { status });
    await expectDenied(svc, cast, a, b.tenant, "target_membership_unusable");
  });

  it("medlemskap utenfor vinduet (ikke startet / utløpt)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    await expectDenied(svc, cast, a, (await addOrg(cast, { validFrom: "now() + interval '1 day'" })).tenant, "target_membership_unusable");
    await expectDenied(svc, cast, a, (await addOrg(cast, { validFrom: "now() - interval '2 days'", validTo: "now() - interval '1 day'" })).tenant, "target_membership_unusable");
  });

  it.each([["archived"], ["delete_pending"], ["deleted"]])("organisasjon i %s tar ikke imot sesjoner", async (lifecycle) => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { profile: { lifecycle } });
    await expectDenied(svc, cast, a, b.tenant, "target_org_not_active");
  });

  it.each([["suspended"], ["offboarding"]])("organisasjon i %s: switch er lov (kun lesing; MC-2-skriveporten gjelder uendret)", async (lifecycle) => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { profile: { lifecycle } });
    const src = await sourceGrant(svc, cast, a);
    expect((await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).ok).toBe(true);
  });

  it("IdP degradert: ingen nye høyrisiko-sesjoner (signed) via switch; en `active` kilde slipper gjennom (lavrisiko)", async () => {
    for (const idp of ["degraded_short", "degraded_long"] as const) {
      const svc = services({ idp });
      const cast = await newCast();
      const a = await addOrg(cast);
      const b = await addOrg(cast);
      // kilde-grantet utstedes av en FRISK tjeneste (under en degradert IdP utstedes ingen nye signed-sesjoner), switchen kjører under den degraderte
      await expectDenied(svc, cast, a, b.tenant, "idp_degraded", "signed", services());
    }
    const healthy = services();
    const degraded = services({ idp: "degraded_long" });
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(healthy, cast, a, "active");
    const outcome = await degraded.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
  });

  it("måltenanten har ingen enhet med SAMME nøkkel (ingen enhet, annen nøkkel, tilbakekalt): target_device_not_enrolled", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    for (const device of ["none", "other", "revoked"] as const) {
      const b = await addOrg(cast, { device });
      await expectDenied(svc, cast, a, b.tenant, "target_device_not_enrolled");
    }
  });

  it("nøkkelen roteres i måltenanten mellom kilde-grantet og switchen: nektes (avtrykket sammenlignes på nytt, D-131b)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    await admin.query("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1", [b.device, pemOf(generateKeyPairSync("ed25519"))]);
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "target_device_not_enrolled" });
  });

  it("måltenantens standard-space finnes ikke: target_authorization_failed", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { spaces: ["project"] });
    await expectDenied(svc, cast, a, b.tenant, "target_authorization_failed");
  });

  it("kilde-grantet er utløpt: source_grant_expired (en switch kan ikke gjenopplive et dødt bevis)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant }, src.grant.expires_at_ms + 1);
    expect(outcome).toEqual({ ok: false, code: "source_grant_expired" });
  });

  it("medlemskapet i måltenanten endres MELLOM kontrollen og utstedelsen er dekket av verify: et grant utstedt rett før en endring dør (se D)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [cast.person, b.tenant]);
    expect(await svc.grants.verify(outcome.grant.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("alle elleve avslagskoder er dekket av en test (inventar mot kontrakten; `policy_version_unavailable` dekkes i `wpmc3-fix1-switch-audit`, `company_locked` (WP-MC4b) i `wpmc4b-company-lock`)", () => {
    const covered = ["same_tenant", "target_membership_missing", "target_membership_unusable", "target_org_not_active", "step_up_required", "idp_degraded", "target_device_not_enrolled", "target_authorization_failed", "source_grant_expired", "policy_version_unavailable", "company_locked"];
    expect([...ORG_SWITCH_DENIAL_CODES].sort()).toEqual([...covered].sort());
  });

  it("enforce: kanalen må høre til måltenantens enhetstype (device_kind) - ellers target_authorization_failed", async () => {
    const svc = services({ binding: "enforce" });
    const cast = await newCast();
    // `devices.device_kind` settes ved opprettelsen (en senere endring er forbudt av en trigger): en nettleser tillater kanalen `web`, en klokke gjør det ikke.
    const a = await addOrg(cast, { deviceKind: "web_browser" });
    const ok = await addOrg(cast, { deviceKind: "web_browser" });
    const bad = await addOrg(cast, { deviceKind: "watch" });
    const src = await sourceGrant(svc, cast, a);
    expect((await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: ok.tenant })).ok).toBe(true);
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: bad.tenant })).toEqual({ ok: false, code: "target_authorization_failed" });
  });
});

describe("C: kontekstsegmentering (D-MC-19, §9.4)", () => {
  it("historikk fra kilde-org kan ikke leses eller trekkes inn via det nye grantet; ContextBuilder for måltenanten ser kun måltenantens data", async () => {
    const svc = services();
    const messages = new MessageStore(app);
    const context = new ContextBuilder(app);
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    await messages.save(src.identity, "user", "hemmelig kilde-melding");
    await withTenantTransaction(app, a.tenant, (client) => client.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1, $2, $3, 'kilde-oppgave', 'running', '{}'::jsonb)", [`task-${a.tenant}`, a.tenant, cast.person]));
    // eksisterende historikk i måltenanten (personens egen tidligere samtale der) følger heller ikke med inn i det NYE segmentet
    const bIdentityOld = svc.identity.buildContext({ person_id: cast.person, tenant_id: b.tenant, memory_space: "business", session_id: b.session, device_id: b.device, channel: "web", auth_strength: "signed" });
    await messages.save(bIdentityOld, "user", "gammel melding i mål");

    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const built = await context.build(outcome.identity);
    expect(built.history).toEqual([]);
    expect(built.open_tasks).toEqual([]);
    // selv med en FALSK identitet (måltenant + kilde-sesjonens id) gir RLS ingenting
    const forged = { ...outcome.identity, session_id: a.session };
    expect(await messages.history(forged)).toEqual([]);
    expect((await context.build(forged)).open_tasks).toEqual([]);
    // og motsatt: kilden ser fortsatt sin egen historikk, men ikke måltenantens
    expect((await messages.history(src.identity)).map((m) => m.content)).toEqual(["hemmelig kilde-melding"]);
    expect(await messages.history({ ...src.identity, session_id: outcome.session_id })).toEqual([]);
    // en melding lagret under det nye grantet havner i måltenanten og i det nye segmentet
    await messages.save(outcome.identity, "user", "ny melding i mål");
    expect((await context.build(outcome.identity)).history.map((m) => m.content)).toEqual(["ny melding i mål"]);
    expect(await count("SELECT count(*)::int AS n FROM messages WHERE tenant_id = $1 AND content = 'ny melding i mål'", [b.tenant])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM messages WHERE tenant_id = $1 AND content = 'ny melding i mål'", [a.tenant])).toBe(0);
  });

  it("en pågående jobb (task) i kilde-org påvirkes ikke av en switch: samme tenant, samme status, ingen rad rørt", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const taskId = `task-keep-${a.tenant}`;
    await withTenantTransaction(app, a.tenant, (client) => client.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1, $2, $3, 'kjørende', 'running', '{}'::jsonb)", [taskId, a.tenant, cast.person]));
    const snapshot = async () => (await admin.query("SELECT tenant_id, status, owner_person_id, goal, contract FROM tasks WHERE task_id = $1", [taskId])).rows[0];
    const before = await snapshot();
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(await count("SELECT count(*)::int AS n FROM tasks WHERE tenant_id = $1", [b.tenant])).toBe(0);
  });

  it("vedlegg/artefakter: artefakter er task-bundet og tenant-RLS: en artefakt i kilde-org er usynlig under måltenant-identiteten (PARTIAL: ingen opplastingslager finnes å revalidere)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const taskId = `task-art-${a.tenant}`;
    await withTenantTransaction(app, a.tenant, async (client) => {
      await client.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1, $2, $3, 'g', 'completed', '{}'::jsonb)", [taskId, a.tenant, cast.person]);
      await client.query("INSERT INTO artifacts (artifact_id, task_id, tenant_id, kind, name, content) VALUES ($1, $2, $3, 'note', 'n', 'innhold')", [`art-${a.tenant}`, taskId, a.tenant]);
    });
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
    const seenFromTarget = await withTenantTransaction(app, b.tenant, (client) => client.query("SELECT artifact_id FROM artifacts WHERE artifact_id = $1", [`art-${a.tenant}`]));
    expect(seenFromTarget.rowCount).toBe(0);
    const seenFromSource = await withTenantTransaction(app, a.tenant, (client) => client.query("SELECT artifact_id FROM artifacts WHERE artifact_id = $1", [`art-${a.tenant}`]));
    expect(seenFromSource.rowCount).toBe(1);
  });

  it("«én aktiv sesjon pr person» er allerede pr ORGANISASJON (063: (tenant_id, person_id) WHERE active): aktive sesjoner i to organisasjoner sameksisterer, og to i SAMME organisasjon er umulig", async () => {
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    expect(await count("SELECT count(*)::int AS n FROM sessions WHERE person_id = $1 AND status = 'active'", [cast.person])).toBe(2);
    await expect(admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ('sess-dup-" + a.tenant + "', $1, $2, 'web', $3)", [a.tenant, cast.person, a.device])).rejects.toMatchObject({ code: "23505" });
    const def = (await admin.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'sessions_one_active_per_person_idx'")).rows[0].indexdef as string;
    expect(def).toMatch(/UNIQUE INDEX sessions_one_active_per_person_idx ON public\.sessions USING btree \(tenant_id, person_id\) WHERE \(status = 'active'::text\)/);
    void b;
  });

  it("en ny switch til samme måltenant lukker forrige segment og starter et nytt: alltid nøyaktig én aktiv sesjon i måltenanten, og begge grants gjelder fortsatt", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    const first = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    const second = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.session_id).not.toBe(second.session_id);
    const active = (await admin.query("SELECT session_id FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [b.tenant, cast.person])).rows.map((r) => r.session_id);
    expect(active).toEqual([second.session_id]);
    expect((await svc.grants.verify(first.grant.grant_token)).ok && (await svc.grants.verify(second.grant.grant_token)).ok).toBe(true);
  });

  it("en jobb kan ikke startes under en annen tenant enn grantets: grantet bærer KUN sin tenant (identiteten kommer fra grantet, aldri fra kroppen)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const verifiedB = await svc.grants.verify(outcome.grant.grant_token);
    expect(verifiedB.ok && verifiedB.grant.tenant_id).toBe(b.tenant);
    const verifiedA = await svc.grants.verify(src.token);
    expect(verifiedA.ok && verifiedA.grant.tenant_id).toBe(a.tenant);
  });
});

describe("D: medlemskapslisten (K7)", () => {
  it("lister KUN brukbare medlemskap i organisasjoner som tar imot sesjoner; revoked/suspended/invited/utløpt/arkivert vises ikke", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast, { roles: ["owner"], profile: { relation: "owner_controlled" } });
    const ok = await addOrg(cast, { profile: { relation: "external" }, roles: ["viewer_auditor"] });
    const personal = await addOrg(cast, { kind: "person" });
    await addOrg(cast, { status: "revoked" });
    await addOrg(cast, { status: "suspended" });
    await addOrg(cast, { status: "invited" });
    await addOrg(cast, { validFrom: "now() - interval '2 days'", validTo: "now() - interval '1 day'" });
    await addOrg(cast, { profile: { lifecycle: "archived" } });
    await addOrg(cast, { profile: { lifecycle: "delete_pending" } });
    const suspendedOrg = await addOrg(cast, { profile: { lifecycle: "suspended" } });
    const src = await sourceGrant(svc, cast, a, "active");
    const list = await svc.orgs.listMemberships(src.identity);
    expect(list.map((m) => m.tenant_id).sort()).toEqual([a.tenant, ok.tenant, personal.tenant, suspendedOrg.tenant].sort());
    const byTenant = new Map(list.map((m) => [m.tenant_id, m] as const));
    expect(byTenant.get(a.tenant)).toEqual({ tenant_id: a.tenant, display_name: expect.stringMatching(/^Org \d+$/), relation: "owner_controlled", roles: ["owner"], requires_step_up: false, org_state: "active", current: true });
    expect(byTenant.get(ok.tenant)).toMatchObject({ relation: "external", roles: ["viewer_auditor"], requires_step_up: true, org_state: "active", current: false });
    expect(byTenant.get(personal.tenant)).toMatchObject({ relation: "owner_controlled", org_state: null, current: false });
    expect(byTenant.get(suspendedOrg.tenant)).toMatchObject({ org_state: "suspended" });
  });

  it("svaret har kun klientsikre felt: ingen limits, registreringsnummer, IdP-felt, andres medlemmer eller interne id-er", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    const b = await addOrg(cast, { profile: { relation: "external" } });
    const other = await newCast();
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [other.person, b.tenant]);
    await admin.query("UPDATE person_tenants SET limits = '{\"approval_limit_minor\": 12345, \"approval_currency\": \"NOK\"}'::jsonb WHERE person_id = $1 AND tenant_id = $2", [cast.person, b.tenant]);
    await admin.query("UPDATE organizations SET legal_name = 'Fiktivt Navn AS', jurisdiction = 'NO', registration_id = '123456789' WHERE tenant_id = $1", [b.tenant]);
    const src = await sourceGrant(svc, cast, a, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    for (const entry of list) expect(Object.keys(entry).sort()).toEqual(["current", "display_name", "org_state", "relation", "requires_step_up", "roles", "tenant_id"]);
    const text = JSON.stringify(list);
    for (const forbidden of ["12345", "Fiktivt", "123456789", other.person, cast.person, "org-" + b.tenant, "limits", "registration", "idp", "subject", "membership_epoch", "valid_to", "status"]) expect(text, forbidden).not.toContain(forbidden);
  });

  it("kun Day-1-rollene vises (owner/viewer_auditor/system): en rolle som er modellert men ikke aktivert (finance) lekker aldri ut, og en tom typet liste gir kun eldre `owner`-rolle som typet owner", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner', 'finance', 'system'] WHERE person_id = $1 AND tenant_id = $2", [cast.person, a.tenant]);
    const legacy = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    await admin.query("UPDATE person_tenants SET role = 'owner' WHERE person_id = $1 AND tenant_id = $2", [cast.person, legacy.tenant]);
    const none = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    const src = await sourceGrant(svc, cast, a);
    const byTenant = new Map((await svc.orgs.listMemberships(src.identity)).map((m) => [m.tenant_id, m] as const));
    expect(byTenant.get(a.tenant)?.roles).toEqual(["owner", "system"]);
    expect(byTenant.get(legacy.tenant)?.roles).toEqual(["owner"]);
    expect(byTenant.get(none.tenant)?.roles).toEqual([]);
  });

  it("kun personens EGNE medlemskap: en annen persons organisasjoner vises ikke, og to personer i samme tenant ser hver sitt", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const stranger = await newCast();
    const hers = await addOrg(stranger);
    const strangerList = await svc.orgs.listMemberships({ ...(await sourceGrant(svc, cast, a)).identity, person_id: stranger.person });
    expect(strangerList.map((m) => m.tenant_id)).toEqual([hers.tenant]);
    const mine = await svc.orgs.listMemberships((await sourceGrant(svc, cast, a)).identity);
    expect(mine.map((m) => m.tenant_id)).toEqual([a.tenant]);
  });

  it("«membership drift»: en IdP-rolle/org-claim uten Jarvis-medlemskap gir ingenting (listen leser kun person_tenants)", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const idp = await newCast();
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mc3-drift', 'Drift', 'business')");
    const src = await sourceGrant(svc, cast, a);
    expect((await svc.orgs.listMemberships(src.identity)).map((m) => m.tenant_id)).toEqual([a.tenant]);
    void idp;
  });

  it("requires_step_up følger step-up-funksjonen for kilde-grantets styrke og modus (passive: alle krever; always: alle krever)", async () => {
    const cast = await newCast();
    const svc = services();
    const a = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    const own = await addOrg(cast, { profile: { relation: "owner_controlled" } });
    const passive = (await svc.orgs.listMemberships({ ...(await sourceGrant(svc, cast, a, "signed")).identity, auth_strength: "passive" })).filter((m) => m.tenant_id === own.tenant);
    expect(passive[0]?.requires_step_up).toBe(true);
    const strict = services({ mode: "always" });
    expect((await strict.orgs.listMemberships((await sourceGrant(strict, cast, a, "signed")).identity)).every((m) => m.requires_step_up)).toBe(true);
    expect((await svc.orgs.listMemberships((await sourceGrant(svc, cast, a, "active")).identity)).filter((m) => m.tenant_id === own.tenant)[0]?.requires_step_up).toBe(false);
  });
});

describe("E: kjeder, samtidighet og replay", () => {
  it("en switch-kjede kan ikke forlenge det første beviset: A -> B -> A -> B har alle utløp <= kildens, og etter kildens utløp virker ingen av dem", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const now = Date.now();
    const src = await sourceGrant(svc, cast, a, "signed", now - 10 * 60_000);
    const toB = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant }, now);
    expect(toB.ok).toBe(true);
    if (!toB.ok) return;
    const verifiedB = await svc.grants.verify(toB.grant.grant_token, now);
    expect(verifiedB.ok).toBe(true);
    if (!verifiedB.ok) return;
    // B -> A med grantet fra B: nytt grant i A, men kappet til det FØRSTE beviset (kilden)
    const backToA = await svc.orgs.switchOrg({ identity: toB.identity, grant: verifiedB.grant, target_tenant_id: a.tenant }, now);
    expect(backToA.ok).toBe(true);
    if (!backToA.ok) return;
    expect(backToA.grant.expires_at_ms).toBe(src.grant.expires_at_ms);
    const verifiedA2 = await svc.grants.verify(backToA.grant.grant_token, now);
    expect(verifiedA2.ok).toBe(true);
    if (!verifiedA2.ok) return;
    const toB2 = await svc.orgs.switchOrg({ identity: backToA.identity, grant: verifiedA2.grant, target_tenant_id: b.tenant }, now);
    expect(toB2.ok && toB2.grant.expires_at_ms).toBe(src.grant.expires_at_ms);
    // etter kildens utløp er HELE kjeden død, og en ny switch fra et utløpt grant nektes
    const after = src.grant.expires_at_ms + 1;
    for (const token of [src.token, toB.grant.grant_token, backToA.grant.grant_token]) expect(await svc.grants.verify(token, after)).toEqual({ ok: false, reason: "grant_expired" });
    expect(await svc.orgs.switchOrg({ identity: toB.identity, grant: verifiedB.grant, target_tenant_id: a.tenant }, after)).toEqual({ ok: false, code: "source_grant_expired" });
  });

  it("replay av et gammelt grant etter at medlemskapet er endret: grant_membership_changed, også for kilde-grantet og for avledede grants", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    const toB = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(toB.ok).toBe(true);
    if (!toB.ok) return;
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [cast.person, a.tenant]);
    expect(await svc.grants.verify(src.token)).toEqual({ ok: false, reason: "grant_membership_changed" });
    // B er upåvirket (annen tenant, annen epoke)
    expect((await svc.grants.verify(toB.grant.grant_token)).ok).toBe(true);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner'] WHERE person_id = $1 AND tenant_id = $2", [cast.person, b.tenant]);
    expect(await svc.grants.verify(toB.grant.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("to samtidige switcher til samme måltenant: begge lykkes (rådgivende lås per (tenant, person)), nøyaktig én aktiv sesjon gjenstår", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const src = await sourceGrant(svc, cast, a);
    const results: OrgSwitchOutcome[] = await Promise.all([1, 2, 3].map(() => svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [b.tenant, cast.person])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [b.tenant])).toBe(3);
  });

  it("en grant-tjeneste UTEN org-binding (flagget AV der) utsteder aldri via switch: alt rulles tilbake (fail closed)", async () => {
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const good = services();
    const src = await sourceGrant(good, cast, a);
    const unbound = new SessionGrantService(app);
    const orgs = new OrgSessionService({ pool: app, devices: good.devices, sessions: good.sessions, identity: good.identity, grants: unbound, stepUpSatisfied });
    const before = await count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [b.tenant]);
    await expect(orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).rejects.toThrow("org_sessions_not_enabled_on_grants");
    expect(await count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [b.tenant])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [b.tenant])).toBe(before);
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [b.session])).rows[0].status).toBe("active");
  });
});

describe("F: rekkefølge og valg av enhet (funnet av mutantkjøringen)", () => {
  const spare = async (cast: Cast, org: Org, suffix: string, pem: string = cast.pem): Promise<string> => {
    const id = `${org.device}-${suffix}`;
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, org.tenant, cast.person, pem]);
    return id;
  };

  it("et utløpt kilde-grant avgjør FØRST (K5-rekkefølgen): source_grant_expired selv om målet er samme tenant, ukjent, eller en organisasjon personen ikke er medlem av", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const stranger = await addOrg(await newCast());
    const src = await sourceGrant(svc, cast, a);
    const late = src.grant.expires_at_ms + 1;
    for (const target of [a.tenant, "t-finnes-ikke", stranger.tenant]) {
      expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: target }, late), target).toEqual({ ok: false, code: "source_grant_expired" });
    }
    // revisjon i kilden med den faste koden (og kun der: den fremmede organisasjonen er urørt)
    expect((await auditRows(a.tenant, "session.org_switch_denied")).map((r) => r.reason)).toEqual(["source_grant_expired", "source_grant_expired", "source_grant_expired"]);
    expect(await auditRows(stranger.tenant, "session.org_switch_denied")).toEqual([]);
  });

  it("flere enheter i måltenanten: den med SAMME nøkkel velges, selv om en enhet med en annen nøkkel sorterer først", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { device: "other" });
    const wanted = await spare(cast, b, "z");
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.grant.device_id).toBe(wanted);
    expect(outcome.identity.device_id).toBe(wanted);
  });

  it("en tilbakekalt enhet med samme nøkkel som sorterer først hindrer ikke den aktive enheten", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast, { device: "revoked" });
    const wanted = await spare(cast, b, "z");
    const src = await sourceGrant(svc, cast, a);
    const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.grant.device_id).toBe(wanted);
  });

  it("startSegmentOn serialiseres pr (tenant, person) av en rådgivende lås (felles med resumeOrCreateOn): åtte samtidige kall gir ingen unik-brudd og nøyaktig én aktiv sesjon", async () => {
    const svc = services();
    const cast = await newCast();
    const a = await addOrg(cast);
    const principal = { tenant_id: a.tenant, person_id: cast.person, device_id: a.device };
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => withTenantTransaction(app, a.tenant, (client) => svc.sessions.startSegmentOn(client, principal, "web"))));
    expect(results.map((r) => r.status)).toEqual(Array.from({ length: 8 }, () => "fulfilled"));
    expect(await count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [a.tenant, cast.person])).toBe(1);
    // den opprinnelige sesjonen + åtte nye segmenter; alle unntatt det siste er lukket
    expect(await count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND person_id = $2", [a.tenant, cast.person])).toBe(9);
  });

  it("nøkkelen roteres MELLOM kandidatoppslaget og låsen (samtidig rotasjon): avtrykket sammenlignes på nytt og switchen nektes uten å skrive noe i måltenanten (D-131b)", async () => {
    const cast = await newCast();
    const a = await addOrg(cast);
    const b = await addOrg(cast);
    const good = services();
    const real = good.devices;
    const racing = Object.assign(Object.create(real) as DeviceService, {
      lockDeviceKeyOn: async (client: pg.PoolClient, principal: { tenant_id: string; person_id: string; device_id: string }) => {
        // rotasjonen committer etter kandidatoppslaget og FØR låsen tas (en annen forbindelse)
        await admin.query("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1", [principal.device_id, pemOf(generateKeyPairSync("ed25519"))]);
        return real.lockDeviceKeyOn(client, principal);
      }
    });
    const orgs = new OrgSessionService({ pool: app, devices: racing, sessions: good.sessions, identity: good.identity, grants: good.grants, stepUpSatisfied });
    const src = await sourceGrant(good, cast, a);
    const outcome = await orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(outcome).toEqual({ ok: false, code: "target_device_not_enrolled" });
    expect((await auditRows(a.tenant, "session.org_switch_denied")).at(-1)?.payload).toMatchObject({ detail: "key_changed" });
    expect(await count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [b.tenant])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch'", [b.tenant])).toBe(0);
  });
});
