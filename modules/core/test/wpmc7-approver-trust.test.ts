import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_DEVICE_TRUST_POLICY, DEVICE_TRUST_AUDIT_TYPES, signApproval, type DeviceTrustPolicy, type JsonValue } from "@jarvis/contracts";
import { PgApprovalStore, PgDeviceRegistry, type DeviceTrustGate } from "@jarvis/core";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { startAuthorityV2 } from "../../../apps/api/src/authority-v2-wiring.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { buildMc7World, type Mc7Actor, type Mc7World } from "./support/wpmc7-db.ts";

/**
 * WP-MC7 (lukker MC-4a sin PARTIAL for `approverFor`): enhetens tillit for en v1-godkjenner (klasse D = en `signed` handling). (A) UTEN opsjonen kjører oppslaget ORDRETT main-SQL (differensial mot den bokstavelige setningen), (B) `enforce` nekter en enhet
 * som ikke tåler klasse D og reviderer avslaget, (C) `observe` endrer ingenting og reviderer «ville nektet» (dedupet), (D) hele Policy Gateway, (E) produksjonsveien: `startAuthorityV2(...).applyToDevices(registry)` kobler tilliten på det EKTE registeret
 * (fiks-runde 1, A-F3), (F) `is_owner` er den EFFEKTIVE eieren i `enforce` (fiks-runde 1, B-M4: OS8 gjelder også v1-stien). TO tenants og flere personer pr tenant.
 */
let db: Mc3Db;
let w: Mc7World;

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();
/** En pool som observerer hver setning (og lar setninger som matcher `failOn` feile). Klientens `query` og `release` gjenopprettes ved `release`: en pool-klient forlates aldri modifisert (ellers forurenser den senere tester). */
function observedPool(real: pg.Pool, log: string[], failOn?: RegExp): pg.Pool {
  const textOf = (first: unknown): string => norm(typeof first === "string" ? first : (first as { text: string }).text);
  return {
    connect: async () => {
      const client = await real.connect();
      const originalQuery = client.query;
      const originalRelease = client.release;
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        const text = textOf(args[0]);
        log.push(text);
        if (failOn !== undefined && failOn.test(text)) return Promise.reject(new Error("simulert databasefeil"));
        return (originalQuery as (...a: unknown[]) => unknown).apply(client, args);
      };
      (client as unknown as { release: unknown }).release = (err?: boolean | Error) => {
        (client as unknown as { query: unknown }).query = originalQuery;
        (client as unknown as { release: unknown }).release = originalRelease;
        return originalRelease.call(client, err);
      };
      return client;
    }
  } as unknown as pg.Pool;
}

const MAIN_APPROVER_SQL = norm(`SELECT d.public_key_pem, d.tenant_id, d.person_id, (pt.role = 'owner') AS is_owner
           FROM devices d
           JOIN person_tenants pt ON pt.person_id = d.person_id AND pt.tenant_id = d.tenant_id
          WHERE d.device_id = $1 AND d.tenant_id = $2 AND d.revoked_at IS NULL AND d.public_key_pem IS NOT NULL`);

beforeAll(async () => {
  db = await startMc3Db("mc7a");
  w = await buildMc7World(db, "mc7a");
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const registry = (mode?: "observe" | "enforce", pool: pg.Pool = db.app): PgDeviceRegistry =>
  new PgDeviceRegistry(pool, undefined, { membershipV2: true, ...(mode !== undefined ? { approverTrust: { mode, policy: DEFAULT_DEVICE_TRUST_POLICY } } : {}) });
const audits = (tenant: string, type: string, device?: string) => w.audits(tenant, type).then((rows) => (device === undefined ? rows : rows.filter((r) => r.device_id === device)));

describe("A. uten opsjonen (flagget AV): ordrett main-SQL og uendret oppførsel", () => {
  it("setningen er BOKSTAVELIG lik main (med og uten membershipV2-tillegget), og en limited enhet kan fortsatt godkjenne (som før)", async () => {
    const log: string[] = [];
    const actor = w.actors.aOps;
    expect(await registry(undefined, observedPool(db.app, log)).approverFor(actor.device, actor.tenant)).toBeDefined();
    const select = log.find((text) => text.startsWith("SELECT d.public_key_pem"));
    expect(select).toContain(MAIN_APPROVER_SQL);
    expect(select).not.toContain("trust_state");
    expect(select).not.toContain("device_posture_evidence");
    try {
      await w.setTrust(actor, "limited");
      const device = await registry().approverFor(actor.device, actor.tenant);
      expect(device?.person_id).toBe(actor.person);
      expect(device?.tenant_id).toBe(actor.tenant);
      expect(await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).toHaveLength(0);
      expect(await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.would_deny, actor.device)).toHaveLength(0);
    } finally {
      await w.restore(actor);
    }
  });
});

describe("B. enforce", () => {
  it("trusted med verifisert innrullingsmåte godkjennes for alle personer i begge tenants; `is_owner` er uendret", async () => {
    for (const actor of [w.actors.aOwner, w.actors.aFin, w.actors.aAud, w.actors.aOps, w.actors.bOwner, w.actors.bFin, w.actors.bAud, w.actors.multiA, w.actors.multiB]) {
      const device = await registry("enforce").approverFor(actor.device, actor.tenant);
      expect(device, actor.key).toBeDefined();
      expect(device?.person_id).toBe(actor.person);
      expect(device?.is_owner, actor.key).toBe(actor.roles.includes("owner"));
    }
  });

  it("limited nektes og revideres (`device.trust_denied`, overflate approver, kun faste koder); gjenopprettet tillit virker igjen; andre personer og tenant påvirkes ikke", async () => {
    const actor = w.actors.bFin;
    try {
      await w.setTrust(actor, "limited");
      expect(await registry("enforce").approverFor(actor.device, actor.tenant)).toBeUndefined();
      const rows = await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.at(-1)).toMatchObject({ decision: "DENY", reason: "device_trust_limited", person_id: actor.person });
      expect(rows.at(-1)?.payload).toMatchObject({ mode: "enforce", surface: "approver", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" });
      expect(JSON.stringify(rows.at(-1)?.payload)).not.toContain(actor.device);
      // naboene (samme tenant og den andre tenanten) er upåvirket
      expect(await registry("enforce").approverFor(w.actors.bOwner.device, w.tenantB)).toBeDefined();
      expect(await registry("enforce").approverFor(w.actors.aFin.device, w.tenantA)).toBeDefined();
      await w.setTrust(actor, "trusted");
      expect(await registry("enforce").approverFor(actor.device, actor.tenant)).toBeDefined();
    } finally {
      await w.restore(actor);
    }
  });

  it("enforce: HVER nektelse revideres (ingen dedupe som i observe): tre nektelser av samme enhet gir tre `device.trust_denied`-rader", async () => {
    const actor = w.actors.bFin;
    try {
      await w.setTrust(actor, "limited");
      const before = (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length;
      const reg = registry("enforce");
      for (let i = 0; i < 3; i += 1) expect(await reg.approverFor(actor.device, actor.tenant)).toBeUndefined();
      expect((await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length).toBe(before + 3);
    } finally {
      await w.restore(actor);
    }
  });

  it("en enhet uten verifisert innrullingsmåte (posture mangler) kan ikke godkjenne klasse D; med innrullingsmåte kan den", async () => {
    const actor = w.actors.aAud;
    try {
      await w.setDeviceKind(actor, "legacy_unknown", "unclassified");
      expect(await registry("enforce").approverFor(actor.device, actor.tenant)).toBeUndefined();
      expect((await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).at(-1)?.reason).toBe("device_posture_missing");
      await w.setDeviceKind(actor, "iphone", "enrollment_ticket");
      expect(await registry("enforce").approverFor(actor.device, actor.tenant)).toBeDefined();
    } finally {
      await w.setDeviceKind(actor, "iphone", "trusted_provisioning");
      await w.restore(actor);
    }
  });

  it("en tilbakekalt enhet og en enhet i en annen tenant finnes ikke (uendret)", async () => {
    const extra = await w.addDevice(w.actors.aOps, "gone");
    await w.setTrust(extra, "revoked");
    expect(await registry("enforce").approverFor(extra.device, extra.tenant)).toBeUndefined();
    expect(await registry("enforce").approverFor(w.actors.aOwner.device, w.tenantB)).toBeUndefined();
  });

  it("en revisjonsfeil endrer aldri avgjørelsen (enforce nekter uansett)", async () => {
    const actor = w.actors.aOps;
    try {
      await w.setTrust(actor, "limited");
      const log: string[] = [];
      const flaky = observedPool(db.app, log, /INSERT INTO audit_events/);
      expect(await registry("enforce", flaky).approverFor(actor.device, actor.tenant)).toBeUndefined();
      // revisjonsforsøket ble gjort (og feilet), og avgjørelsen er uendret
      expect(log.some((text) => /INSERT INTO audit_events/.test(text))).toBe(true);
    } finally {
      await w.restore(actor);
    }
  });
});

describe("C. observe", () => {
  it("ingen atferdsendring (en limited enhet godkjennes fortsatt), og `device.trust_would_deny` skrives høyst én gang pr vindu pr enhet/årsak", async () => {
    const actor = w.actors.aFin;
    const reg = registry("observe");
    try {
      await w.setTrust(actor, "limited");
      for (let i = 0; i < 4; i += 1) expect((await reg.approverFor(actor.device, actor.tenant))?.person_id).toBe(actor.person);
      const rows = await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.would_deny, actor.device);      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "device_trust_limited" });
      expect(rows[0]?.payload).toMatchObject({ mode: "observe", surface: "approver", class: "D" });
      expect(await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).toHaveLength(0);
    } finally {
      await w.restore(actor);
    }
  });

  it("en trusted enhet gir ingen revisjonsrad i observe", async () => {
    const actor = w.actors.bOwner;
    const before = (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.would_deny, actor.device)).length;
    expect(await registry("observe").approverFor(actor.device, actor.tenant)).toBeDefined();
    expect((await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.would_deny, actor.device)).length).toBe(before);
  });
});

const v1For = (approver: Mc7Actor, requester: Mc7Actor, nonce: string) =>
  signApproval(approver.privateKey, {
    tool_id: "home-assistant", action: "unlock_front_door", parameters: { door: "front" } as Record<string, JsonValue>, tenant_id: approver.tenant, person_id: requester.person,
    approver_person_id: approver.person, approving_device_id: approver.device, nonce
  });
const gateway = (mode?: "observe" | "enforce", world: Mc7World = w): PolicyGateway =>
  new PolicyGateway({
    devices: registry(mode), nonces: new PgApprovalStore(db.app), killSwitch: new KillSwitch(),
    authority: { owner_person_id: world.ownerPersonId, owner_tenants: [world.tenantA] }
  });
const v1Call = { tool_id: "home-assistant", action: "unlock_front_door", capability_class: "D", parameters: { door: "front" } } as const;
const ask = async (policy: PolicyGateway, requester: Mc7Actor, approver: Mc7Actor, nonce: string): Promise<string> => {
  const result = await policy.authorize({
    identity: { person_id: requester.person, tenant_id: requester.tenant, memory_space_id: "home", session_id: `sess-${requester.key}`, device_id: requester.device, channel: "web", auth_strength: "active" },
    toolCall: v1Call, approval: v1For(approver, requester, nonce)
  });
  return `${result.decision} ${result.reason}`;
};

describe("D. v1-godkjenninger gjennom Policy Gateway", () => {
  it("scoped klasse D (tenant B): en v1-godkjenning fra en trusted enhet virker; fra en limited enhet nektes den i enforce (unknown_device) men ikke i observe/uten opsjon", async () => {
    // tenant B: bFin har ikke eier-etiketten (`role = member`), så eieren er godkjenneren (v1 krever en eier-enhet)
    const approver = w.actors.bOwner;
    const requester = w.actors.bFin;
    expect(await ask(gateway("enforce"), requester, approver, `nonce-v1-trusted-${Date.now()}-aaaa`)).toBe("ALLOW class_d_valid_signed_approval");
    try {
      await w.setTrust(approver, "limited");
      expect(await ask(gateway("enforce"), requester, approver, `nonce-v1-limited-${Date.now()}-bbbb`)).toBe("DENY class_d_unknown_device");
      expect(await ask(gateway("observe"), requester, approver, `nonce-v1-observe-${Date.now()}-cccc`)).toBe("ALLOW class_d_valid_signed_approval");
      expect(await ask(gateway(), requester, approver, `nonce-v1-off-${Date.now()}-dddd`)).toBe("ALLOW class_d_valid_signed_approval");
    } finally {
      await w.restore(approver);
    }
  });

  it("samme enhets-ID-mønster i to tenants: tillitstilstanden til tenant A sin eier påvirker aldri tenant B sin eier", async () => {
    const aOwner = w.actors.aOwner;
    const bOwner = w.actors.bOwner;
    try {
      await w.setTrust(aOwner, "limited");
      expect(await registry("enforce").approverFor(aOwner.device, aOwner.tenant)).toBeUndefined();
      expect(await registry("enforce").approverFor(bOwner.device, bOwner.tenant)).toBeDefined();
    } finally {
      await w.restore(aOwner);
    }
  });
});

describe("E. produksjonsveien (fiks-runde 1, A-F3): startAuthorityV2(...).applyToDevices(registry) kobler tilliten på det EKTE registeret", () => {
  const STRICT_POLICY: DeviceTrustPolicy = {
    ...DEFAULT_DEVICE_TRUST_POLICY,
    required_evidence: { ...DEFAULT_DEVICE_TRUST_POLICY.required_evidence, D: ["attestation"] }
  };
  const runtimeFor = (mode: "off" | "observe" | "enforce", trustPolicy?: DeviceTrustPolicy) =>
    startAuthorityV2({
      pool: db.app,
      authority: { owner_person_id: w.ownerPersonId, owner_tenants: [w.tenantA] },
      env: mode === "off" ? {} : { JARVIS_MC_AUTHORITY_V2: mode },
      log: () => undefined,
      ...(trustPolicy !== undefined ? { deviceTrust: { service: { policy: trustPolicy } as unknown as DeviceTrustGate } } : {})
    });
  /** Registeret slik api og worker bygger det (konstruktørkallet uten `approverTrust`), deretter oppstartskoblingen. */
  const wired = async (mode: "off" | "observe" | "enforce", trustPolicy?: DeviceTrustPolicy): Promise<PgDeviceRegistry> => {
    const registryFromMain = new PgDeviceRegistry(db.app, undefined, { membershipV2: true });
    (await runtimeFor(mode, trustPolicy)).applyToDevices(registryFromMain);
    return registryFromMain;
  };

  it("enforce: en limited enhet er IKKE en godkjenner via registeret koblet av oppstarten (og avslaget revideres); trusted virker; uten koblingen (konstruktøren alene) kan den fortsatt", async () => {
    const actor = w.actors.bFin;
    try {
      const registryFromMain = new PgDeviceRegistry(db.app, undefined, { membershipV2: true });
      await w.setTrust(actor, "limited");
      expect((await registryFromMain.approverFor(actor.device, actor.tenant))?.person_id, "uten koblingen").toBe(actor.person);
      (await runtimeFor("enforce")).applyToDevices(registryFromMain);
      const before = (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length;
      expect(await registryFromMain.approverFor(actor.device, actor.tenant)).toBeUndefined();
      expect((await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length).toBe(before + 1);
      await w.setTrust(actor, "trusted");
      expect((await registryFromMain.approverFor(actor.device, actor.tenant))?.person_id).toBe(actor.person);
    } finally {
      await w.restore(actor);
    }
  });

  it("observe: koblingen endrer ingen avgjørelse (en limited enhet godkjennes fortsatt) og skriver kun `device.trust_would_deny`", async () => {
    const actor = w.actors.aFin;
    try {
      const registryFromMain = await wired("observe");
      await w.setTrust(actor, "limited");
      const deniedBefore = (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length;
      const wouldBefore = (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.would_deny, actor.device)).length;
      expect((await registryFromMain.approverFor(actor.device, actor.tenant))?.person_id).toBe(actor.person);
      expect((await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.would_deny, actor.device)).length).toBe(wouldBefore + 1);
      expect((await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length).toBe(deniedBefore);
    } finally {
      await w.restore(actor);
    }
  });

  it("off (flagget AV): applyToDevices er en no-op - en limited enhet godkjennes som på main og INGEN tillitsrevisjon skrives", async () => {
    const actor = w.actors.aOps;
    try {
      const registryFromMain = await wired("off");
      await w.setTrust(actor, "limited");
      const total = async (): Promise<number> => (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length + (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.would_deny, actor.device)).length;
      const before = await total();
      expect((await registryFromMain.approverFor(actor.device, actor.tenant))?.person_id).toBe(actor.person);
      expect(await total()).toBe(before);
    } finally {
      await w.restore(actor);
    }
  });

  it("tillitspolicyen er den MC-4a-tjenesten bruker (`deviceTrust.service.policy`), ikke en kopi: en strengere policy (D krever attestering) nekter en trusted enhet uten attestering, standardpolicyen godtar den", async () => {
    const actor = w.actors.bOwner;
    const strict = await wired("enforce", STRICT_POLICY);
    const standard = await wired("enforce");
    const before = (await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device)).length;
    expect(await strict.approverFor(actor.device, actor.tenant)).toBeUndefined();
    const rows = await audits(actor.tenant, DEVICE_TRUST_AUDIT_TYPES.denied, actor.device);
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)?.reason).toBe("device_posture_missing");
    expect((await standard.approverFor(actor.device, actor.tenant))?.person_id).toBe(actor.person);
  });

  it("setApproverTrust er den ENE veien: et register uten kall er uberørt, og et kall gjelder for den instansen (ikke globalt)", async () => {
    const actor = w.actors.bFin;
    try {
      await w.setTrust(actor, "limited");
      const wiredRegistry = await wired("enforce");
      const untouched = new PgDeviceRegistry(db.app, undefined, { membershipV2: true });
      expect(await wiredRegistry.approverFor(actor.device, actor.tenant)).toBeUndefined();
      expect((await untouched.approverFor(actor.device, actor.tenant))?.person_id).toBe(actor.person);
    } finally {
      await w.restore(actor);
    }
  });
});

describe("F. B-M4 (fiks-runde 1, OS8 på v1-stien): `is_owner` er den EFFEKTIVE eieren i enforce (typede roller vinner); uten opsjonen og i observe er den ordrett main", () => {
  /** `legacy` = `(pt.role = 'owner')` (main); `effective` = typede roller vinner, ellers kun den eldre etiketten (`effectiveOrgRoles`). */
  const CASES: ReadonlyArray<{ label: string; role: string; typed: string[]; legacy: boolean; effective: boolean }> = [
    { label: "eier-etikett uten typede roller (rad fra før MC-2)", role: "owner", typed: [], legacy: true, effective: true },
    { label: "eier-etikett + typet owner", role: "owner", typed: ["owner"], legacy: true, effective: true },
    { label: "eier-etikett + KUN viewer_auditor (reviewerens funn)", role: "owner", typed: ["viewer_auditor"], legacy: true, effective: false },
    { label: "eier-etikett + admin", role: "owner", typed: ["admin"], legacy: true, effective: false },
    { label: "eier-etikett + system", role: "owner", typed: ["system"], legacy: true, effective: false },
    { label: "eier-etikett + admin og owner", role: "owner", typed: ["admin", "owner"], legacy: true, effective: true },
    { label: "member uten typede roller", role: "member", typed: [], legacy: false, effective: false },
    { label: "member + typet owner (typede roller vinner)", role: "member", typed: ["owner"], legacy: false, effective: true },
    { label: "member + viewer_auditor", role: "member", typed: ["viewer_auditor"], legacy: false, effective: false },
    { label: "delegate uten typede roller", role: "delegate", typed: [], legacy: false, effective: false }
  ];

  it("tabellen: uten opsjonen og i observe gir `is_owner` den eldre etiketten (main); i enforce de effektive rollene", async () => {
    let index = 0;
    for (const c of CASES) {
      index += 1;
      const member = await w.addMember(w.tenantA, `f4-${index}`, c.role, c.typed);
      expect((await registry().approverFor(member.device, member.tenant))?.is_owner, `${c.label}: uten opsjon`).toBe(c.legacy);
      expect((await registry("observe").approverFor(member.device, member.tenant))?.is_owner, `${c.label}: observe`).toBe(c.legacy);
      expect((await registry("enforce").approverFor(member.device, member.tenant))?.is_owner, `${c.label}: enforce`).toBe(c.effective);
    }
  });

  it("differensial: SQL-en er ordrett main uten opsjonen; i observe kun med tillitskolonner lagt til (samme is_owner-uttrykk); i enforce er KUN is_owner-uttrykket byttet", async () => {
    const actor = w.actors.aOps;
    const statement = async (mode?: "observe" | "enforce"): Promise<string> => {
      const log: string[] = [];
      expect(await registry(mode, observedPool(db.app, log)).approverFor(actor.device, actor.tenant)).toBeDefined();
      const select = log.find((text) => text.startsWith("SELECT d.public_key_pem"));
      expect(select).toBeDefined();
      return select as string;
    };
    const off = await statement();
    const observe = await statement("observe");
    const enforce = await statement("enforce");
    expect(off).toContain(MAIN_APPROVER_SQL);
    expect(off).not.toMatch(/org_roles|cardinality/);
    expect(observe).toContain("(pt.role = 'owner') AS is_owner, d.trust_state");
    expect(observe).not.toMatch(/org_roles|cardinality/);
    const effective = "('owner' = ANY(pt.org_roles) OR (cardinality(pt.org_roles) = 0 AND pt.role = 'owner'))";
    expect(enforce).toContain(`${effective} AS is_owner, d.trust_state`);
    expect(enforce).not.toContain("(pt.role = 'owner') AS is_owner");
    // utenom is_owner-uttrykket er observe og enforce identiske
    expect(enforce.replace(effective, "(pt.role = 'owner')")).toBe(observe);
  });

  it("OS8 hele veien (reviewerens V1 snudd): en person med typede roller [viewer_auditor] og eier-etikett kan IKKE godkjenne en klasse D-handling med en v1-godkjenning i enforce (`approver_not_owner`); i observe og uten opsjonen gjelder main (ALLOW)", async () => {
    const viewerOwner = await w.addMember(w.tenantA, "f4-viewer", "owner", ["viewer_auditor"]);
    const requester = w.actors.aFin;
    expect(await ask(gateway("enforce"), requester, viewerOwner, `nonce-os8-enforce-${Date.now()}-aaaa`)).toBe("DENY class_d_approver_not_owner");
    expect(await ask(gateway("observe"), requester, viewerOwner, `nonce-os8-observe-${Date.now()}-bbbb`)).toBe("ALLOW class_d_valid_signed_approval");
    expect(await ask(gateway(), requester, viewerOwner, `nonce-os8-off-${Date.now()}-cccc`)).toBe("ALLOW class_d_valid_signed_approval");
    // en ekte eier (typet owner) er fortsatt en gyldig v1-godkjenner i enforce
    expect(await ask(gateway("enforce"), requester, w.actors.aOwner, `nonce-os8-owner-${Date.now()}-dddd`)).toBe("ALLOW class_d_valid_signed_approval");
  });
});
