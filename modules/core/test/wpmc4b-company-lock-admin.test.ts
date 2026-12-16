import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPANY_LOCK_AUDIT_TYPES, COMPANY_LOCK_DEFAULT_THRESHOLDS, DEFAULT_ORG_LOCK_POLICY, orgLockPolicyDigest, type OrgLockPolicy } from "@jarvis/contracts";
import { CompanyLockAdminService, CompanyLockService, withTenantTransaction } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { newSigningCast } from "./support/wpmc4a-db.ts";
import { auditOf } from "./support/wpmc4b-db.ts";

/**
 * WP-MC4b K3: ADMIN-banen for Company Lock mot EKTE Postgres: sette tier (lukket vokabular, idempotent, revidert), publisere en lock-policy (versjonert, KUN strammere enn kode-standarden, begrunnelsen skannet for hemmeligheter, revisjon uten innhold), lese status, og at
 * runtime-tjenesten ser det admin publiserte (ende-til-ende: tier og policy leses i ÉN setning).
 */
let db: Mc3Db;
let admin: pg.Pool;
let fx: Fixtures;
let service: CompanyLockAdminService;

beforeAll(async () => {
  db = await startMc3Db("mc4bla");
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bla");
  service = new CompanyLockAdminService({ adminPool: admin });
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const tightened = (idle: number): OrgLockPolicy => ({
  policy_format: 1, tiers: { standard: COMPANY_LOCK_DEFAULT_THRESHOLDS.standard, elevated: { ...COMPANY_LOCK_DEFAULT_THRESHOLDS.elevated, idle_lock_s: idle }, high: COMPANY_LOCK_DEFAULT_THRESHOLDS.high }
});
async function org(profile: boolean) {
  const cast = await newSigningCast(db, "mc4bla");
  return fx.addOrg(cast, profile ? { profile: { relation: "external", tier: null } } : {});
}

describe("A: tier", () => {
  it("setter, endrer og fjerner tieren (idempotent, revidert med fra og til), og avviser alt utenfor det lukkede vokabularet, en ugyldig aktør og en tenant uten profil", async () => {
    const o = await org(true);
    expect(await service.setTier({ tenant_id: o.tenant, tier: "elevated" })).toEqual({ ok: true, changed: true, from: null, to: "elevated" });
    expect(await service.setTier({ tenant_id: o.tenant, tier: "elevated" })).toEqual({ ok: true, changed: false, from: "elevated", to: "elevated" });
    expect(await service.setTier({ tenant_id: o.tenant, tier: "high", by: "person:eier-1" })).toEqual({ ok: true, changed: true, from: "elevated", to: "high" });
    expect(await service.setTier({ tenant_id: o.tenant, tier: null })).toEqual({ ok: true, changed: true, from: "high", to: null });
    expect((await admin.query("SELECT security_tier FROM organizations WHERE tenant_id = $1", [o.tenant])).rows[0].security_tier).toBeNull();
    const audit = await auditOf(db, o.tenant, COMPANY_LOCK_AUDIT_TYPES.tier_set);
    expect(audit.map((a) => a.payload)).toEqual([{ from: null, to: "elevated", by: "system:operator_cli" }, { from: "elevated", to: "high", by: "person:eier-1" }, { from: "high", to: null, by: "system:operator_cli" }]);
    expect(audit.every((a) => a.person_id === "system" && a.decision === "ALLOW" && a.reason === "tier_set")).toBe(true);
    for (const tier of ["ekstrem", "High", "tier_1", "", 5, undefined, "standard "]) expect(await service.setTier({ tenant_id: o.tenant, tier }), String(tier)).toEqual({ ok: false, code: "input_invalid" });
    for (const by of ["eier", "person:", "system:STOR", "person:" + "x".repeat(129)]) expect(await service.setTier({ tenant_id: o.tenant, tier: "high", by }), by).toEqual({ ok: false, code: "input_invalid" });
    expect(await service.setTier({ tenant_id: "T ugyldig", tier: "high" })).toEqual({ ok: false, code: "input_invalid" });
    expect(await service.setTier({ tenant_id: "t-finnes-ikke", tier: "high" })).toEqual({ ok: false, code: "not_found" });
    const noProfile = await org(false);
    expect(await service.setTier({ tenant_id: noProfile.tenant, tier: "high" })).toEqual({ ok: false, code: "no_organization_profile" });
  });
});

describe("B: policy", () => {
  it("publiserer versjon 1 og 2 (supersedes følger), kontrollsummen er den kanoniske, revisjonen har kun faste felt, og policyen kan leses av runtime-rollen", async () => {
    const o = await org(true);
    const first = await service.publishPolicy({ tenant_id: o.tenant, policy: DEFAULT_ORG_LOCK_POLICY, reason: "Utgangspunkt" });
    expect(first).toEqual({ ok: true, version: 1, supersedes: null, policy_digest: orgLockPolicyDigest(DEFAULT_ORG_LOCK_POLICY) });
    const second = await service.publishPolicy({ tenant_id: o.tenant, policy: tightened(120), reason: "Kortere inaktivitet", by: "person:eier-1" });
    expect(second).toEqual({ ok: true, version: 2, supersedes: 1, policy_digest: orgLockPolicyDigest(tightened(120)) });
    const rows = (await admin.query("SELECT version, supersedes, created_by, reason FROM org_lock_policies WHERE tenant_id = $1 ORDER BY version", [o.tenant])).rows;
    expect(rows).toEqual([{ version: 1, supersedes: null, created_by: "system:operator_cli", reason: "Utgangspunkt" }, { version: 2, supersedes: 1, created_by: "person:eier-1", reason: "Kortere inaktivitet" }]);
    const audit = await auditOf(db, o.tenant, COMPANY_LOCK_AUDIT_TYPES.policy_published);
    expect(audit.map((a) => [a.reason, a.payload])).toEqual([["policy_seeded", { version: 1, supersedes: null, policy_digest: first.ok ? first.policy_digest : "" }], ["policy_published", { version: 2, supersedes: 1, policy_digest: second.ok ? second.policy_digest : "" }]]);
    expect(JSON.stringify(audit)).not.toContain("Kortere");
    // ende-til-ende: runtime-tjenesten leser tier og policy i ÉN setning, og policyen er den publiserte
    expect(await service.setTier({ tenant_id: o.tenant, tier: "elevated" })).toMatchObject({ ok: true });
    const lock = new CompanyLockService({ mode: "enforce" });
    const context = await withTenantTransaction(db.app, o.tenant, (client) => lock.readContextOn(client, o.tenant));
    expect(context.tier_raw).toBe("elevated");
    expect(context.policy).toEqual(tightened(120));
    expect(context.policy_unreadable).toBe(false);
  });

  it("avviser en policy som er løsere enn kode-standarden, i feil format eller med ukjente nøkler (ingenting skrives), og en tom eller ikke-streng begrunnelse", async () => {
    const o = await org(true);
    const looser = tightened(600);
    const loosest: OrgLockPolicy = { ...tightened(120), tiers: { ...tightened(120).tiers, elevated: { ...tightened(120).tiers.elevated, idle_lock_s: null } } };
    const standardLock: OrgLockPolicy = { ...tightened(120), tiers: { ...tightened(120).tiers, standard: { ...COMPANY_LOCK_DEFAULT_THRESHOLDS.standard, idle_lock_s: 600 } } };
    expect(await service.publishPolicy({ tenant_id: o.tenant, policy: looser, reason: "x" })).toEqual({ ok: false, code: "policy_looser_than_default" });
    expect(await service.publishPolicy({ tenant_id: o.tenant, policy: loosest, reason: "x" })).toEqual({ ok: false, code: "policy_looser_than_default" });
    expect(await service.publishPolicy({ tenant_id: o.tenant, policy: standardLock, reason: "x" })).toEqual({ ok: false, code: "policy_looser_than_default" });
    for (const policy of [null, [], "tekst", {}, { policy_format: 2, tiers: {} }, { ...tightened(120), extra: 1 }, { policy_format: 1, tiers: { standard: {}, elevated: {}, high: {} } }]) {
      expect(await service.publishPolicy({ tenant_id: o.tenant, policy, reason: "x" }), JSON.stringify(policy)).toEqual({ ok: false, code: "policy_invalid" });
    }
    for (const reason of ["", "   ", 5, null, undefined]) expect(await service.publishPolicy({ tenant_id: o.tenant, policy: tightened(120), reason }), String(reason)).toEqual({ ok: false, code: "reason_invalid" });
    expect(await service.publishPolicy({ tenant_id: "T ugyldig", policy: tightened(120), reason: "x" })).toEqual({ ok: false, code: "input_invalid" });
    expect(await service.publishPolicy({ tenant_id: o.tenant, policy: tightened(120), reason: "x", by: "hvem som helst" })).toEqual({ ok: false, code: "input_invalid" });
    expect(await service.publishPolicy({ tenant_id: "t-finnes-ikke", policy: tightened(120), reason: "x" })).toEqual({ ok: false, code: "tenant_not_found" });
    expect((await admin.query("SELECT count(*)::int AS n FROM org_lock_policies WHERE tenant_id = $1", [o.tenant])).rows[0].n).toBe(0);
  });

  it("begrunnelsen skannes for hemmeligheter FØR den kuttes (en hemmelighet som krysser kuttgrensen blir aldri liggende), og to samtidige publiseringer gir nøyaktig én versjon (den andre er version_conflict)", async () => {
    const o = await org(true);
    const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
    const reason = `${"a".repeat(480)} ${token} slutt`;
    const out = await service.publishPolicy({ tenant_id: o.tenant, policy: tightened(120), reason });
    expect(out.ok).toBe(true);
    const stored = (await admin.query("SELECT reason FROM org_lock_policies WHERE tenant_id = $1", [o.tenant])).rows[0].reason as string;
    expect(stored.length).toBeLessThanOrEqual(500);
    expect(stored).not.toContain("ghp_A1b2");
    expect(stored).not.toContain(token.slice(0, 12));
    // Løpet mot den unike (tenant, versjon)-indeksen, gjort deterministisk: en åpen transaksjon har satt inn versjon 2 (ikke committet) mens publiseringen leser «forrige = 1» og prøver samme versjon. Vi venter til publiseringen faktisk står og venter på låsen
    // FØR vi committer, så utfallet ikke avhenger av timing.
    const racing = await org(true);
    expect((await service.publishPolicy({ tenant_id: racing.tenant, policy: tightened(120), reason: "a" })).ok).toBe(true);
    const holder = await admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 2, $2::jsonb, $3, 'system:test', 'holder', 1)", [racing.tenant, JSON.stringify(tightened(150)), orgLockPolicyDigest(tightened(150))]);
      const pending = service.publishPolicy({ tenant_id: racing.tenant, policy: tightened(100), reason: "b" });
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()");
        if ((waiting.rowCount ?? 0) > 0) break;
        if (Date.now() > deadline) throw new Error("publish_never_waited_on_the_lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await holder.query("COMMIT");
      expect(await pending).toEqual({ ok: false, code: "version_conflict" });
    } finally {
      holder.release();
    }
    expect((await admin.query("SELECT version FROM org_lock_policies WHERE tenant_id = $1 ORDER BY version", [racing.tenant])).rows.map((r) => r.version)).toEqual([1, 2]);
    // og et nytt forsøk etter løpet får versjon 3 (aldri et hull eller en duplikat)
    expect((await service.publishPolicy({ tenant_id: racing.tenant, policy: tightened(110), reason: "c" }))).toMatchObject({ ok: true, version: 3, supersedes: 2 });
  });
});

describe("C: status", () => {
  it("viser tier (rå og effektiv), versjonene med lesbarhet og den gjeldende policyen; en uleselig versjon vises og gir kode-standarden; en ukjent tenant er null; en tenant uten profil har ingen tier", async () => {
    const o = await org(true);
    await service.setTier({ tenant_id: o.tenant, tier: "high" });
    await service.publishPolicy({ tenant_id: o.tenant, policy: tightened(120), reason: "x" });
    const status = await service.status(o.tenant);
    expect(status).toMatchObject({ tenant_id: o.tenant, tier_raw: "high", tier_effective: "high", unknown_tier: false, has_organization_profile: true, policy: tightened(120) });
    expect(status?.versions.map((v) => [v.version, v.readable])).toEqual([[1, true]]);
    // en rad med feil kontrollsum settes inn som admin (databasen sjekker kun rammen): den er uleselig, og policyen er kode-standarden
    await admin.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 2, $2::jsonb, $3, 'system:test', 'feil kontrollsum', 1)", [o.tenant, JSON.stringify(tightened(90)), "0".repeat(64)]);
    const broken = await service.status(o.tenant);
    expect(broken?.versions.map((v) => [v.version, v.readable])).toEqual([[1, true], [2, false]]);
    // (B-L3) den uleselige siste versjonen hoppes over: den siste LESBARE versjonen (v1) gjelder, ikke kode-standarden
    expect(broken?.policy).toEqual(tightened(120));
    expect(broken?.policy_version).toBe(1);
    // ingen lesbare versjoner: kode-standarden
    const allBroken = await org(true);
    await admin.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason) VALUES ($1, 1, $2::jsonb, $3, 'system:test', 'feil kontrollsum')", [allBroken.tenant, JSON.stringify(tightened(90)), "0".repeat(64)]);
    expect(await service.status(allBroken.tenant)).toMatchObject({ policy: null, policy_version: null, versions: [{ version: 1, readable: false }] });
    expect(await service.status("t-finnes-ikke")).toBeNull();
    expect(await service.status("T ugyldig")).toBeNull();
    const noProfile = await org(false);
    expect(await service.status(noProfile.tenant)).toMatchObject({ tier_raw: null, tier_effective: "standard", has_organization_profile: false, versions: [], policy: null });
  });
});

describe("D: tier utenfor vokabularet (A-L3)", () => {
  it("`listInvalidTiers` finner organisasjoner med en tier utenfor vokabularet (kun lesing); en NOT VALID vokabular-CHECK avviser ALLE oppdateringer av raden til `setTier` har rettet verdien; deretter er listen tom for tenanten", async () => {
    const bad = await org(true);
    const fine = await org(true);
    await service.setTier({ tenant_id: fine.tenant, tier: "elevated" });
    const baseline = (await service.listInvalidTiers()).map((r) => r.tenant_id);
    expect(baseline).not.toContain(bad.tenant);
    // slik en eksisterende rad med en ukjent tier ville stått etter en migrering der CHECK-en ble stående NOT VALID
    await admin.query("ALTER TABLE organizations DROP CONSTRAINT organizations_security_tier_vocab_ck");
    try {
      await admin.query("UPDATE organizations SET security_tier = $2 WHERE tenant_id = $1", [bad.tenant, "tier_x".padEnd(32, "y")]);
      await admin.query("ALTER TABLE organizations ADD CONSTRAINT organizations_security_tier_vocab_ck CHECK (security_tier IS NULL OR security_tier IN ('standard', 'elevated', 'high')) NOT VALID");
      const listed = await service.listInvalidTiers();
      const row = listed.find((r) => r.tenant_id === bad.tenant);
      expect(row).toBeDefined();
      expect(row?.tier_raw).toBe("tier_x".padEnd(32, "y"));
      expect(listed.some((r) => r.tenant_id === fine.tenant)).toBe(false);
      expect(await service.status(bad.tenant)).toMatchObject({ unknown_tier: true, tier_effective: "high" });
      // ALLE oppdateringer av raden avvises (selv en uten endring) til verdien er rettet
      await expect(admin.query("UPDATE organizations SET lifecycle_state = lifecycle_state WHERE tenant_id = $1", [bad.tenant])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("organizations_security_tier_vocab_ck") });
      // set-tier retter den (oppdateringen setter en gyldig verdi), og raden er ikke lenger i listen
      expect(await service.setTier({ tenant_id: bad.tenant, tier: "high" })).toMatchObject({ ok: true, changed: true, to: "high" });
      expect((await service.listInvalidTiers()).some((r) => r.tenant_id === bad.tenant)).toBe(false);
      await admin.query("UPDATE organizations SET lifecycle_state = lifecycle_state WHERE tenant_id = $1", [bad.tenant]);
    } finally {
      await admin.query("ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_security_tier_vocab_ck");
      await admin.query("ALTER TABLE organizations ADD CONSTRAINT organizations_security_tier_vocab_ck CHECK (security_tier IS NULL OR security_tier IN ('standard', 'elevated', 'high')) NOT VALID");
      await admin.query("ALTER TABLE organizations VALIDATE CONSTRAINT organizations_security_tier_vocab_ck");
    }
  });
});
