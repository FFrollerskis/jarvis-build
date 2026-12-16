import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUTHORITY_AUDIT_TYPES,
  OWNER_DEFAULT_POLICY,
  SECOND_DEVICE_MAX_CLOCK_SKEW_MS,
  approvalV2PayloadOf,
  approvalV2SecondDeviceBytes,
  signApprovalV2,
  type AuthorityPolicy,
  type IdentityContext,
  type SecondDeviceEvidence,
  type SignedApprovalV2,
  type ToolCall
} from "@jarvis/contracts";
import { InitiatorAwareAuthorityV2Gate, PgApprovalConsumerV2, PgApproverRegistryV2, PgAuthorityAuditWriter, PgAuthorityFacts, PgInitiatorDeviceCheck, PgSecondDeviceEvidenceVerifier, fingerprintPem } from "@jarvis/core";
import { AuthorityV2Gate, verifyApprovalV2, type ApprovalV2Expected, type AuthorizationRequest } from "@jarvis/policy";
import { startMc3Db, pemOf, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { buildMc7World, type Mc7Actor, type Mc7World } from "./support/wpmc7-db.ts";

/**
 * WP-MC4b K2 (DV2, D-MC-29): den ekte andre-enhet-kilden mot en ekte Postgres (runtime-rollen er NOSUPERUSER/NOBYPASSRLS). Beviset signeres av en ekte Ed25519-nøkkel på en ekte enhetsrad; hver betingelse a-g har sin egen test, og alt går gjennom MC-7s
 * verifikator (`verifyApprovalV2`) og gate (`InitiatorAwareAuthorityV2Gate`). MC-7-filene er uendret.
 */
let db: Mc3Db;
let w: Mc7World;
const NOW_MS = Date.now();
const NOW = new Date(NOW_MS);
const TOOL = "tool_x";
const ACTION = "act";
const asPool = (spy: string[]): pg.Pool => spyPool(db.app, spy);

function spyPool(inner: pg.Pool, log: string[]): pg.Pool {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProp) {
              if (clientProp === "query") return (...args: unknown[]) => { log.push(typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text)); return (clientTarget as unknown as { query: (...a: unknown[]) => unknown }).query(...args); };
              const value = (clientTarget as unknown as Record<string | symbol, unknown>)[clientProp];
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(clientTarget) : value;
            }
          });
        };
      }
      const value = (target as unknown as Record<string | symbol, unknown>)[prop];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  }) as pg.Pool;
}

beforeAll(async () => {
  db = await startMc3Db("mc4bsd");
  w = await buildMc7World(db, "mc4bsd");
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

interface Built {
  readonly approval: SignedApprovalV2;
  readonly bytes: Buffer;
  readonly evidence: SecondDeviceEvidence;
}

/** En v2-godkjenning med et andre-enhet-bevis: nyttelasten bygges uten bevis, den andre enheten signerer de domeneseparerte bytene, og hovedenheten signerer hele nyttelasten INKLUDERT beviset. */
function build(args: {
  primary: Mc7Actor; second: Pick<Mc7Actor, "device" | "privateKey">; requester?: Mc7Actor; policyVersion?: number; nonce?: string; issuedAt?: Date; ttlMs?: number;
  signedAt?: Date; secondKey?: KeyObject; evidenceDevice?: string; parameters?: Record<string, never>; tenant?: string;
}): Built {
  const issuedAt = args.issuedAt ?? NOW;
  const input = {
    tool_id: TOOL, action: ACTION, parameters: args.parameters ?? {}, tenant_id: args.tenant ?? args.primary.tenant, person_id: (args.requester ?? args.primary).person, approver_person_id: args.primary.person,
    approving_device_id: args.primary.device, policy_version: args.policyVersion ?? 0, nonce: args.nonce ?? `nonce-${randomUUID()}`, issued_at: issuedAt.toISOString(), ttl_ms: args.ttlMs ?? 60_000
  };
  const unsigned = signApprovalV2(args.primary.privateKey, input);
  const bytes = approvalV2SecondDeviceBytes(approvalV2PayloadOf(unsigned));
  const evidence: SecondDeviceEvidence = {
    kind: "second_device_signature", device_id: args.evidenceDevice ?? args.second.device, signed_at: (args.signedAt ?? issuedAt).toISOString(),
    signature: sign(null, bytes, args.secondKey ?? args.second.privateKey).toString("base64")
  };
  const approval = signApprovalV2(args.primary.privateKey, { ...input, expires_at: unsigned.expires_at, second_device_evidence: evidence });
  return { approval, bytes, evidence };
}

const verifierFor = (pool: pg.Pool = db.app, now = NOW_MS, codes?: string[]): PgSecondDeviceEvidenceVerifier => new PgSecondDeviceEvidenceVerifier(pool, { clock: () => now, ...(codes === undefined ? {} : { onDenied: (e) => { codes.push(e.code); } }) });

function request(built: Built, primary: Mc7Actor): Parameters<PgSecondDeviceEvidenceVerifier["verify"]>[0] {
  return { tenant_id: primary.tenant, primary_device_id: primary.device, approver_person_id: primary.person, evidence: built.evidence, signing_bytes: built.bytes };
}

async function internal(built: Built, primary: Mc7Actor, now = NOW_MS): Promise<string> {
  const verdict = await verifierFor(db.app, now).evaluate(request(built, primary));
  return verdict.ok ? "ok" : verdict.code;
}

const distinctPolicy: AuthorityPolicy = (() => {
  const draft = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as AuthorityPolicy;
  draft.approval.distinct_device_always = true;
  return draft;
})();

function expected(primary: Mc7Actor, requester: Mc7Actor, policy: AuthorityPolicy = distinctPolicy): ApprovalV2Expected {
  return { tool_id: TOOL, action: ACTION, parameters: {}, tenant_id: primary.tenant, person_id: requester.person, policy, policy_version: 0, binding: null, pc1: false };
}

async function phone(base: Mc7Actor, label: string): Promise<Mc7Actor> {
  return w.addDevice(base, `${label}-${randomUUID().slice(0, 6)}`);
}

describe("A: en gyldig andre enhet", () => {
  it("godtas av verifikatoren (ok) og gjennom MC-7s verifyApprovalV2 (valid) når alt holder", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "ok");
    const built = build({ primary, second });
    expect(await verifierFor().verify(request(built, primary))).toEqual({ ok: true });
    const registry = new PgApproverRegistryV2(db.app);
    const result = await verifyApprovalV2(built.approval, expected(primary, primary), { registry, secondDevice: verifierFor() }, NOW);
    expect(result.valid).toBe(true);
  });

  it("uten kilden er resultatet fortsatt second_device_unavailable (flagg AV = main)", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "off");
    const built = build({ primary, second });
    const result = await verifyApprovalV2(built.approval, expected(primary, primary), { registry: new PgApproverRegistryV2(db.app) }, NOW);
    expect(result).toEqual({ valid: false, code: "second_device_unavailable" });
  });

  it("standardpolicyene krever ikke en andre enhet: samme godkjenning uten bevis er gyldig med og uten kilden", async () => {
    const primary = w.actors.aOwner;
    const input = { tool_id: TOOL, action: ACTION, parameters: {}, tenant_id: primary.tenant, person_id: primary.person, approver_person_id: primary.person, approving_device_id: primary.device, policy_version: 0, nonce: `nonce-${randomUUID()}`, issued_at: NOW.toISOString(), ttl_ms: 60_000 };
    const approval = signApprovalV2(primary.privateKey, input);
    const registry = new PgApproverRegistryV2(db.app);
    const withoutSource = await verifyApprovalV2(approval, expected(primary, primary, OWNER_DEFAULT_POLICY), { registry }, NOW);
    const withSource = await verifyApprovalV2(approval, expected(primary, primary, OWNER_DEFAULT_POLICY), { registry, secondDevice: verifierFor() }, NOW);
    expect(withoutSource.valid).toBe(true);
    expect(withSource.valid).toBe(true);
  });

  it("kravet uten bevis er second_device_required også med kilden", async () => {
    const primary = w.actors.aOwner;
    const approval = signApprovalV2(primary.privateKey, { tool_id: TOOL, action: ACTION, parameters: {}, tenant_id: primary.tenant, person_id: primary.person, approver_person_id: primary.person, approving_device_id: primary.device, policy_version: 0, nonce: `nonce-${randomUUID()}`, issued_at: NOW.toISOString() });
    const result = await verifyApprovalV2(approval, expected(primary, primary), { registry: new PgApproverRegistryV2(db.app), secondDevice: verifierFor() }, NOW);
    expect(result).toEqual({ valid: false, code: "second_device_required" });
  });
});

describe("B: hver betingelse a-g har sitt eget avslag", () => {
  it("(a) en enhet som ikke finnes er not_registered", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "a1");
    expect(await internal(build({ primary, second, evidenceDevice: "d-finnes-ikke" }), primary)).toBe("not_registered");
  });

  it("(a) en enhet i en ANNEN tenant er ikke registrert i forespørselens tenant (selv med riktig nøkkel)", async () => {
    const primary = w.actors.aOwner;
    const foreign = w.actors.bOwner;
    expect(await internal(build({ primary, second: foreign }), primary)).toBe("not_registered");
  });

  it("(a) en annen persons enhet i samme tenant er ikke eid av godkjenneren", async () => {
    const primary = w.actors.aOwner;
    const other = w.actors.aFin;
    expect(await internal(build({ primary, second: other }), primary)).toBe("not_owned_by_approver");
  });

  it("(a) en enhet med samme person i en ANNEN tenant (samme person, to enheter) er ikke registrert i forespørselens tenant", async () => {
    const primary = w.actors.multiA;
    const sameAcrossTenants = w.actors.multiB;
    expect(await internal(build({ primary, second: sameAcrossTenants }), primary)).toBe("not_registered");
  });

  it("(b) hovedenheten selv er avvist (samme device_id)", async () => {
    const primary = w.actors.aOwner;
    expect(await internal(build({ primary, second: primary }), primary)).toBe("same_device_as_primary");
  });

  it("(b) samme nøkkel under en annen device_id (egen rad) er avvist på NØKKELNIVÅ", async () => {
    const primary = w.actors.aOwner;
    const clone = `d-mc4bsd-clone-${randomUUID().slice(0, 6)}`;
    await db.admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'iphone', 'trusted_provisioning')", [clone, primary.tenant, primary.person, primary.pem]);
    expect(await internal(build({ primary, second: { device: clone, privateKey: primary.privateKey } }), primary)).toBe("same_key_as_primary");
  });

  it("(b) en hovedenhet uten nøkkel kan ikke sammenlignes: primary_unavailable (fail closed)", async () => {
    const primary = await phone(w.actors.aOwner, "nokkelloes");
    const second = await phone(w.actors.aOwner, "ok2");
    const built = build({ primary, second });
    expect(await internal(built, primary)).toBe("ok");
    await db.admin.query("UPDATE devices SET public_key_pem = NULL WHERE device_id = $1", [primary.device]);
    expect(await internal(built, primary)).toBe("primary_unavailable");
  });

  it("(c) en tilbakekalt andre enhet er avvist (nøkkelen er fjernet ved tilbakekalling)", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "revoked");
    const built = build({ primary, second });
    expect(await internal(built, primary)).toBe("ok");
    await w.setTrust(second, "revoked");
    expect(await internal(built, primary)).toBe("no_key");
  });

  it("(c) `revoked_at` alene er nok (forsvar i dybden): en rad som er merket tilbakekalt men fortsatt har nøkkel og tillit ser ellers gyldig ut, og avvises likevel som `revoked`", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "revokedat");
    const built = build({ primary, second });
    expect(await internal(built, primary)).toBe("ok");
    await db.admin.query("UPDATE devices SET revoked_at = now() WHERE device_id = $1", [second.device]);
    const row = (await db.admin.query("SELECT revoked_at, trust_state, public_key_pem IS NOT NULL AS has_key FROM devices WHERE device_id = $1", [second.device])).rows[0];
    expect(row.revoked_at).toBeInstanceOf(Date);
    expect(row.has_key).toBe(true);
    expect(await internal(built, primary)).toBe("revoked");
  });

  it("(c) en limited andre enhet er avvist (kun trusted)", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "limited");
    const built = build({ primary, second });
    await w.setTrust(second, "limited");
    expect(await internal(built, primary)).toBe("not_trusted");
    await w.setTrust(second, "trusted");
    expect(await internal(built, primary)).toBe("ok");
  });

  it("(c) en enhet uten verifisert innrullingsmåte (posture mangler for klasse D) er avvist", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "posture");
    const built = build({ primary, second });
    await w.setDeviceKind(second, "iphone", "legacy_label");
    expect(await internal(built, primary)).toBe("not_trusted");
  });

  it.each(["voice_gateway", "telegram_gateway", "api_client", "service"])("(d) enhetstypen %s kan aldri være en andre enhet", async (kind) => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, `k-${kind}`.slice(0, 12));
    const built = build({ primary, second });
    await w.setDeviceKind(second, kind, "trusted_provisioning");
    expect(await internal(built, primary)).toBe("kind_not_allowed");
  });

  it.each(["iphone", "watch", "mac", "windows", "web_browser"])("(d) enhetstypen %s er tillatt (tabellen)", async (kind) => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, `k-${kind}`.slice(0, 12));
    const built = build({ primary, second });
    await w.setDeviceKind(second, kind, "trusted_provisioning");
    expect(await internal(built, primary)).toBe("ok");
  });

  it("(e) en signatur fra en annen nøkkel er bad_signature", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "sig");
    const rogue = generateKeyPairSync("ed25519").privateKey;
    expect(await internal(build({ primary, second, secondKey: rogue }), primary)).toBe("bad_signature");
  });

  it("(e) en rotert nøkkel (enheten har en ny nøkkel enn den som signerte) er bad_signature", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "rot");
    const built = build({ primary, second });
    expect(await internal(built, primary)).toBe("ok");
    await w.rotateKey(second);
    expect(await internal(built, primary)).toBe("bad_signature");
  });

  it("(e) en uleselig signatur (ikke base64/feil lengde) er bad_signature, aldri et unntak", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "garb");
    const built = build({ primary, second });
    for (const signature of ["", "!!!", "AAAA", Buffer.alloc(63).toString("base64"), Buffer.alloc(65).toString("base64")]) {
      const verdict = await verifierFor().evaluate({ ...request(built, primary), evidence: { ...built.evidence, signature } });
      expect(verdict).toEqual({ ok: false, code: "bad_signature" });
    }
  });

  it("(f) signed_at innenfor klokkeavviket er ok, ett millisekund utenfor er avvist (frem og tilbake)", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "tid");
    const skew = SECOND_DEVICE_MAX_CLOCK_SKEW_MS;
    // fremover i tid
    expect(await internal(build({ primary, second, signedAt: new Date(NOW_MS + skew) }), primary)).toBe("ok");
    expect(await internal(build({ primary, second, signedAt: new Date(NOW_MS + skew + 1) }), primary)).toBe("signed_in_future");
    // før nyttelasten fantes
    expect(await internal(build({ primary, second, signedAt: new Date(NOW_MS - skew) }), primary)).toBe("ok");
    expect(await internal(build({ primary, second, signedAt: new Date(NOW_MS - skew - 1) }), primary)).toBe("signed_before_issue");
  });

  it("(f) signed_at etter godkjenningens utløp og en utløpt godkjenning er avvist", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "tid2");
    const after = build({ primary, second, ttlMs: 10_000, signedAt: new Date(NOW_MS + 10_001) });
    expect(await internal(after, primary, NOW_MS + 9_999)).toBe("signed_after_expiry");
    const at = build({ primary, second, ttlMs: 10_000, signedAt: new Date(NOW_MS + 10_000) });
    expect(await internal(at, primary, NOW_MS + 9_999)).toBe("ok");
    const live = build({ primary, second, ttlMs: 10_000 });
    expect(await internal(live, primary, NOW_MS + 9_999)).toBe("ok");
    expect(await internal(live, primary, NOW_MS + 10_000)).toBe("approval_expired");
  });

  it("(f) en ugyldig signed_at er signed_at_invalid", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "tid3");
    const built = build({ primary, second });
    const verdict = await verifierFor().evaluate({ ...request(built, primary), evidence: { ...built.evidence, signed_at: "ikke en dato" } });
    expect(verdict).toEqual({ ok: false, code: "signed_at_invalid" });
  });

  it("(g) et bevis kan ikke flyttes til en annen godkjenning: ny nonce gir bad_signature", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "replay");
    const a = build({ primary, second });
    const b = build({ primary, second });
    expect(a.approval.nonce).not.toBe(b.approval.nonce);
    const verdict = await verifierFor().evaluate({ ...request(b, primary), evidence: a.evidence });
    expect(verdict).toEqual({ ok: false, code: "bad_signature" });
  });

  it("(g) et bevis kan ikke flyttes til en godkjenning med en annen forespørsel (request_digest): bad_signature", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "digest");
    const a = build({ primary, second, nonce: "nonce-same-for-both-0001" });
    const other = signApprovalV2(primary.privateKey, { tool_id: TOOL, action: "act2", parameters: {}, tenant_id: primary.tenant, person_id: primary.person, approver_person_id: primary.person, approving_device_id: primary.device, policy_version: 0, nonce: "nonce-same-for-both-0001", issued_at: NOW.toISOString(), expires_at: a.approval.expires_at });
    const bytes = approvalV2SecondDeviceBytes(approvalV2PayloadOf(other));
    expect(bytes.equals(a.bytes)).toBe(false);
    const verdict = await verifierFor().evaluate({ tenant_id: primary.tenant, primary_device_id: primary.device, approver_person_id: primary.person, evidence: a.evidence, signing_bytes: bytes });
    expect(verdict).toEqual({ ok: false, code: "bad_signature" });
  });

  it("(g) bytene må stemme med forespørselen: feil tenant, hovedenhet eller godkjenner i bytene er binding_mismatch", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "bind");
    const built = build({ primary, second });
    const base = request(built, primary);
    expect(await verifierFor().evaluate({ ...base, tenant_id: w.actors.bOwner.tenant })).toEqual({ ok: false, code: "binding_mismatch" });
    expect(await verifierFor().evaluate({ ...base, primary_device_id: w.actors.aFin.device })).toEqual({ ok: false, code: "binding_mismatch" });
    expect(await verifierFor().evaluate({ ...base, approver_person_id: w.actors.aFin.person })).toEqual({ ok: false, code: "binding_mismatch" });
    expect(await verifierFor().evaluate({ ...base, signing_bytes: Buffer.from("jarvis.signed-approval.v2\n{}", "utf8") })).toEqual({ ok: false, code: "binding_mismatch" });
    expect(await verifierFor().evaluate({ ...base, signing_bytes: Buffer.from("ikke json", "utf8") })).toEqual({ ok: false, code: "binding_mismatch" });
  });

  it("(g) hovedsignaturen dekker beviset: et bevis som strippes eller byttes gir invalid_signature i verifikatoren", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "strip");
    const other = await phone(primary, "strip2");
    const built = build({ primary, second });
    const registry = new PgApproverRegistryV2(db.app);
    const swapped = { ...built.approval, second_device_evidence: { ...built.evidence, device_id: other.device } };
    expect(await verifyApprovalV2(swapped, expected(primary, primary), { registry, secondDevice: verifierFor() }, NOW)).toEqual({ valid: false, code: "invalid_signature" });
    const stripped = { ...built.approval, second_device_evidence: null };
    expect(await verifyApprovalV2(stripped, expected(primary, primary), { registry, secondDevice: verifierFor() }, NOW)).toEqual({ valid: false, code: "invalid_signature" });
  });
});

describe("C: ÉN setning, fail closed og logg uten hemmeligheter", () => {
  it("alle faktaene leses i ÉN setning mot devices (ett øyeblikksbilde)", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "one");
    const built = build({ primary, second });
    const log: string[] = [];
    expect(await verifierFor(asPool(log)).verify(request(built, primary))).toEqual({ ok: true });
    const touching = log.filter((sql) => /\bdevices\b/i.test(sql));
    expect(touching).toHaveLength(1);
    expect(touching[0]).toMatch(/LEFT JOIN devices s[\s\S]*LEFT JOIN devices p/);
  });

  it("en databasefeil gir second_device_invalid (aldri et unntak) og koden lookup_failed", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "down");
    const built = build({ primary, second });
    const broken = { connect: async () => { throw new Error("db_down"); }, query: async () => { throw new Error("db_down"); } } as unknown as pg.Pool;
    const codes: string[] = [];
    expect(await verifierFor(broken, NOW_MS, codes).verify(request(built, primary))).toEqual({ ok: false, code: "second_device_invalid" });
    expect(codes).toEqual(["lookup_failed"]);
  });

  it("utad er koden alltid second_device_invalid; den interne koden går kun til onDenied (kode og tenant, ingen bevis)", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "log");
    const built = build({ primary, second, secondKey: generateKeyPairSync("ed25519").privateKey });
    const codes: string[] = [];
    const events: unknown[] = [];
    const verifier = new PgSecondDeviceEvidenceVerifier(db.app, { clock: () => NOW_MS, onDenied: (event) => { codes.push(event.code); events.push(event); } });
    expect(await verifier.verify(request(built, primary))).toEqual({ ok: false, code: "second_device_invalid" });
    expect(codes).toEqual(["bad_signature"]);
    expect(Object.keys(events[0] as object).sort()).toEqual(["code", "tenant_id"]);
    expect(JSON.stringify(events)).not.toContain(built.evidence.signature);
  });

  it("en logger som kaster endrer ikke avgjørelsen", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "thr");
    const built = build({ primary, second, secondKey: generateKeyPairSync("ed25519").privateKey });
    const verifier = new PgSecondDeviceEvidenceVerifier(db.app, { clock: () => NOW_MS, onDenied: () => { throw new Error("logger_down"); } });
    expect(await verifier.verify(request(built, primary))).toEqual({ ok: false, code: "second_device_invalid" });
  });

  it("en tilbakekalling rett FØR lesingen blir sett (TOCTOU-grensen er setningens øyeblikksbilde)", async () => {
    const primary = w.actors.aOwner;
    const second = await phone(primary, "toctou");
    const built = build({ primary, second });
    expect(await internal(built, primary)).toBe("ok");
    await w.setTrust(second, "revoked");
    expect(await internal(built, primary)).not.toBe("ok");
  });
});

describe("D: initierende enhet er ikke den andre enheten (servereid, MC-7-gaten uendret)", () => {
  const toolCall: ToolCall = { tool_id: TOOL, action: ACTION, parameters: {}, capability_class: "D" } as unknown as ToolCall;

  function identityFor(actor: Mc7Actor, device: string): IdentityContext {
    return { person_id: actor.person, tenant_id: actor.tenant, memory_space_id: "home", session_id: `sess-${randomUUID().slice(0, 8)}`, device_id: device, channel: "web", auth_strength: "signed" } as unknown as IdentityContext;
  }

  async function gateParts(): Promise<{ gate: InitiatorAwareAuthorityV2Gate; base: AuthorityV2Gate; version: number }> {
    const version = await w.publishPolicy(w.tenantA, distinctPolicy);
    const common = {
      mode: "enforce" as const, authority: { owner_person_id: w.ownerPersonId, owner_tenants: [w.tenantA] }, facts: new PgAuthorityFacts(db.app), registry: new PgApproverRegistryV2(db.app),
      consumer: new PgApprovalConsumerV2(db.app), audit: new PgAuthorityAuditWriter(db.app), secondDevice: verifierFor(), clock: () => NOW
    };
    return {
      gate: new InitiatorAwareAuthorityV2Gate(common, { initiator: new PgInitiatorDeviceCheck(db.app), audit: new PgAuthorityAuditWriter(db.app) }),
      base: new AuthorityV2Gate(common),
      version
    };
  }

  async function run(gate: AuthorityV2Gate, approval: SignedApprovalV2, identity: IdentityContext): Promise<{ valid: boolean; code?: string }> {
    const request: AuthorizationRequest = { identity, toolCall, approval };
    const verdict = await gate.evaluate({ request, identity, toolCall, legacyMode: "SOVEREIGN" });
    if (verdict.kind !== "approval_v2") throw new Error(`unexpected_verdict:${verdict.kind}`);
    const check = await gate.verifyApproval(request, identity, toolCall, verdict.context);
    return check.valid ? { valid: true } : { valid: false, code: check.code };
  }

  it("telefonen som andre enhet og PC-en som initierer er godkjent; den samme godkjenningen med telefonen som INITIERER er avvist", async () => {
    const { gate, base, version } = await gateParts();
    const primary = w.actors.aOwner;
    const pc = await phone(primary, "pc");
    const handset = await phone(primary, "tel");
    const approval = build({ primary, second: handset, policyVersion: version }).approval;
    expect(await run(gate, approval, identityFor(primary, pc.device))).toEqual({ valid: true });
    const same = build({ primary, second: handset, policyVersion: version }).approval;
    expect(await run(gate, same, identityFor(primary, handset.device))).toEqual({ valid: false, code: "second_device_invalid" });
    // MC-7s egen gate (uten vakten) godtar den samme: forskjellen er kun vår servereide regel.
    expect(await run(base, build({ primary, second: handset, policyVersion: version }).approval, identityFor(primary, handset.device))).toEqual({ valid: true });
  });

  it("samme nøkkel under en annen device_id som initiator er avvist (nøkkelnivå)", async () => {
    const { gate, version } = await gateParts();
    const primary = w.actors.aOwner;
    const handset = await phone(primary, "tel2");
    const twin = `d-mc4bsd-twin-${randomUUID().slice(0, 6)}`;
    await db.admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'iphone', 'trusted_provisioning')", [twin, primary.tenant, primary.person, handset.pem]);
    expect(await run(gate, build({ primary, second: handset, policyVersion: version }).approval, identityFor(primary, twin))).toEqual({ valid: false, code: "second_device_invalid" });
  });

  it("hovedenheten kan være den initierende enheten (kun den andre enheten må være uavhengig): PARTIAL, dokumentert", async () => {
    const { gate, version } = await gateParts();
    const primary = w.actors.aOwner;
    const handset = await phone(primary, "tel3");
    expect(await run(gate, build({ primary, second: handset, policyVersion: version }).approval, identityFor(primary, primary.device))).toEqual({ valid: true });
  });

  it("en initierende enhet som ikke finnes i tenanten er avvist (fail closed), og en databasefeil likeså", async () => {
    const { gate, version } = await gateParts();
    const primary = w.actors.aOwner;
    const handset = await phone(primary, "tel4");
    expect(await run(gate, build({ primary, second: handset, policyVersion: version }).approval, identityFor(primary, "d-finnes-ikke"))).toEqual({ valid: false, code: "second_device_invalid" });
    const throwing = new InitiatorAwareAuthorityV2Gate(
      { mode: "enforce", authority: { owner_person_id: w.ownerPersonId, owner_tenants: [w.tenantA] }, facts: new PgAuthorityFacts(db.app), registry: new PgApproverRegistryV2(db.app), consumer: new PgApprovalConsumerV2(db.app), secondDevice: verifierFor(), clock: () => NOW },
      { initiator: { distinct: () => Promise.reject(new Error("db_down")) } }
    );
    expect(await run(throwing, build({ primary, second: handset, policyVersion: version }).approval, identityFor(primary, "d-hvilken-som-helst"))).toEqual({ valid: false, code: "second_device_invalid" });
  });

  it("avslaget skrives som authority.denied (faste koder, ingen bevis) og brenner ikke engangs-ID-en", async () => {
    const { gate, version } = await gateParts();
    const primary = w.actors.aOwner;
    const handset = await phone(primary, "tel5");
    const built = build({ primary, second: handset, policyVersion: version });
    const before = (await w.audits(w.tenantA, AUTHORITY_AUDIT_TYPES.denied)).length;
    expect(await run(gate, built.approval, identityFor(primary, handset.device))).toEqual({ valid: false, code: "second_device_invalid" });
    const rows = (await w.audits(w.tenantA, AUTHORITY_AUDIT_TYPES.denied)).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "DENY", reason: "class_d_v2_second_device_invalid", tool_id: TOOL, action: ACTION });
    expect(rows[0]?.payload).toMatchObject({ stage: "approval", reasons: ["second_device_invalid"], contract: "v2" });
    expect(JSON.stringify(rows[0]?.payload)).not.toContain(built.evidence.signature);
    expect(await w.approvalRow(built.approval.nonce)).toBeUndefined();
  });

  it("uten andre-enhet-bevis er gaten identisk med MC-7s (ingen ekstra oppslag)", async () => {
    const { gate, version } = await gateParts();
    const primary = w.actors.aOwner;
    const log: string[] = [];
    const spyGate = new InitiatorAwareAuthorityV2Gate(
      { mode: "enforce", authority: { owner_person_id: w.ownerPersonId, owner_tenants: [w.tenantA] }, facts: new PgAuthorityFacts(db.app), registry: new PgApproverRegistryV2(db.app), consumer: new PgApprovalConsumerV2(db.app), secondDevice: verifierFor(), clock: () => NOW },
      { initiator: new PgInitiatorDeviceCheck(asPool(log)) }
    );
    const plainPolicy = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as AuthorityPolicy;
    const v = await w.publishPolicy(w.tenantA, plainPolicy);
    const approval = signApprovalV2(primary.privateKey, { tool_id: TOOL, action: ACTION, parameters: {}, tenant_id: primary.tenant, person_id: primary.person, approver_person_id: primary.person, approving_device_id: primary.device, policy_version: v, nonce: `nonce-${randomUUID()}`, issued_at: NOW.toISOString() });
    expect(await run(spyGate, approval, identityFor(primary, primary.device))).toEqual({ valid: true });
    expect(log).toEqual([]);
    expect(version).toBeGreaterThan(0);
    void gate;
  });
});

describe("E: nøklene og fingeravtrykket", () => {
  it("fingerprintPem er det samme avtrykket verifikatoren sammenligner (to rader med samme nøkkel har likt avtrykk)", () => {
    const pair = generateKeyPairSync("ed25519");
    expect(fingerprintPem(pemOf(pair))).toBe(fingerprintPem(pemOf(pair)));
    expect(fingerprintPem(pemOf(pair))).not.toBe(fingerprintPem(pemOf(generateKeyPairSync("ed25519"))));
  });
});
