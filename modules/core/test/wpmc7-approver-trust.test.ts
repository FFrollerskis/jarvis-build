import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_DEVICE_TRUST_POLICY, DEVICE_TRUST_AUDIT_TYPES, signApproval, type JsonValue } from "@jarvis/contracts";
import { PgApprovalStore, PgDeviceRegistry } from "@jarvis/core";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { buildMc7World, type Mc7Actor, type Mc7World } from "./support/wpmc7-db.ts";

/**
 * WP-MC7 (lukker MC-4a sin PARTIAL for `approverFor`): enhetens tillit for en v1-godkjenner (klasse D = en `signed` handling). (A) UTEN opsjonen kjører oppslaget ORDRETT main-SQL (differensial mot den bokstavelige setningen), (B) `enforce` nekter en enhet
 * som ikke tåler klasse D og reviderer avslaget, (C) `observe` endrer ingenting og reviderer «ville nektet» (dedupet), (D) hele Policy Gateway. TO tenants og flere personer pr tenant.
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

describe("D. v1-godkjenninger gjennom Policy Gateway", () => {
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
  const call = { tool_id: "home-assistant", action: "unlock_front_door", capability_class: "D", parameters: { door: "front" } } as const;
  const ask = async (policy: PolicyGateway, requester: Mc7Actor, approver: Mc7Actor, nonce: string): Promise<string> => {
    const result = await policy.authorize({
      identity: { person_id: requester.person, tenant_id: requester.tenant, memory_space_id: "home", session_id: `sess-${requester.key}`, device_id: requester.device, channel: "web", auth_strength: "active" },
      toolCall: call, approval: v1For(approver, requester, nonce)
    });
    return `${result.decision} ${result.reason}`;
  };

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
