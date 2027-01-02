import { generateKeyPairSync, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_ORG_LOCK_POLICY, EXTERNAL_TENANT_POLICY_TEMPLATE, authorityPolicyDigest, orgLockPolicyDigest } from "@jarvis/contracts";
import { fingerprintPem } from "@jarvis/core";
import { createEpochSource, createGrantEntitySource, createGrantVerifier, createIssuerKey, createReplayGuard, type DenialCause } from "../src/grant-ports.ts";
import { requirePresenter, type Presenter } from "../src/grant-presenter.ts";
import type { EmpireServiceDeps } from "../src/grant-context.ts";
import { TEST_CATALOG, addMember, registerConnection, seedBusiness, setLifecycle, startTierDb, type TierDb } from "./support/db.ts";
import { newDeviceKeys, seedSession, signBytes } from "./support/empire-fixtures.ts";
import { createWorld, limitDevice, type World } from "./support/empire-world.ts";

/**
 * WP-MCE2: portene bak EmpireGrant-verifikasjonen, direkte mot ekte Postgres (det tjenestetestene dekker som samlet flyt, låst her tall for tall): epokekilden (hver epoke er en sum av autoritative tellere),
 * tilbakekallsflaggene, entitetskilden, engangsporten og verifikatoren (utstedernøkkel og besittelsesbevis).
 */
let db: TierDb;

beforeAll(async () => {
  db = await startTierDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let seq = 0;
const world = (label: string, options?: Parameters<typeof createWorld>[2]): Promise<World> => {
  seq += 1;
  return createWorld(db, `${label}${seq}`, options);
};
const q = (sql: string, params: unknown[] = []) => db.adminPool.query(sql, params);

/** Eierforholdet er uforanderlig uten en eksplisitt overdragelse (databasevakten); testen gjør den overdragelsen. */
const makeExternal = async (tenant: string): Promise<void> => {
  const client = await db.adminPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.org_relation_change', 'on', true)");
    await client.query("UPDATE organizations SET ownership_relation = 'external' WHERE tenant_id = $1", [tenant]);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
};

const depsOf = (w: World, now: () => number = w.now): EmpireServiceDeps => ({ pool: db.appPool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now });
const presenterOf = (w: World, caller = w.caller): Promise<Presenter> => requirePresenter(depsOf(w), caller, { killSwitch: true, stepUp: true, trustedDevice: true }, w.now());

const scopeFor = async (w: World, ids: readonly string[] = w.entities) => {
  const presenter = await presenterOf(w);
  const cause: DenialCause = {};
  const composition = (await q("SELECT empire_id FROM empires WHERE tenant_id = $1", [w.home])).rows[0] as { empire_id: string };
  const deps = depsOf(w);
  return {
    presenter,
    cause,
    deps,
    scope: { user_id: w.owner, session_id: w.session.session_grant_id, device_key_id: w.session.keys.fingerprint, empire_id: composition.empire_id, entity_ids: [...ids].sort() },
    epochs: createEpochSource({ deps, presenter, cause, taskId: undefined })
  };
};

const lockPolicy = async (tenant: string): Promise<void> => {
  const latest = Number((await q("SELECT COALESCE(max(version), 0) AS v FROM org_lock_policies WHERE tenant_id = $1", [tenant])).rows[0].v);
  await q("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, 'system:test_seed', 'test', $5)", [
    tenant, latest + 1, JSON.stringify(DEFAULT_ORG_LOCK_POLICY), orgLockPolicyDigest(DEFAULT_ORG_LOCK_POLICY), latest === 0 ? null : latest
  ]);
};
const authorityPolicy = async (tenant: string): Promise<void> => {
  const latest = Number((await q("SELECT COALESCE(max(version), 0) AS v FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].v);
  await q("INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, 'system:test_seed', 'test', $5)", [
    tenant, latest + 1, JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE), authorityPolicyDigest(EXTERNAL_TENANT_POLICY_TEMPLATE), latest === 0 ? null : latest
  ]);
};
const membershipEpoch = async (person: string, tenant: string): Promise<number> => Number((await q("SELECT membership_epoch FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [person, tenant])).rows[0].membership_epoch);
const tierEpoch = async (tenant: string): Promise<number> => Number((await q("SELECT tier_epoch FROM entity_security_tiers WHERE tenant_id = $1", [tenant])).rows[0].tier_epoch);
const compositionEpoch = async (home: string): Promise<number> => Number((await q("SELECT composition_epoch FROM empires WHERE tenant_id = $1", [home])).rows[0].composition_epoch);

describe("MCE2 epokekilden", () => {
  it("hver epoke er summen av autoritative, monotone tellere", async () => {
    const w = await world("sum");
    const [one, two] = w.entities as [string, string];
    const first = await (await scopeFor(w)).epochs.read((await scopeFor(w)).scope);
    expect(first.epochs).toEqual({
      membership_epoch: (await membershipEpoch(w.owner, one)) + (await membershipEpoch(w.owner, two)),
      tier_epoch: (await tierEpoch(one)) + (await tierEpoch(two)),
      policy_epoch: 0,
      empire_epoch: 2
    });
    expect(first).toMatchObject({ device_key_revoked: false, session_revoked: false, risk_void_before_ms: null, restricted_finance_entity_ids: [] });

    await q("UPDATE person_tenants SET limits = '{\"approval_limit_minor\": 1}'::jsonb WHERE person_id = $1 AND tenant_id = $2", [w.owner, one]);
    await lockPolicy(one);
    await authorityPolicy(one);
    await authorityPolicy(one);
    await lockPolicy(two);
    await q("UPDATE organizations SET security_tier = 'elevated' WHERE tenant_id = $1", [one]);
    await setLifecycle(db.adminPool, two, "active", "suspended");
    await setLifecycle(db.adminPool, two, "suspended", "active");
    await registerConnection(db.adminPool, one, "neonomics");
    const context = await scopeFor(w);
    const next = await context.epochs.read(context.scope);
    expect(next.epochs).toEqual({
      membership_epoch: (await membershipEpoch(w.owner, one)) + (await membershipEpoch(w.owner, two)),
      tier_epoch: (await tierEpoch(one)) + (await tierEpoch(two)),
      // (authority 2 + lås 1 + ett endret Company Lock-nivå) + (lås 1)
      policy_epoch: 5,
      // sammensetning 2 + to livssyklushendelser
      empire_epoch: (await compositionEpoch(w.home)) + 2
    });
    expect(next.epochs.tier_epoch).toBe(first.epochs.tier_epoch + 1);
    expect(next.restricted_finance_entity_ids).toEqual([one]);
  });

  it("nekter uten rett presentatør, feil empire eller uten medlemskap, og noterer grunnen", async () => {
    const w = await world("nekt");
    const context = await scopeFor(w);
    await expect(context.epochs.read({ ...context.scope, user_id: "p-annen" })).rejects.toThrow("session_mismatch");
    await expect(context.epochs.read({ ...context.scope, session_id: "x".repeat(64) })).rejects.toThrow("session_mismatch");
    await expect(context.epochs.read({ ...context.scope, empire_id: "emp_annen" })).rejects.toThrow("empire_missing");
    expect(context.cause.reason).toBe("empire_missing");
    const stranger = `${w.home}-fremmed`;
    await seedBusiness(db.adminPool, stranger, "p-annen-eier");
    await expect(context.epochs.read({ ...context.scope, entity_ids: [stranger] })).rejects.toThrow("membership_inactive");
    expect(context.cause.reason).toBe("membership_inactive");
    // Et ikke-avklart inventar (en tilkobling katalogen ikke kjenner) gir ingen epoker.
    await registerConnection(db.adminPool, w.entities[0] as string, "slack");
    const unknown = createEpochSource({ deps: { ...context.deps, catalog: new Map() }, presenter: context.presenter, cause: context.cause, taskId: undefined });
    await expect(unknown.read(context.scope)).rejects.toThrow("tier_unresolved");
  });

  it("tilbakekallsflaggene: enhet (tilbakekalt, redusert, byttet nøkkel, feil avtrykk) og sesjon (tilbakekalt, utløpt)", async () => {
    const w = await world("flagg");
    const context = await scopeFor(w);
    const read = async (overrides: Partial<typeof context.scope> = {}, nowMs?: number) => {
      const source = nowMs === undefined ? context.epochs : createEpochSource({ deps: depsOf(w, () => nowMs), presenter: context.presenter, cause: {}, taskId: undefined });
      const reading = await source.read({ ...context.scope, ...overrides });
      return [reading.device_key_revoked, reading.session_revoked];
    };
    expect(await read()).toEqual([false, false]);
    expect(await read({ device_key_id: "a".repeat(64) })).toEqual([true, false]);
    // 20 minutter frem: sesjonsgrantet (15 min) er utløpt.
    expect(await read({}, w.now() + 20 * 60_000)).toEqual([false, true]);
    await limitDevice(db, w.device, w.owner);
    expect(await read()).toEqual([true, false]);
    await q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id]);
    expect(await read()).toEqual([true, true]);
    await q("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1", [w.device, newDeviceKeys().publicKeyPem]);
    expect((await read())[0]).toBe(true);
  });
});

describe("MCE2 epokekilden og eierforholdet", () => {
  it("en virksomhet som ikke lenger er eierens, gir ingen epoker og ingen skriving i nivåregisteret", async () => {
    const w = await world("eier", { join: false });
    const [one] = w.entities as [string];
    await w.service.addEntity(w.caller, { entity_id: one });
    await makeExternal(one);
    const context = await scopeFor(w, [one]);
    await expect(context.epochs.read(context.scope)).rejects.toThrow("external_entity");
    expect(context.cause.reason).toBe("external_entity");
    expect((await q("SELECT count(*)::int AS n FROM entity_security_tiers WHERE tenant_id = $1", [one])).rows[0].n).toBe(0);
    const listed = await w.service.list(w.caller);
    expect(listed.ok && listed.entities).toEqual([expect.objectContaining({ entity_id: one, eligible: false, blocked_by: "external_entity", tier: null, lifecycle: null, restricted_finance: false })]);
  });
});

describe("MCE2 entitetskilden", () => {
  it("utelater virksomheter utenfor empiren og uten medlemskap, og viser en suspendert som suspendert", async () => {
    const w = await world("kilde", { entities: 3, join: false });
    const [one, two, three] = w.entities as [string, string, string];
    await w.service.addEntity(w.caller, { entity_id: one });
    await w.service.addEntity(w.caller, { entity_id: two });
    await w.service.addEntity(w.caller, { entity_id: three });
    await w.service.removeEntity(w.caller, { entity_id: three });
    const presenter = await presenterOf(w);
    const cause: DenialCause = {};
    const source = createGrantEntitySource({ deps: depsOf(w), presenter, cause, taskId: undefined });
    // Før noen tildeling: kilden tildeler (avstemmer) ved lesing, slik at lagret nivå følger med.
    const states = await source.statesOf([one, two, three]);
    expect([...states.keys()].sort()).toEqual([one, two]);
    expect(states.get(one)).toMatchObject({ lifecycle: "active", held_tier: "T1" });
    expect(cause.reason).toBe("not_in_empire");
    await setLifecycle(db.adminPool, one, "active", "suspended");
    await q("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.owner, two]);
    const later: DenialCause = {};
    const after = await createGrantEntitySource({ deps: depsOf(w), presenter, cause: later, taskId: undefined }).statesOf([one, two]);
    expect([...after.keys()]).toEqual([one]);
    expect(after.get(one)?.lifecycle).toBe("suspended");
    expect(later.reason).toBe("membership_inactive");
  });

  it("en ekstern virksomhet (eierforholdet endret etter innmelding) utelates", async () => {
    const w = await world("ekstern");
    const [one] = w.entities as [string];
    await makeExternal(one);
    const presenter = await presenterOf(w);
    const cause: DenialCause = {};
    const states = await createGrantEntitySource({ deps: depsOf(w), presenter, cause, taskId: undefined }).statesOf([one]);
    expect(states.size).toBe(0);
    expect(cause.reason).toBe("external_entity");
  });
});

describe("MCE2 engangsporten", () => {
  it("atomisk og bundet til personen og sesjonsgrantet; ukjent og tilbakekalt nekter", async () => {
    const w = await world("engang");
    const grant = await w.issue();
    const presenter = await presenterOf(w);
    const guard = (as: Presenter = presenter, cause: DenialCause = {}) => createReplayGuard({ deps: depsOf(w), presenter: as, cause, taskId: undefined });
    const entry = { jti: grant.jti, expires_at_ms: Date.parse(grant.expires_at) };
    // En annen sesjon kan aldri forbruke (og grantet brennes ikke).
    await expect(guard({ ...presenter, session_grant_id: "y".repeat(64) }).consume(entry, w.now())).rejects.toThrow("grant_unknown");
    await expect(guard({ ...presenter, person_id: "p-annen" }).consume(entry, w.now())).rejects.toThrow("grant_unknown");
    const cause: DenialCause = {};
    await expect(guard(presenter, cause).consume({ ...entry, jti: "z".repeat(32) }, w.now())).rejects.toThrow("grant_unknown");
    expect(cause.reason).toBe("grant_unknown");
    expect((await q("SELECT consumed_at FROM empire_sessions WHERE jti = $1", [grant.jti])).rows[0].consumed_at).toBeNull();
    const results = await Promise.all([guard().consume(entry, w.now()), guard().consume(entry, w.now()), guard().consume(entry, w.now())]);
    expect(results.filter((r) => r === "fresh")).toHaveLength(1);
    expect(results.filter((r) => r === "replayed")).toHaveLength(2);
    expect(await guard().consume(entry, w.now())).toBe("replayed");
    const revoked = await w.issue();
    await w.service.revokeGrants(w.caller, { jti: revoked.jti });
    const why: DenialCause = {};
    await expect(guard(presenter, why).consume({ jti: revoked.jti, expires_at_ms: Date.parse(revoked.expires_at) }, w.now())).rejects.toThrow("grant_revoked");
    expect(why.reason).toBe("grant_revoked");
  });
});

describe("MCE2 verifikatoren", () => {
  it("utstedernøkkelen er per instans og signerer deterministisk Ed25519; søppel er aldri gyldig", () => {
    const one = createIssuerKey();
    const two = createIssuerKey();
    const bytes = new TextEncoder().encode("innhold");
    const signature = one.sign(bytes);
    expect(signature).toMatch(/^[A-Za-z0-9+/]{85}[AQgw]==$/);
    expect(one.verify(bytes, signature)).toBe(true);
    expect(two.verify(bytes, signature)).toBe(false);
    expect(one.verify(new TextEncoder().encode("annet"), signature)).toBe(false);
    expect(one.verify(bytes, "ikke-base64")).toBe(false);
    expect(Object.keys(one).sort()).toEqual(["sign", "verify"]);
    expect(JSON.stringify(one)).toBe("{}");
  });

  it("besittelsesbeviset krever enhetens nøkkel SLIK DEN STÅR, med samme avtrykk som grantet bærer", async () => {
    const w = await world("bevis");
    const presenter = await presenterOf(w);
    const issuer = createIssuerKey();
    const bytes = new TextEncoder().encode("bevis");
    const verifier = createGrantVerifier(issuer, presenter);
    const signature = signBytes(w.session.keys, bytes);
    expect(await verifier.verifyPossession({ device_key_id: w.session.keys.fingerprint, signing_bytes: bytes, signature })).toBe(true);
    // Gyldig signatur med enhetens nøkkel, men grantet bærer et ANNET avtrykk: avvist.
    expect(await verifier.verifyPossession({ device_key_id: "b".repeat(64), signing_bytes: bytes, signature })).toBe(false);
    const other = generateKeyPairSync("ed25519");
    expect(await verifier.verifyPossession({ device_key_id: w.session.keys.fingerprint, signing_bytes: bytes, signature: sign(null, bytes, other.privateKey).toString("base64") })).toBe(false);
    expect(await verifier.verifyGrantSignature({ signing_bytes: bytes, signature: issuer.sign(bytes) })).toBe(true);
    expect(await verifier.verifyGrantSignature({ signing_bytes: bytes, signature })).toBe(false);
  });

  it("besittelsesbeviset krever en Ed25519-nøkkel: en annen nøkkeltype eller uleselig PEM gir nei, selv med riktig avtrykk og signatur", async () => {
    const w = await world("algoritme");
    const presenter = await presenterOf(w);
    const issuer = createIssuerKey();
    const bytes = new TextEncoder().encode("bevis");
    // RSA-512 gir en signatur på 64 byte, altså samme lengde som Ed25519; innrulleringen tillater den ikke, men verifikatoren skal ikke stole på det.
    const rsa = generateKeyPairSync("rsa", { modulusLength: 512 });
    const pem = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
    const signature = sign(null, bytes, rsa.privateKey).toString("base64");
    const attempt = async (publicKeyPem: string): Promise<boolean> =>
      createGrantVerifier(issuer, { ...presenter, public_key_pem: publicKeyPem }).verifyPossession({ device_key_id: fingerprintPem(publicKeyPem), signing_bytes: bytes, signature });
    expect(await attempt(pem)).toBe(false);
    expect(await attempt("ikke en nøkkel")).toBe(false);
  });

  it("presentatøren: utløpt sesjonsgrant, hjemmedlemskapets vindu og en enhet som ikke er personens", async () => {
    const w = await world("presentator");
    await expect(requirePresenter(depsOf(w), w.caller, { killSwitch: false, stepUp: true, trustedDevice: true }, w.now() + 20 * 60_000)).rejects.toThrow("session_expired");
    await q("UPDATE person_tenants SET valid_to = now() - interval '1 second' WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.home]);
    await expect(presenterOf(w)).rejects.toThrow("home_membership_inactive");
    await q("UPDATE person_tenants SET valid_to = NULL, valid_from = now() + interval '1 day' WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.home]);
    await expect(presenterOf(w)).rejects.toThrow("home_membership_inactive");
    await q("UPDATE person_tenants SET valid_from = NULL WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.home]);
    expect((await presenterOf(w)).person_id).toBe(w.owner);
    // Et sesjonsgrant som peker på en annen persons enhet gir aldri en presentatør.
    await addMember(db.adminPool, w.home, "p-annen-i-huset");
    const foreign = await seedSession(db.adminPool, { home: w.home, person: "p-annen-i-huset", device: `${w.device}-fremmed` });
    await q("UPDATE session_grants SET person_id = $2, session_id = $3 WHERE grant_id = $1", [foreign.session_grant_id, w.owner, w.session.identity.session_id]);
    await expect(presenterOf(w, w.callerFor({ ...foreign, identity: w.session.identity }, { device_id: `${w.device}-fremmed` }))).rejects.toThrow("device_revoked");
  });
});
