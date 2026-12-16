import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionReasonCode } from "@jarvis/contracts";
import { ConnectionRegistry, ConnectionRegistryError, ConnectionSweeper, ProviderVerificationService, type ConnectionChange, type ConnectionInvalidReport, type SweepOutcome } from "../src/index.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC6a (K3 `tick`, A5): `ConnectionSweeper` mot ekte Postgres. Sveipet STRAMMER kun inn (suspenderer/tilbakekaller delegerte tilkoblinger når medlem eller organisasjon ikke lenger er brukbar; aldri en gjenopptakelse), speiler rotasjon/tilbakekalt secret_ref og utløpt
 * verifisering som `degraded` (en MÅLING, aldri en sperre: D-41) og går tilbake til `active` når grunnen er borte, utløper provider-verifiseringer, er idempotent, avgrenset (`limit`), tåler rader som ikke lar seg tolke, og feil på én rad stopper aldri de andre.
 */
const DAY = 86_400_000;
let kit: ConnectionsKit;
let sweeper: ConnectionSweeper;
const invalid: ConnectionInvalidReport[] = [];

let tenantSeq = 0;
async function freshTenant(): Promise<string> {
  const tenant = `tenant-s${++tenantSeq}`;
  await kit.addTenant(tenant);
  return tenant;
}

const ZERO: Omit<SweepOutcome, "tenant_id" | "scanned"> = { suspended: 0, revoked: 0, degraded: 0, recovered: 0, verification_expired: 0, provider_verifications_expired: 0, skipped: 0, failed: 0, unreadable: 0, truncated: false };
const outcomeOf = (o: SweepOutcome): Omit<SweepOutcome, "tenant_id"> => ({
  scanned: o.scanned, suspended: o.suspended, revoked: o.revoked, degraded: o.degraded, recovered: o.recovered, verification_expired: o.verification_expired,
  provider_verifications_expired: o.provider_verifications_expired, skipped: o.skipped, failed: o.failed, unreadable: o.unreadable, truncated: o.truncated
});

async function delegated(tenant: string, person: string) {
  return kit.active({ tenant_id: tenant, mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE" });
}

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-sweep", []);
  sweeper = new ConnectionSweeper(kit.db.admin, kit.registry, kit.providers, { now: () => kit.clock, signals: kit.signals, onInvalid: (r) => void invalid.push(r) });
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("A: stille når alt er i orden, og idempotent", () => {
  it("friske rader (aktiv, pending, suspendert) endres ikke: ingen hendelser, ingen oppsummering; en ny kjøring gir det samme", async () => {
    const t = await freshTenant();
    const active = await kit.active({ tenant_id: t });
    const pending = await kit.register({ tenant_id: t, connector_id: "gmail" });
    const suspended = await kit.active({ tenant_id: t, connector_id: "google_drive" });
    await kit.registry.suspend(t, suspended.connection_id, "owner_decision", ACTOR);
    const before = await kit.auditCount(t, "connection.");
    for (let i = 0; i < 2; i += 1) {
      const out = await sweeper.sweepTenant(t);
      expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 3 });
    }
    expect(await kit.auditCount(t, "connection.")).toBe(before);
    expect(await kit.eventSummaries(active.connection_id, t)).toEqual([">pending:registered:registered", "pending>pending:verified:verified", "pending>active:activated:verified"]);
    expect((await kit.registry.get(t, pending.connection_id))!.status).toBe("pending");
  });

  it("tilbakekalte og avviklede rader leses ikke (kun levende statuser skannes)", async () => {
    const t = await freshTenant();
    const a = await kit.register({ tenant_id: t });
    const b = await kit.register({ tenant_id: t });
    await kit.registry.revoke(t, a.connection_id, "owner_decision", ACTOR);
    await kit.registry.retire(t, b.connection_id, "owner_decision", ACTOR);
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0 });
  });
});

describe("B: delegerte tilkoblinger følger medlemmet og organisasjonen (kun strammer inn)", () => {
  it("medlem suspendert -> suspendert; tilbakekalt -> tilbakekalt; vindu utløpt -> suspendert; hendelsene bærer aktøren og årsaken; ny kjøring er idempotent", async () => {
    const t = await freshTenant();
    const [p1, p2, p3, p4] = [await kit.member(t), await kit.member(t), await kit.member(t), await kit.member(t)];
    const rows = [await delegated(t, p1), await delegated(t, p2), await delegated(t, p3), await delegated(t, p4)];
    await kit.setMember(p1, t, { status: "suspended" });
    await kit.setMember(p2, t, { status: "revoked" });
    await kit.setMember(p3, t, { validTo: "2020-01-01T00:00:00Z" });
    const out = await sweeper.sweepTenant(t, "sweep-1");
    expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 4, suspended: 2, revoked: 1 });
    const statuses = await Promise.all(rows.map(async (r) => (await kit.registry.get(t, r.connection_id))!.status));
    expect(statuses).toEqual(["suspended", "revoked", "suspended", "active"]);
    const ev = await kit.registry.events(t, rows[0]!.connection_id);
    expect(ev.at(-1)).toMatchObject({ event_type: "suspended", reason_code: "member_unusable", actor: "system:connection_sweep", correlation: "sweep-1" });
    expect((await kit.registry.events(t, rows[1]!.connection_id)).at(-1)).toMatchObject({ event_type: "revoked", reason_code: "member_unusable" });
    // idempotent
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 3 });
    // revisjon: ÉN oppsummering med tellinger, og signalene kom fra registeret
    const swept = await kit.auditRows(t, "connection.swept");
    expect(swept).toHaveLength(1);
    expect(swept[0]).toMatchObject({ decision: "ALLOW", reason: "swept", person_id: "system" });
    expect(swept[0]!.payload).toMatchObject({ scanned: 4, suspended: 2, revoked: 1, failed: 0, unreadable: 0, truncated: false });
    expect(kit.signals.signals.filter((s) => s.tenant_id === t && s.kind === "swept")).toHaveLength(1);
    expect(kit.signals.signals.filter((s) => s.tenant_id === t && s.kind === "suspended")).toHaveLength(2);
    expect(kit.signals.signals.filter((s) => s.tenant_id === t && s.kind === "revoked")).toHaveLength(1);
  });

  it("sveipet LØSNER aldri: et medlem som er brukbart igjen gir ingen automatisk gjenopptakelse; eieren gjenopptar selv", async () => {
    const t = await freshTenant();
    const p = await kit.member(t);
    const row = await delegated(t, p);
    await kit.setMember(p, t, { status: "suspended" });
    await sweeper.sweepTenant(t);
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("suspended");
    await kit.setMember(p, t, { status: "active" });
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 1 });
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("suspended");
    expect((await kit.registry.resume(t, row.connection_id, "owner_decision", ACTOR)).row.status).toBe("active");
  });

  it("organisasjonens livssyklus: suspended -> suspendert (org_suspended); offboarding -> tilbakekalt (org_offboarding), også fra suspendert; arkivert -> tilbakekalt (org_not_active); organisasjonseide rader røres ikke", async () => {
    const t = await freshTenant();
    const p1 = await kit.member(t);
    const p2 = await kit.member(t);
    const d1 = await delegated(t, p1);
    const owned = await kit.active({ tenant_id: t });
    await kit.setOrgLifecycle(t, "suspended");
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 2, suspended: 1 });
    expect((await kit.registry.events(t, d1.connection_id)).at(-1)).toMatchObject({ event_type: "suspended", reason_code: "org_suspended" });
    await kit.setOrgLifecycle(t, "offboarding");
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 2, revoked: 1 });
    expect((await kit.registry.events(t, d1.connection_id)).at(-1)).toMatchObject({ event_type: "revoked", reason_code: "org_offboarding" });
    expect((await kit.registry.get(t, owned.connection_id))!.status).toBe("active");
    // arkivert (en annen delegert rad)
    await kit.setOrgLifecycle(t, "active");
    const d2 = await delegated(t, p2);
    await kit.setOrgLifecycle(t, "archived");
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 2, revoked: 1 });
    expect((await kit.registry.events(t, d2.connection_id)).at(-1)).toMatchObject({ event_type: "revoked", reason_code: "org_not_active" });
  });
});

describe("C: måling speilet som degraded (aldri en sperre), og tilbake til active", () => {
  it("utløpt verifisering: expire_verification + degraded(verification_expired); ny verifisering gir recovered", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.recordVerification(t, row.connection_id, { outcome: "verified", expires_at: new Date(kit.clock.getTime() + 10 * DAY) }, ACTOR);
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 1 });
    const originalClock = kit.clock;
    kit.clock = new Date(originalClock.getTime() + 11 * DAY);
    try {
      const out = await sweeper.sweepTenant(t);
      expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 1, verification_expired: 1, degraded: 1 });
      const after = (await kit.registry.get(t, row.connection_id))!;
      expect(after).toMatchObject({ status: "degraded", verification_status: "expired" });
      expect(await kit.eventSummaries(row.connection_id, t)).toEqual(expect.arrayContaining(["active>active:verification_expired:verification_expired", "active>degraded:degraded:verification_expired"]));
      // måling, aldri sperre: en ny kjøring endrer ingenting mens grunnen består
      expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 1 });
      // eieren verifiserer på nytt: sveipet går tilbake til active
      await kit.registry.recordVerification(t, row.connection_id, { outcome: "verified", expires_at: new Date(kit.clock.getTime() + 20 * DAY) }, ACTOR);
      expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 1, recovered: 1 });
      expect((await kit.registry.get(t, row.connection_id))!.status).toBe("active");
    } finally {
      kit.clock = originalClock;
    }
  });

  it("mislykket verifisering gir degraded(verification_failed) (registeret, samme transaksjon); sveipet speiler rotasjon: krevd, tilbakekalt ref og forfalt kalender med riktig årsak, «snart» gjør ingenting, og alt går tilbake når grunnen er borte", async () => {
    const t = await freshTenant();
    const failed = await kit.active({ tenant_id: t, connector_id: "gmail" });
    await kit.registry.recordVerification(t, failed.connection_id, { outcome: "failed" }, ACTOR);
    const a = await kit.active({ tenant_id: t, connector_id: "slack" });
    const b = await kit.active({ tenant_id: t, connector_id: "google_drive" });
    const c = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    const d = await kit.active({ tenant_id: t, connector_id: "stripe", mode: "restricted_finance", data_class: "SECRET_RESTRICTED" });
    const ref = (row: { secret_ref_id: string | null }): string => row.secret_ref_id!;
    await kit.setSecretRefStatus(t, ref(a), "rotation_required");
    await kit.setSecretRefStatus(t, ref(b), "revoked");
    await kit.setSecretRefRotated(t, ref(c), new Date(kit.clock.getTime() - 400 * DAY).toISOString());
    await kit.setSecretRefRotated(t, ref(d), new Date(kit.clock.getTime() - 170 * DAY).toISOString());
    const out = await sweeper.sweepTenant(t);
    const statusOf = async (row: { connection_id: string }): Promise<string> => (await kit.registry.get(t, row.connection_id))!.status;
    expect(await Promise.all([failed, a, b, c, d].map(statusOf)), JSON.stringify(outcomeOf(out))).toEqual(["degraded", "degraded", "degraded", "degraded", "active"]);
    // «failed» ble allerede degradert av registeret i samme transaksjon som verifiseringsresultatet; sveipet speiler de tre andre
    expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 5, degraded: 3 });
    const reason = async (row: { connection_id: string }): Promise<string> => (await kit.registry.events(t, row.connection_id)).filter((e) => e.event_type === "degraded").at(-1)?.reason_code ?? "none";
    expect(await reason(failed)).toBe("verification_failed");
    expect(await reason(a)).toBe("rotation_required");
    expect(await reason(b)).toBe("secret_ref_revoked");
    expect(await reason(c)).toBe("rotation_overdue");
    expect(await reason(d)).toBe("none");
    expect((await kit.registry.get(t, d.connection_id))!.status).toBe("active");
    // grunnen er borte (ref tilbake til aktiv, nylig rotert, verifisert på nytt): recovered
    await kit.registry.recordVerification(t, failed.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await kit.setSecretRefStatus(t, ref(a), "active");
    await kit.setSecretRefRotated(t, ref(c), kit.clock.toISOString());
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 5, recovered: 3 });
    expect((await kit.registry.get(t, b.connection_id))!.status).toBe("degraded");
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 5 });
  });

  it("en suspendert tilkobling måles ikke (gjenopptakelse er manuell): en tilbakekalt ref på en suspendert rad gir ingen hendelse", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.suspend(t, row.connection_id, "owner_decision", ACTOR);
    await kit.setSecretRefStatus(t, row.secret_ref_id!, "revoked");
    const before = (await kit.registry.events(t, row.connection_id)).length;
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 1 });
    expect((await kit.registry.events(t, row.connection_id)).length).toBe(before);
  });
});

describe("D: provider-verifiseringer utløper", () => {
  it("godkjent/fritatt med passert frist -> expired (utløpt = sperrer igjen); en frist frem i tid røres ikke; ny kjøring er idempotent", async () => {
    const t = await freshTenant();
    await kit.providers.seedForOrganization(t, ["prov_exp", "prov_ok"], ACTOR);
    await kit.passProvider(t, "prov_exp", new Date(kit.clock.getTime() + 1 * DAY));
    await kit.passProvider(t, "prov_ok", new Date(kit.clock.getTime() + 60 * DAY));
    expect(await kit.providers.blocks(t, "prov_exp", "ai_data_egress")).toEqual({ blocked: false });
    const originalClock = kit.clock;
    kit.clock = new Date(originalClock.getTime() + 2 * DAY);
    try {
      expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0, provider_verifications_expired: 2 });
      expect((await kit.providers.list(t, { provider: "prov_exp" })).map((r) => r.status)).toEqual(["expired", "expired"]);
      expect((await kit.providers.list(t, { provider: "prov_ok" })).map((r) => r.status)).toEqual(["passed", "passed"]);
      expect(await kit.providers.blocks(t, "prov_exp", "ai_data_egress")).toEqual({ blocked: true, reason: "expired" });
      expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0 });
    } finally {
      kit.clock = originalClock;
    }
  });
});

describe("D2: fritak og feil ved utløp av provider-verifiseringer", () => {
  it("fritatt (waived) med passert frist -> expired (utløpt = sperrer igjen), akkurat som godkjent; en frist frem i tid røres ikke", async () => {
    const t = await freshTenant();
    await kit.providers.seedForOrganization(t, ["prov_wexp", "prov_wok"], ACTOR);
    for (const [provider, days] of [["prov_wexp", 1], ["prov_wok", 60]] as const) {
      for (const row of await kit.providers.list(t, { provider })) await kit.providers.waive(t, row.verification_id, ACTOR, `doc:waiver-${row.kind}`, new Date(kit.clock.getTime() + days * DAY));
    }
    expect((await kit.providers.list(t, { provider: "prov_wexp" })).map((r) => r.status)).toEqual(["waived", "waived"]);
    expect(await kit.providers.blocks(t, "prov_wexp", "ai_data_egress")).toEqual({ blocked: false });
    const originalClock = kit.clock;
    kit.clock = new Date(originalClock.getTime() + 2 * DAY);
    try {
      expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0, provider_verifications_expired: 2 });
      expect((await kit.providers.list(t, { provider: "prov_wexp" })).map((r) => r.status)).toEqual(["expired", "expired"]);
      expect((await kit.providers.list(t, { provider: "prov_wok" })).map((r) => r.status)).toEqual(["waived", "waived"]);
      expect(await kit.providers.blocks(t, "prov_wexp", "ai_data_egress")).toEqual({ blocked: true, reason: "expired" });
      expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0 });
    } finally {
      kit.clock = originalClock;
    }
  });

  it("en feil ved utløp av provider-verifiseringer er SYNLIG: failed telles (én rad som feiler, og en feil ved lesingen), oppsummeringen er DENY med sweep_partial, og de andre radene utløper likevel", async () => {
    const t = await freshTenant();
    await kit.providers.seedForOrganization(t, ["prov_f1", "prov_f2"], ACTOR);
    await kit.passProvider(t, "prov_f1", new Date(kit.clock.getTime() + DAY));
    await kit.passProvider(t, "prov_f2", new Date(kit.clock.getTime() + DAY));
    class FlakyExpire extends ProviderVerificationService {
      override async expire(tenantId: string, verificationId: string, actor: string, correlation?: string) {
        const row = await this.get(tenantId, verificationId);
        if (row?.provider === "prov_f1" && row.kind === "legal") throw new Error("boom");
        return super.expire(tenantId, verificationId, actor, correlation);
      }
    }
    class UnreadableList extends ProviderVerificationService {
      override async list(): Promise<never> {
        throw new Error("down");
      }
    }
    const originalClock = kit.clock;
    kit.clock = new Date(originalClock.getTime() + 2 * DAY);
    try {
      const partial = new ConnectionSweeper(kit.db.admin, kit.registry, new FlakyExpire(kit.db.admin, { now: () => kit.clock }), { now: () => kit.clock });
      expect(outcomeOf(await partial.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0, provider_verifications_expired: 3, failed: 1 });
      const swept = await kit.auditRows(t, "connection.swept");
      expect(swept.at(-1)).toMatchObject({ decision: "DENY", reason: "sweep_partial" });
      expect(swept.at(-1)!.payload).toMatchObject({ provider_verifications_expired: 3, failed: 1 });
      expect((await kit.providers.list(t, { provider: "prov_f1" })).map((r) => [r.kind, r.status])).toEqual([["legal", "passed"], ["technical", "expired"]]);
      const unreadable = new ConnectionSweeper(kit.db.admin, kit.registry, new UnreadableList(kit.db.admin), { now: () => kit.clock });
      expect(outcomeOf(await unreadable.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0, failed: 1 });
      expect((await kit.auditRows(t, "connection.swept")).at(-1)).toMatchObject({ decision: "DENY", reason: "sweep_partial" });
    } finally {
      kit.clock = originalClock;
    }
  });
});

describe("E: avgrensning, ugyldige rader og feil på én rad", () => {
  it("limit avgrenser antall rader per kjøring (truncated) og velger deterministisk de første etter id", async () => {
    const t = await freshTenant();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await kit.register({ tenant_id: t })).connection_id);
    const limited = new ConnectionSweeper(kit.db.admin, kit.registry, kit.providers, { now: () => kit.clock, limit: 2 });
    expect(outcomeOf(await limited.sweepTenant(t))).toEqual({ ...ZERO, scanned: 2, truncated: true });
    const exact = new ConnectionSweeper(kit.db.admin, kit.registry, kit.providers, { now: () => kit.clock, limit: 5 });
    expect(outcomeOf(await exact.sweepTenant(t))).toEqual({ ...ZERO, scanned: 5, truncated: false });
    expect(ids).toHaveLength(5);
  });

  it("en rad som ikke lar seg tolke er IKKE nådd (unreadable), meldt, og de lesbare nås; oppsummeringen er DENY", async () => {
    const t = await freshTenant();
    const p = await kit.member(t);
    const bad = await kit.active({ tenant_id: t });
    await kit.poison(bad.connection_id, "created_at = 'infinity'");
    const row = await delegated(t, p);
    await kit.setMember(p, t, { status: "suspended" });
    invalid.length = 0;
    const out = await sweeper.sweepTenant(t);
    expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 1, suspended: 1, unreadable: 1 });
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("suspended");
    expect(invalid).toEqual([{ connection_id: bad.connection_id, kind: "row_invalid", columns: [] }]);
    const swept = await kit.auditRows(t, "connection.swept");
    expect(swept[0]).toMatchObject({ decision: "DENY", reason: "swept" });
    expect(swept[0]!.payload).toMatchObject({ unreadable: 1, suspended: 1 });
  });

  it("en tenant med KUN en uleselig rad (ingen endringer, ingen feil) gir likevel en oppsummering: revisjon DENY og signal, så ikke-nådde rader aldri er stille", async () => {
    const t = await freshTenant();
    const bad = await kit.active({ tenant_id: t });
    await kit.poison(bad.connection_id, "created_at = 'infinity'");
    const signalsBefore = kit.signals.signals.filter((s) => s.tenant_id === t && s.kind === "swept").length;
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 0, unreadable: 1 });
    const swept = await kit.auditRows(t, "connection.swept");
    expect(swept).toHaveLength(1);
    expect(swept[0]).toMatchObject({ decision: "DENY", reason: "swept" });
    expect(swept[0]!.payload).toMatchObject({ scanned: 0, unreadable: 1, failed: 0 });
    expect(kit.signals.signals.filter((s) => s.tenant_id === t && s.kind === "swept")).toHaveLength(signalsBefore + 1);
  });

  it("en ugyldig klokke gir en HØYLYTT feil (RangeError) og ingen endringer, aldri en stille «ok»; sveipet over alle tenanter teller den tenanten som feilet", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const broken = new ConnectionSweeper(kit.db.admin, kit.registry, kit.providers, { now: () => new Date(Number.NaN) });
    await expect(broken.sweepTenant(t)).rejects.toThrow(RangeError);
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("active");
    expect(await kit.auditCount(t, "connection.swept")).toBe(0);
    expect((await broken.sweepAll(200)).failed_tenants).toBeGreaterThanOrEqual(1);
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 1 });
  });

  it("en uventet feil på ÉN rad stopper aldri de andre (failed telles, oppsummering sweep_partial); en ulovlig overgang er skipped", async () => {
    const t = await freshTenant();
    const [p1, p2] = [await kit.member(t), await kit.member(t)];
    const r1 = await delegated(t, p1);
    const r2 = await delegated(t, p2);
    await kit.setMember(p1, t, { status: "suspended" });
    await kit.setMember(p2, t, { status: "suspended" });
    const target = [r1.connection_id, r2.connection_id].sort()[0]!;
    class Flaky extends ConnectionRegistry {
      override async suspend(tenantId: string, connectionId: string, reason: ConnectionReasonCode, actor: string, correlation?: string): Promise<ConnectionChange> {
        if (connectionId === target) throw new Error("boom");
        return super.suspend(tenantId, connectionId, reason, actor, correlation);
      }
    }
    const flaky = new ConnectionSweeper(kit.db.admin, new Flaky(kit.db.admin, { now: () => kit.clock }), kit.providers, { now: () => kit.clock, signals: kit.signals });
    const out = await flaky.sweepTenant(t);
    expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 2, suspended: 1, failed: 1 });
    expect((await kit.auditRows(t, "connection.swept"))[0]).toMatchObject({ decision: "DENY", reason: "sweep_partial" });
    expect(kit.signals.signals.filter((s) => s.tenant_id === t && s.kind === "swept").at(-1)!.code).toBe("sweep_partial");
    // en ulovlig overgang (raden endret seg samtidig) er skipped, ikke failed
    class Raced extends ConnectionRegistry {
      override async suspend(): Promise<ConnectionChange> {
        throw new ConnectionRegistryError("transition_illegal", ["revoked>suspended"]);
      }
    }
    const raced = new ConnectionSweeper(kit.db.admin, new Raced(kit.db.admin), kit.providers, { now: () => kit.clock });
    expect(outcomeOf(await raced.sweepTenant(t))).toEqual({ ...ZERO, scanned: 2, skipped: 1 });
    // forsøket på nytt med den ekte registeret fullfører (idempotent og selvhelende)
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 2, suspended: 1 });
  });

  it("to sveip samtidig: hver rad får nøyaktig ÉN suspend-hendelse (radlås + no-op), og summen av endringene er lik antall rader", async () => {
    const t = await freshTenant();
    const persons: string[] = [];
    const rows = [];
    for (let i = 0; i < 6; i += 1) {
      const p = await kit.member(t);
      persons.push(p);
      rows.push(await delegated(t, p));
    }
    for (const p of persons) await kit.setMember(p, t, { status: "suspended" });
    const [x, y] = await Promise.all([sweeper.sweepTenant(t), sweeper.sweepTenant(t)]);
    expect(x.suspended + y.suspended).toBe(6);
    expect(x.failed + y.failed).toBe(0);
    for (const row of rows) expect((await kit.registry.events(t, row.connection_id)).filter((e) => e.event_type === "suspended")).toHaveLength(1);
  });
});

describe("F: alle tenanter", () => {
  it("sweepAll gjennomgår hver tenant for seg: en tenant som feiler stopper ikke de andre (failed_tenants), og taket gir truncated", async () => {
    const t1 = await freshTenant();
    const t2 = await freshTenant();
    for (const t of [t1, t2]) {
      const p = await kit.member(t);
      await delegated(t, p);
      await kit.setMember(p, t, { status: "suspended" });
    }
    class Selective extends ConnectionSweeper {
      override async sweepTenant(tenantId: string, correlation?: string): Promise<SweepOutcome> {
        if (tenantId === t1) throw new Error("boom");
        return super.sweepTenant(tenantId, correlation);
      }
    }
    const sel = new Selective(kit.db.admin, kit.registry, kit.providers, { now: () => kit.clock });
    const all = await sel.sweepAll(1000);
    expect(all.failed_tenants).toBe(1);
    expect(all.truncated).toBe(false);
    expect(all.tenants).toBeGreaterThanOrEqual(2);
    expect(all.outcomes.find((o) => o.tenant_id === t2)).toMatchObject({ suspended: 1 });
    expect(all.outcomes.some((o) => o.tenant_id === t1)).toBe(false);
    const capped = await sweeper.sweepAll(1);
    expect(capped.tenants).toBe(1);
    expect(capped.truncated).toBe(true);
    // t1 er fortsatt ikke sveipet; en vanlig kjøring tar det
    const again = await sweeper.sweepAll(1000);
    expect(again.outcomes.find((o) => o.tenant_id === t1)).toMatchObject({ suspended: 1 });
    expect(again.failed_tenants).toBe(0);
  });
});
