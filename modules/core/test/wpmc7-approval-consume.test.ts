import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHORITY_AUDIT_TYPES, type IdentityContext, type JsonValue, type ToolCall } from "@jarvis/contracts";
import {
  PgApprovalConsumerV2, PgApprovalStore, PgApproverRegistryV2, PgAuthorityAuditWriter, PgAuthorityFacts, PgDeviceRegistry
} from "@jarvis/core";
import { AuthorityV2Gate, KillSwitch, PolicyGateway, type ApprovalV2ConsumeContext, type ApproverFacts, type ApproverRegistryV2, type AuthorizationRequest } from "@jarvis/policy";
import { RecordingAuthoritySignalSink } from "../../policy/test/support/authority-v2-in-memory.ts";
import { startMc3Db, sleep, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { buildMc7World, type Mc7Actor, type Mc7World } from "./support/wpmc7-db.ts";

/**
 * WP-MC7 K5/K6 (database): ENGANGSFORBRUKET v2 og TOCTOU mot en ekte Postgres. (A) forbrukets innhold og engangsvern (global, på tvers av tenants og kontraktsversjoner), (B) hver omkontroll i samme setning (medlemskap/epoke/vindu/organisasjon,
 * enhet/tilstand/nøkkel/eierskap, policyversjon), (C) deterministisk bevis for radlåsene (en ikke-committet endring får forbruket til å vente og deretter feile), samtidighet, (D) hele Policy Gateway mot Postgres-adapterne (enforce, observe,
 * off) og TOCTOU via register som endrer databasen MELLOM verifisering og forbruk. TO tenants og flere personer pr tenant overalt.
 */
let db: Mc3Db;
let w: Mc7World;
let w2: Mc7World;

const UNLOCK: ToolCall = { tool_id: "home-assistant", action: "unlock_front_door", capability_class: "D", parameters: { door: "front" } };
const NOTE: ToolCall = { tool_id: "tasks", action: "create_note", capability_class: "B", parameters: {} };
const MAIL: ToolCall = { tool_id: "gmail", action: "send_email", capability_class: "C", parameters: {} };
const RECIPIENT = "c".repeat(64);
const payParams = (amount: number): Record<string, JsonValue> => ({ payment_intent_id: "pi-9", expected_amount_ore: amount, expected_currency: "NOK", expected_recipient: RECIPIENT });
const PAY = (amount: number): ToolCall => ({ tool_id: "finance", action: "submit_payment_intent", capability_class: "D", parameters: payParams(amount) });
const TRANSFER: ToolCall = { tool_id: "finance", action: "transfer_between_entities", capability_class: "D", parameters: { target_tenant_id: "PLACEHOLDER" } };

beforeAll(async () => {
  db = await startMc3Db("mc7c", 8);
  w = await buildMc7World(db, "mc7c");
  w2 = await buildMc7World(db, "mc7d");
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const consumer = (): PgApprovalConsumerV2 => new PgApprovalConsumerV2(db.app);

async function contextFor(world: Mc7World, approver: Mc7Actor, approval: ReturnType<Mc7World["signV2"]>, over: Partial<ApprovalV2ConsumeContext> = {}): Promise<ApprovalV2ConsumeContext> {
  return { approval, tenant_id: approver.tenant, approver_epoch: await world.epochOf(approver), approver_key_fingerprint: approver.fingerprint, ...over };
}

const unlockApproval = (world: Mc7World, approver: Mc7Actor, requester: Mc7Actor, policyVersion: number, nonce?: string) =>
  world.signV2(approver, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, requester, policy_version: policyVersion, ...(nonce !== undefined ? { nonce } : {}) });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A. Forbrukets innhold og engangsvern
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("A. forbruket: innhold og engangsvern", () => {
  it("en vellykket forbruk skriver EN v2-rad med hele bindingen (ingen parametre), og godkjennerens epoke slik den var", async () => {
    const approval = w.signV2(w.actors.bFin, { tool_id: "finance", action: "submit_payment_intent", parameters: payParams(12_500), requester: w.actors.bOwner, policy_version: 1, amount: 12_500, currency: "NOK", target: RECIPIENT });
    const context = await contextFor(w, w.actors.bFin, approval);
    expect(await consumer().consume(context)).toEqual({ ok: true });
    const row = await w.approvalRow(approval.nonce);
    expect(row).toMatchObject({
      tenant_id: w.tenantB, action: "submit_payment_intent", tool_id: "finance", approving_device_id: w.actors.bFin.device, requester_person_id: w.actors.bOwner.person, approver_person_id: w.actors.bFin.person,
      parameters_hash: approval.parameters_hash, contract_version: 2, policy_version: 1, request_digest: approval.request_digest, currency: "NOK", target: RECIPIENT, parameters: {}
    });
    expect(String(row?.["amount_minor"])).toBe("12500");
    expect(String(row?.["approver_epoch"])).toBe(String(context.approver_epoch));
    expect(new Date(row?.["issued_at"] as string).toISOString()).toBe(approval.issued_at);
    expect(new Date(row?.["expires_at"] as string).toISOString()).toBe(approval.expires_at);
    expect(row?.["consumed_at"]).toBeInstanceOf(Date);
  });

  it("engangs-ID: en andre forbruk av SAMME godkjenning er `nonce_already_used`, også i en annen forespørsel/prosess (primærnøkkelen)", async () => {
    const approval = unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1);
    const context = await contextFor(w, w.actors.bOwner, approval);
    expect(await consumer().consume(context)).toEqual({ ok: true });
    expect(await consumer().consume(context)).toEqual({ ok: false, code: "nonce_already_used" });
    expect(await new PgApprovalConsumerV2(db.app).consume(context)).toEqual({ ok: false, code: "nonce_already_used" });
  });

  it("engangs-ID er GLOBAL: samme ID i tenant A og B (to tenants) gir kun ett forbruk, uansett rekkefølge", async () => {
    const shared = "nonce-shared-across-tenants-abc";
    const inB = unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1, shared);
    expect(await consumer().consume(await contextFor(w, w.actors.bOwner, inB))).toEqual({ ok: true });
    const inA = unlockApproval(w, w.actors.aOwner, w.actors.aOwner, 0, shared);
    expect(await consumer().consume(await contextFor(w, w.actors.aOwner, inA))).toEqual({ ok: false, code: "nonce_already_used" });
    const sharedA = "nonce-shared-across-tenants-def";
    expect(await consumer().consume(await contextFor(w, w.actors.aOwner, unlockApproval(w, w.actors.aOwner, w.actors.aOwner, 0, sharedA)))).toEqual({ ok: true });
    expect(await consumer().consume(await contextFor(w, w.actors.bOwner, unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1, sharedA)))).toEqual({ ok: false, code: "nonce_already_used" });
  });

  it("engangs-ID på tvers av kontraktsversjoner: en v1-forbrukt ID kan ikke brukes som v2 (og omvendt)", async () => {
    const v1 = new PgApprovalStore(db.app);
    const nonceV1 = "nonce-v1-first-0123456789ab";
    const v1Context = {
      nonce: nonceV1, tenant_id: w.tenantB, tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, parameters_hash: "d".repeat(64),
      requester_person_id: w.actors.bOwner.person, approver_person_id: w.actors.bOwner.person, approving_device_id: w.actors.bOwner.device, issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString()
    };
    expect(await v1.consume(v1Context)).toBe(true);
    const v2 = unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1, nonceV1);
    expect(await consumer().consume(await contextFor(w, w.actors.bOwner, v2))).toEqual({ ok: false, code: "nonce_already_used" });
    const nonceV2 = "nonce-v2-first-0123456789ab";
    expect(await consumer().consume(await contextFor(w, w.actors.bOwner, unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1, nonceV2)))).toEqual({ ok: true });
    expect(await v1.consume({ ...v1Context, nonce: nonceV2 })).toBe(false);
    // v1-raden har ingen v2-kolonner (ordrett uendret oppførsel)
    const v1Row = await w.approvalRow(nonceV1);
    expect(v1Row).toMatchObject({ contract_version: null, policy_version: null, request_digest: null, amount_minor: null, currency: null, target: null, approver_epoch: null });
  });

  it("ti samtidige forbruk av SAMME godkjenning gir nøyaktig ÉN vellykket (ingen feil, ingen dødlås)", async () => {
    const approval = unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1);
    const context = await contextFor(w, w.actors.bOwner, approval);
    const results = await Promise.all(Array.from({ length: 10 }, () => consumer().consume(context)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.code === "nonce_already_used")).toBe(true);
  });

  it("ti samtidige forbruk av ULIKE godkjenninger fra ulike personer i begge tenants lykkes alle (ingen unødvendig serialisering eller kryss-tenant-interferens)", async () => {
    const tasks: Array<Promise<{ ok: boolean }>> = [];
    for (const [approver, policy] of [[w.actors.bOwner, 1], [w.actors.bFin, 1], [w.actors.aOwner, 0], [w.actors.aFin, 0], [w.actors.aOps, 0]] as const) {
      for (let i = 0; i < 2; i += 1) {
        tasks.push((async () => consumer().consume(await contextFor(w, approver, unlockApproval(w, approver, approver, policy))))());
      }
    }
    const results = await Promise.all(tasks);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it("en kontekst uten nøkkelavtrykk (en enhet uten nøkkel) forbruker aldri noe", async () => {
    const approval = unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1);
    const before = await w.approvalCount();
    expect(await consumer().consume(await contextFor(w, w.actors.bOwner, approval, { approver_key_fingerprint: null }))).toEqual({ ok: false, code: "approver_device_changed" });
    expect(await w.approvalCount()).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// B. Omkontrollen i samme setning
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("B. omkontroll i SAMME setning som innsettingen", () => {
  async function denied(approver: Mc7Actor, requester: Mc7Actor, policyVersion: number, mutate: () => Promise<void>, expected: string): Promise<void> {
    const approval = unlockApproval(w, approver, requester, policyVersion);
    const context = await contextFor(w, approver, approval);
    await mutate();
    expect(await consumer().consume(context)).toEqual({ ok: false, code: expected });
    expect(await w.approvalRow(approval.nonce)).toBeUndefined();
  }

  it("medlemskapet: rolle- og grenseendring (epoke), suspendering, tilbakekalling og vindu gir `approver_epoch_changed`, og INGEN engangs-ID brennes", async () => {
    const actor = w.actors.bFin;
    const requester = w.actors.bOwner;
    try {
      await denied(actor, requester, 1, () => w.setMembership(actor, { roles: ["finance", "system"] }), "approver_epoch_changed");
      await w.restore(actor);
      await denied(actor, requester, 1, () => w.setMembership(actor, { limits: { approval_limit_minor: 1, approval_currency: "NOK" } }), "approver_epoch_changed");
      await w.restore(actor);
      await denied(actor, requester, 1, () => w.setMembership(actor, { status: "suspended" }), "approver_epoch_changed");
      await w.restore(actor);
      await denied(actor, requester, 1, () => w.setMembership(actor, { status: "revoked" }), "approver_epoch_changed");
    } finally {
      // et tilbakekalt medlemskap kan kun gjeninnføres via `invited` (databasevakten), deretter `active`
      await db.admin.query("UPDATE person_tenants SET status = 'invited', status_reason = NULL WHERE person_id = $1 AND tenant_id = $2 AND status = 'revoked'", [actor.person, actor.tenant]);
      await w.restore(actor);
    }
  });

  it("vinduet utløper UTEN at epoken endres (tidens gang): forbruket nekter likevel (USABLE-vilkåret, ikke bare epoken)", async () => {
    const actor = w.actors.aFin;
    // Fiks-runde 1 (A-F8): ikke tidsfølsom. Utløpet ligger 6 s frem (romslig mot en belastet maskin), og testen venter til veggklokka er forbi utløpet (+ 300 ms) i stedet for en fast søvn. «Før»-påstanden gjelder kun når det første
    // forbruket faktisk skjedde før utløpet (en maskin som stoppet i flere sekunder gjør aldri testen rød av feil grunn); «etter»-påstanden gjelder alltid.
    const expiresAtMs = Date.now() + 6_000;
    await w.setMembership(actor, { validTo: new Date(expiresAtMs).toISOString() });
    try {
      const approval = unlockApproval(w, actor, w.actors.aOwner, 0);
      const context = await contextFor(w, actor, approval);
      const beforeResult = await consumer().consume({ ...context, approval: unlockApproval(w, actor, w.actors.aOwner, 0) });
      const consumedBeforeExpiry = Date.now() < expiresAtMs - 300;
      if (consumedBeforeExpiry) expect(beforeResult).toEqual({ ok: true });
      while (Date.now() < expiresAtMs + 300) await sleep(100);
      const late = unlockApproval(w, actor, w.actors.aOwner, 0);
      expect(await consumer().consume({ ...context, approval: late })).toEqual({ ok: false, code: "approver_epoch_changed" });
      expect(await w.approvalRow(late.nonce)).toBeUndefined();
    } finally {
      await w.restore(actor);
    }
  });

  it("organisasjonen slutter å ta imot sesjoner (arkivert/slettet) uten at medlemskapets epoke endres: nektet; suspendert/offboarding tillater fortsatt sesjoner (skriveporten er MC-2)", async () => {
    const actor = w.actors.aOwner;
    try {
      for (const state of ["archived", "delete_pending", "deleted"]) {
        await w.setLifecycle(w.tenantA, state);
        const approval = unlockApproval(w, actor, actor, 0);
        expect(await consumer().consume(await contextFor(w, actor, approval)), state).toEqual({ ok: false, code: "approver_epoch_changed" });
        expect(await w.approvalRow(approval.nonce), state).toBeUndefined();
      }
      for (const state of ["suspended", "offboarding"]) {
        await w.setLifecycle(w.tenantA, state);
        expect(await consumer().consume(await contextFor(w, actor, unlockApproval(w, actor, actor, 0))), state).toEqual({ ok: true });
      }
    } finally {
      await w.setLifecycle(w.tenantA, "active");
    }
  });

  it("enheten: limited, tilbakekalt (revoked), rotert nøkkel og en annen persons enhet gir `approver_device_changed`", async () => {
    const actor = w.actors.aOps;
    try {
      await denied(actor, w.actors.aOwner, 0, () => w.setTrust(actor, "limited"), "approver_device_changed");
      await w.restore(actor);
      await denied(actor, w.actors.aOwner, 0, async () => { await w.rotateKey(actor); }, "approver_device_changed");
      await w.restore(actor);
      // enheten tilbakekalles (permanent): bruk en EKSTRA enhet så de felles aktørene ikke ødelegges
      const extra = await w.addDevice(w.actors.aOps, "revokable");
      await denied(extra, w.actors.aOwner, 0, () => w.setTrust(extra, "revoked"), "approver_device_changed");
    } finally {
      await w.restore(actor);
    }
    // godkjenningen sier at godkjenneren er en ANNEN person enn enhetens eier
    const approval = w.signV2(w.actors.bOwner, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, requester: w.actors.bOwner, policy_version: 1, approver_person_id: w.actors.bFin.person });
    expect(await consumer().consume(await contextFor(w, w.actors.bOwner, approval))).toEqual({ ok: false, code: "approver_device_changed" });
    // en enhet i en ANNEN tenant er aldri godkjenner her
    const foreign = unlockApproval(w, w.actors.aOwner, w.actors.aOwner, 0);
    expect(await consumer().consume({ approval: foreign, tenant_id: w.tenantB, approver_epoch: await w.epochOf(w.actors.aOwner), approver_key_fingerprint: w.actors.aOwner.fingerprint })).toEqual({ ok: false, code: "approver_device_changed" });
  });

  it("policyversjonen: godkjenningen er bundet til versjonen; en NY versjon (eller en feil versjon) gir `policy_version_changed`; ingen rad = versjon 0", async () => {
    // tenant A (ingen policyrad) = 0
    const a0 = unlockApproval(w2, w2.actors.aOwner, w2.actors.aOwner, 0);
    expect(await consumer().consume(await contextFor(w2, w2.actors.aOwner, a0))).toEqual({ ok: true });
    const a1 = unlockApproval(w2, w2.actors.aOwner, w2.actors.aOwner, 1);
    expect(await consumer().consume(await contextFor(w2, w2.actors.aOwner, a1))).toEqual({ ok: false, code: "policy_version_changed" });
    // tenant B har v1: en godkjenning for 0 er feil, for 1 riktig; etter publisering av v2 er 1 feil
    const b0 = unlockApproval(w2, w2.actors.bOwner, w2.actors.bOwner, 0);
    expect(await consumer().consume(await contextFor(w2, w2.actors.bOwner, b0))).toEqual({ ok: false, code: "policy_version_changed" });
    const b1 = unlockApproval(w2, w2.actors.bOwner, w2.actors.bOwner, 1);
    const b1Context = await contextFor(w2, w2.actors.bOwner, b1);
    await w2.publishPolicy(w2.tenantB, (await db.admin.query("SELECT policy FROM authority_policies WHERE tenant_id = $1 AND version = 1", [w2.tenantB])).rows[0].policy);
    expect(await consumer().consume(b1Context)).toEqual({ ok: false, code: "policy_version_changed" });
    expect(await w2.approvalRow(b1.nonce)).toBeUndefined();
    const b2 = unlockApproval(w2, w2.actors.bOwner, w2.actors.bOwner, 2);
    expect(await consumer().consume(await contextFor(w2, w2.actors.bOwner, b2))).toEqual({ ok: true });
    // tenant A er uberørt av B sin publisering
    expect(await consumer().consume(await contextFor(w2, w2.actors.aOwner, unlockApproval(w2, w2.actors.aOwner, w2.actors.aOwner, 0)))).toEqual({ ok: true });
  });

  it("prioritet når flere ting er endret: enhet først, så medlemskap, så policy (alle gir DENY; årsaken er sammenhengende fra samme øyeblikksbilde)", async () => {
    const actor = w2.actors.bFin;
    const approval = unlockApproval(w2, actor, w2.actors.bOwner, 2);
    const context = await contextFor(w2, actor, approval);
    await w2.setMembership(actor, { status: "suspended" });
    // medlemskap + policy er feil, enheten er fortsatt i orden: medlemskapet rapporteres først
    await w2.publishPolicy(w2.tenantB, (await db.admin.query("SELECT policy FROM authority_policies WHERE tenant_id = $1 AND version = 1", [w2.tenantB])).rows[0].policy);
    expect(await consumer().consume(context)).toEqual({ ok: false, code: "approver_epoch_changed" });
    await w2.setTrust(actor, "limited");
    expect(await consumer().consume(context)).toEqual({ ok: false, code: "approver_device_changed" });
    await w2.restore(actor);
  });

  it("databasefeil kastes (gaten: nonce_store_error), ingen rad", async () => {
    const broken = { connect: async () => { throw new Error("db_down"); } } as never;
    const approval = unlockApproval(w, w.actors.bOwner, w.actors.bOwner, 1);
    await expect(new PgApprovalConsumerV2(broken).consume(await contextFor(w, w.actors.bOwner, approval))).rejects.toThrow("db_down");
    expect(await w.approvalRow(approval.nonce)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// C. Øyeblikksbildet (deterministisk) og samtidighet
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("C. beslutningen tas på tilstanden i forbruksetningens øyeblikksbilde", () => {
  /** Åpner en transaksjon som endrer tilstanden men IKKE committer, kjører `during`, og committer deretter. */
  async function withUncommittedChange(sql: string, params: unknown[], during: () => Promise<void>, setup = ""): Promise<void> {
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      if (setup !== "") await client.query(setup);
      await client.query(sql, params);
      await during();
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  it("en endring som ikke er committet er ikke synlig (ingen blokkering, ingen dødlås); en COMMITTET endring blir sett av neste forbruk (READ COMMITTED)", async () => {
    const actor = w.actors.aFin;
    const first = unlockApproval(w, actor, w.actors.aOwner, 0);
    const context = await contextFor(w, actor, first);
    try {
      await withUncommittedChange("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [actor.person, actor.tenant], async () => {
        // forbruket kjører uten å vente på den ikke-committede transaksjonen og ser den GJELDENDE (committede) tilstanden
        expect(await consumer().consume(context)).toEqual({ ok: true });
      });
      // etter commit er medlemskapet suspendert: et nytt forbruk med den gamle konteksten feiler
      const second = unlockApproval(w, actor, w.actors.aOwner, 0);
      expect(await consumer().consume({ ...context, approval: second })).toEqual({ ok: false, code: "approver_epoch_changed" });
      expect(await w.approvalRow(second.nonce)).toBeUndefined();
      expect(await w.approvalRow(first.nonce)).toBeDefined();
    } finally {
      await w.restore(actor);
    }
  });

  it("enhetens tillit: en ikke-committet nedgradering ses ikke, en committet gir `approver_device_changed`", async () => {
    const actor = w.actors.aOps;
    const context = await contextFor(w, actor, unlockApproval(w, actor, w.actors.aOwner, 0));
    try {
      await withUncommittedChange(
        "UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:test' WHERE device_id = $1", [actor.device],
        async () => { expect(await consumer().consume(context)).toEqual({ ok: true }); },
        "SELECT set_config('jarvis.device_trust_change', 'on', true)"
      );
      const later = unlockApproval(w, actor, w.actors.aOwner, 0);
      expect(await consumer().consume({ ...context, approval: later })).toEqual({ ok: false, code: "approver_device_changed" });
      expect(await w.approvalRow(later.nonce)).toBeUndefined();
    } finally {
      await w.restore(actor);
    }
  });

  it("en endring som COMMITTES etter at forbruket er ferdig påvirker ikke det allerede forbrukte (linearisert: forbruket kom først; raden står)", async () => {
    const actor = w.actors.aFin;
    const approval = unlockApproval(w, actor, w.actors.aOwner, 0);
    expect(await consumer().consume(await contextFor(w, actor, approval))).toEqual({ ok: true });
    await w.setMembership(actor, { status: "suspended" });
    expect(await w.approvalRow(approval.nonce)).toBeDefined();
    await w.restore(actor);
  });

  it("forbruk som kappløper med en suspendering (24 runder): kun to utfall (ok eller epoke endret), ingen feil/dødlås, og en rad finnes NØYAKTIG når forbruket lyktes", async () => {
    const actor = w.actors.aOps;
    let ok = 0;
    let changed = 0;
    for (let i = 0; i < 24; i += 1) {
      const approval = unlockApproval(w, actor, w.actors.aOwner, 0);
      const context = await contextFor(w, actor, approval);
      const [result] = await Promise.all([
        consumer().consume(context),
        (async () => { if (i % 2 === 0) await sleep(i % 3); await w.setMembership(actor, { status: "suspended" }); })()
      ]);
      const row = await w.approvalRow(approval.nonce);
      if (result.ok) { ok += 1; expect(row).toBeDefined(); } else { changed += 1; expect(result).toEqual({ ok: false, code: "approver_epoch_changed" }); expect(row).toBeUndefined(); }
      await w.restore(actor);
    }
    expect(ok + changed).toBe(24);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D. Hele Policy Gateway mot Postgres-adapterne
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const identityFor = (actor: Mc7Actor, over: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: actor.person, tenant_id: actor.tenant, memory_space_id: "home", session_id: `sess-${actor.key}`, device_id: actor.device, channel: "web", auth_strength: "active", ...over
} as IdentityContext);

function gateway(world: Mc7World, mode: "off" | "observe" | "enforce", wrapRegistry?: (registry: ApproverRegistryV2) => ApproverRegistryV2, mandates: ReadonlySet<string> = new Set()) {
  const signals = new RecordingAuthoritySignalSink();
  const registry = new PgApproverRegistryV2(db.app);
  const gate = mode === "off" ? undefined : new AuthorityV2Gate({
    mode, authority: { owner_person_id: world.ownerPersonId, owner_tenants: [world.tenantA] }, facts: new PgAuthorityFacts(db.app), registry: wrapRegistry === undefined ? registry : wrapRegistry(registry),
    consumer: new PgApprovalConsumerV2(db.app), audit: new PgAuthorityAuditWriter(db.app), signals
  });
  const policy = new PolicyGateway({
    devices: new PgDeviceRegistry(db.app), nonces: new PgApprovalStore(db.app), killSwitch: new KillSwitch(), authority: { owner_person_id: world.ownerPersonId, owner_tenants: [world.tenantA] }, mandates,
    ...(gate !== undefined ? { authorityV2: gate } : {})
  });
  return { policy, signals, gate };
}

const request = (actor: Mc7Actor, toolCall: ToolCall, approval?: unknown, over: Partial<AuthorizationRequest> = {}): AuthorizationRequest => ({ identity: identityFor(actor), toolCall, ...(approval !== undefined ? { approval } : {}), ...over });
/** `DECISION <full intern årsak>` fra policy-journalen (utad er et v2-avslag en av de fem grove kodene, fiks-runde 1 / B-M1; grensen låses i policy-modulens `wpmc7-fix1-boundary`). */
const outcome = async (g: PolicyGateway, req: AuthorizationRequest): Promise<string> => {
  const r = await g.authorize(req);
  const journal = g.auditLog.find((event) => event.decision_id === r.decision_id);
  return `${r.decision} ${journal?.reason ?? r.reason}`;
};

describe("D. Policy Gateway mot Postgres-adapterne (enforce)", () => {
  it("klasse D i den eksterne tenanten: gyldig v2-godkjenning gir ALLOW og en komplett v2-rad; replay gir DENY med revisjon (trinn consume) og signal", async () => {
    const { policy, signals } = gateway(w, "enforce");
    const approval = w.signV2(w.actors.bOwner, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, requester: w.actors.bOwner, policy_version: 1 });
    expect(await outcome(policy, request(w.actors.bOwner, UNLOCK, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    const row = await w.approvalRow(approval.nonce);
    expect(row).toMatchObject({ contract_version: 2, policy_version: 1, tenant_id: w.tenantB, requester_person_id: w.actors.bOwner.person, approver_person_id: w.actors.bOwner.person });
    expect(await outcome(policy, request(w.actors.bOwner, UNLOCK, approval))).toBe("DENY class_d_v2_nonce_already_used");
    const audits = (await w.audits(w.tenantB, AUTHORITY_AUDIT_TYPES.denied)).filter((a) => a.reason === "class_d_v2_nonce_already_used");
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits.at(-1)?.payload).toMatchObject({ mode: "enforce", stage: "consume", class: "D", policy_version: 1, contract: "v2", reasons: ["nonce_already_used"] });
    expect(signals.kinds()).toContain("approval_replay");
  });

  it("uten godkjenning: DENY med kravet som årsak og en `authority.denied`-rad; med en godkjenning fra FEIL enhet/person/tenant: lukkede avslag", async () => {
    const { policy } = gateway(w, "enforce");
    expect(await outcome(policy, request(w.actors.bOwner, UNLOCK))).toBe("DENY authority_v2_policy_approval_only");
    const requireRows = (await w.audits(w.tenantB, AUTHORITY_AUDIT_TYPES.denied)).filter((a) => a.reason === "authority_v2_policy_approval_only");
    expect(requireRows.length).toBeGreaterThanOrEqual(1);
    expect(requireRows.at(-1)?.payload).toMatchObject({ stage: "resolve", contract: "none", reasons: ["policy_approval_only"] });
    // revisoren kan ikke godkjenne; en godkjenning fra tenant A er ukjent i B; økonomi kan godkjenne
    const aud = w.signV2(w.actors.bAud, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, requester: w.actors.bOwner, policy_version: 1 });
    expect(await outcome(policy, request(w.actors.bOwner, UNLOCK, aud))).toBe("DENY class_d_v2_approver_role_not_permitted");
    const foreign = w.signV2(w.actors.aOwner, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, requester: w.actors.bOwner, policy_version: 1, tenant_id: w.tenantB });
    expect(await outcome(policy, request(w.actors.bOwner, UNLOCK, foreign))).toBe("DENY class_d_v2_unknown_device");
    const fin = w.signV2(w.actors.bFin, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, requester: w.actors.bOwner, policy_version: 1 });
    expect(await outcome(policy, request(w.actors.bOwner, UNLOCK, fin))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("penger: økonomi godkjenner innen grensen (20 000), ikke over; eieren uten satt grense kan ikke godkjenne et beløp; bindingen lagres (beløp/valuta/mål)", async () => {
    const { policy } = gateway(w, "enforce");
    const sign = (approver: Mc7Actor, amount: number) => w.signV2(approver, { tool_id: "finance", action: "submit_payment_intent", parameters: payParams(amount), requester: w.actors.bOwner, policy_version: 1, amount, currency: "NOK", target: RECIPIENT });
    const ok = sign(w.actors.bFin, 12_500);
    expect(await outcome(policy, request(w.actors.bOwner, PAY(12_500), ok))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(await w.approvalRow(ok.nonce)).toMatchObject({ currency: "NOK", target: RECIPIENT, contract_version: 2 });
    expect(await outcome(policy, request(w.actors.bOwner, PAY(25_000), sign(w.actors.bFin, 25_000)))).toBe("DENY class_d_v2_approver_limit_exceeded");
    expect(await outcome(policy, request(w.actors.bOwner, PAY(500), sign(w.actors.bOwner, 500)))).toBe("DENY class_d_v2_approver_limit_missing");
    // beløpet i godkjenningen må stemme med parametrene (aldri en klientpåstand)
    const wrong = w.signV2(w.actors.bFin, { tool_id: "finance", action: "submit_payment_intent", parameters: payParams(12_500), requester: w.actors.bOwner, policy_version: 1, amount: 100, currency: "NOK", target: RECIPIENT });
    expect(await outcome(policy, request(w.actors.bOwner, PAY(12_500), wrong))).toBe("DENY class_d_v2_amount_mismatch");
  });

  it("roller (to tenants, flere personer): revisor kan lese, aldri skrive; økonomi har ikke klasse B i B; samme person har ulike roller i ulike tenants", async () => {
    const { policy } = gateway(w, "enforce");
    expect(await outcome(policy, request(w.actors.aAud, NOTE))).toBe("DENY authority_v2_viewer_auditor_read_only");
    expect(await outcome(policy, request(w.actors.bAud, NOTE))).toBe("DENY authority_v2_viewer_auditor_read_only");
    expect(await outcome(policy, request(w.actors.bFin, NOTE))).toBe("DENY authority_v2_role_not_permitted");
    expect(await outcome(policy, request(w.actors.bOwner, NOTE))).toBe("ALLOW class_b_reversible_internal");
    expect(await outcome(policy, request(w.actors.aFin, NOTE))).toBe("ALLOW class_b_reversible_internal");
    expect(await outcome(policy, request(w.actors.aOps, NOTE))).toBe("ALLOW class_b_reversible_internal");
    // samme person: økonomi i A (tillatt), revisor i B (nektet)
    expect(await outcome(policy, request(w.actors.multiA, NOTE))).toBe("ALLOW class_b_reversible_internal");
    expect(await outcome(policy, request(w.actors.multiB, NOTE))).toBe("DENY authority_v2_viewer_auditor_read_only");
    // klasse C: policyen i B gir eieren autoritet uten mandat; i A (ingen policyrad) gjelder dagens regler
    expect(await outcome(policy, request(w.actors.bOwner, MAIL))).toBe("ALLOW class_c_policy_role");
    expect(await outcome(policy, request(w.actors.aOps, MAIL))).toBe("DENY class_c_no_mandate");
    expect(await outcome(policy, request(w.actors.aOwner, MAIL))).toBe("ALLOW class_c_sovereign_authority");
  });

  it("PC-1: kryss-enhet krever v2 for alle (også suveren eier); gyldig godkjenning lagrer målet; en ikke-listet handling mot en annen tenant nektes", async () => {
    const { policy, signals } = gateway(w, "enforce");
    const transfer: ToolCall = { ...TRANSFER, parameters: { target_tenant_id: w.tenantB } };
    expect(await outcome(policy, request(w.actors.aOwner, transfer))).toBe("DENY authority_v2_pc1_cross_entity");
    const approval = w.signV2(w.actors.aOwner, { tool_id: transfer.tool_id, action: transfer.action, parameters: transfer.parameters as Record<string, JsonValue>, requester: w.actors.aOwner, policy_version: 0, target: w.tenantB });
    expect(await outcome(policy, request(w.actors.aOwner, transfer, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(await w.approvalRow(approval.nonce)).toMatchObject({ target: w.tenantB, policy_version: 0, contract_version: 2 });
    expect(await outcome(policy, request(w.actors.aOwner, { tool_id: "notes", action: "share", capability_class: "B", parameters: { target_tenant_id: w.tenantB } }))).toBe("DENY authority_v2_cross_entity_not_listed");
    expect(signals.kinds()).toContain("pc1_hit");
  });

  it("ekstern tenant UTEN policyrad: klasse A ja, B/C/D nektet; policy uleselig: B/C/D nektet", async () => {
    const orphan = "t-mc7c-orphan";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [orphan]);
    await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $2, 'owner', 'active')", [w.actors.bOwner.person, orphan]);
    const actor: Mc7Actor = { ...w.actors.bOwner, tenant: orphan };
    const { policy } = gateway(w, "enforce");
    expect(await outcome(policy, request(actor, { tool_id: "calendar", action: "read_events", capability_class: "A", parameters: {} }))).toBe("ALLOW class_a_read");
    expect(await outcome(policy, request(actor, NOTE))).toBe("DENY authority_v2_no_policy_external_tenant");
    await db.admin.query(
      "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 1, $2::jsonb, $3, 'system:test_seed', 'korrupt', NULL)",
      [orphan, JSON.stringify((await db.admin.query("SELECT policy FROM authority_policies WHERE tenant_id = $1", [w.tenantB])).rows[0].policy), "a".repeat(64)]
    );
    expect(await outcome(policy, request(actor, NOTE))).toBe("DENY authority_v2_policy_unreadable");
  });

  it("enhetens tillit på godkjenneren: limited og tilbakekalt nektes, og gjenopprettet tillit virker igjen", async () => {
    const { policy } = gateway(w, "enforce");
    const actor = w.actors.bOwner;
    try {
      await w.setTrust(actor, "limited");
      expect(await outcome(policy, request(actor, UNLOCK, unlockApproval(w, actor, actor, 1)))).toBe("DENY class_d_v2_approver_device_limited");
      await w.setTrust(actor, "trusted");
      expect(await outcome(policy, request(actor, UNLOCK, unlockApproval(w, actor, actor, 1)))).toBe("ALLOW class_d_v2_valid_signed_approval");
      const extra = await w.addDevice(actor, "tmp");
      await w.setTrust(extra, "revoked");
      expect(await outcome(policy, request(actor, UNLOCK, unlockApproval(w, extra, actor, 1)))).toBe("DENY class_d_v2_unknown_device");
      // en enhet uten verifisert innrullingsmåte kan ikke godkjenne klasse D (MC-4a-policyen: posture mangler)
      await w.setDeviceKind(actor, "legacy_unknown", "unclassified");
      expect(await outcome(policy, request(actor, UNLOCK, unlockApproval(w, actor, actor, 1)))).toBe("DENY class_d_v2_approver_device_posture_missing");
    } finally {
      await w.setDeviceKind(actor, "iphone", "trusted_provisioning");
      await w.restore(actor);
    }
  });
});

describe("D2. TOCTOU gjennom Policy Gateway: databasen endres MELLOM verifisering og forbruk", () => {
  /** Et register som leser fra databasen og deretter (én gang) endrer den: forbruket ser den nye tilstanden. */
  const mutatingRegistry = (mutate: () => Promise<void>) => (inner: ApproverRegistryV2): ApproverRegistryV2 => {
    let armed = true;
    return {
      async approverFactsFor(deviceId: string, tenantId: string): Promise<ApproverFacts | undefined> {
        const facts = await inner.approverFactsFor(deviceId, tenantId);
        if (armed) {
          armed = false;
          await mutate();
        }
        return facts;
      }
    };
  };

  const scenarios: Array<{ name: string; code: string; mutate: (world: Mc7World, actor: Mc7Actor) => Promise<void> }> = [
    { name: "medlemskapet suspenderes", code: "approver_epoch_changed", mutate: (world, actor) => world.setMembership(actor, { status: "suspended" }) },
    { name: "godkjennerens rolle fjernes", code: "approver_epoch_changed", mutate: (world, actor) => world.setMembership(actor, { roles: ["viewer_auditor"] }) },
    { name: "beløpsgrensen senkes", code: "approver_epoch_changed", mutate: (world, actor) => world.setMembership(actor, { limits: { approval_limit_minor: 1, approval_currency: "NOK" } }) },
    { name: "organisasjonen arkiveres", code: "approver_epoch_changed", mutate: (world) => world.setLifecycle(world.tenantB, "archived") },
    { name: "nøkkelen roteres", code: "approver_device_changed", mutate: async (world, actor) => { await world.rotateKey(actor); } },
    { name: "enhetens tillit senkes", code: "approver_device_changed", mutate: (world, actor) => world.setTrust(actor, "limited") },
    { name: "tenanten publiserer en ny policyversjon", code: "policy_version_changed", mutate: async (world) => { await world.publishPolicy(world.tenantB, (await db.admin.query("SELECT policy FROM authority_policies WHERE tenant_id = $1 AND version = 1", [world.tenantB])).rows[0].policy); } }
  ];

  for (const scenario of scenarios) {
    it(`${scenario.name}: DENY ${scenario.code}, ingen rad, og en NY godkjenning virker etter gjenoppretting (der det går an)`, async () => {
      const world = await buildMc7World(db, `mc7t${scenarios.indexOf(scenario)}`);
      const actor = world.actors.bFin;
      const { policy, signals } = gateway(world, "enforce", mutatingRegistry(() => scenario.mutate(world, actor)));
      const pay = (amount: number): ToolCall => PAY(amount);
      const approval = world.signV2(actor, { tool_id: "finance", action: "submit_payment_intent", parameters: payParams(5_000), requester: world.actors.bOwner, policy_version: 1, amount: 5_000, currency: "NOK", target: RECIPIENT });
      expect(await outcome(policy, request(world.actors.bOwner, pay(5_000), approval))).toBe(`DENY class_d_v2_${scenario.code}`);
      expect(await world.approvalRow(approval.nonce)).toBeUndefined();
      expect(signals.kinds().some((kind) => kind === "approval_denied" || kind === "policy_version_changed")).toBe(true);
      const audits = (await world.audits(world.tenantB, AUTHORITY_AUDIT_TYPES.denied)).filter((a) => a.reason === `class_d_v2_${scenario.code}`);
      expect(audits.length).toBeGreaterThanOrEqual(1);
      expect(audits.at(-1)?.payload).toMatchObject({ stage: "consume", contract: "v2", reasons: [scenario.code] });
    });
  }

  it("etter et epoke-avslag er engangs-ID-en IKKE brent: samme godkjenning virker når tilstanden er stabil igjen (ny epoke leses ved neste verifisering)", async () => {
    const world = await buildMc7World(db, "mc7tx");
    const actor = world.actors.bOwner;
    const { policy } = gateway(world, "enforce", mutatingRegistry(() => world.setMembership(actor, { roles: ["owner", "system"] })));
    const approval = unlockApproval(world, actor, actor, 1);
    expect(await outcome(policy, request(actor, UNLOCK, approval))).toBe("DENY class_d_v2_approver_epoch_changed");
    expect(await outcome(policy, request(actor, UNLOCK, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });
});

describe("D3. observe og off mot Postgres: ingen atferdsendring", () => {
  it("observe: samme avgjørelser som off, og ikke ett eneste forbruk eller godkjenningsrad; `authority.would_*`-rader for det v2 ville gjort", async () => {
    const world = await buildMc7World(db, "mc7to");
    const observe = gateway(world, "observe", undefined, new Set());
    const off = gateway(world, "off");
    const cases: Array<[Mc7Actor, ToolCall]> = [
      [world.actors.bOwner, NOTE], [world.actors.bFin, NOTE], [world.actors.bAud, NOTE], [world.actors.bOwner, MAIL], [world.actors.bOwner, UNLOCK], [world.actors.aOwner, UNLOCK], [world.actors.aAud, NOTE], [world.actors.aOps, MAIL],
      [world.actors.aOwner, { tool_id: "finance", action: "transfer_between_entities", capability_class: "D", parameters: { target_tenant_id: world.tenantB } }]
    ];
    const before = await world.approvalCount();
    for (const [actor, call] of cases) expect(await outcome(observe.policy, request(actor, call)), `${actor.key} ${call.action}`).toBe(await outcome(off.policy, request(actor, call)));
    expect(await world.approvalCount()).toBe(before);
    const would = [...(await world.audits(world.tenantA, AUTHORITY_AUDIT_TYPES.would_deny)), ...(await world.audits(world.tenantB, AUTHORITY_AUDIT_TYPES.would_deny))];
    const wouldRequire = [...(await world.audits(world.tenantA, AUTHORITY_AUDIT_TYPES.would_require_approval)), ...(await world.audits(world.tenantB, AUTHORITY_AUDIT_TYPES.would_require_approval))];
    expect(would.length).toBeGreaterThanOrEqual(3);
    expect(wouldRequire.length).toBeGreaterThanOrEqual(2);
    expect(would.every((row) => row.decision === "ALLOW")).toBe(true);
  });

  it("off: ingen gate, ingen `authority.*`-rader og ingen v2-forbruk, uansett forespørsel", async () => {
    const world = await buildMc7World(db, "mc7tf");
    const { policy } = gateway(world, "off");
    for (const actor of [world.actors.aOwner, world.actors.aAud, world.actors.bOwner, world.actors.bFin]) for (const call of [NOTE, MAIL, UNLOCK]) await policy.authorize(request(actor, call));
    for (const type of [AUTHORITY_AUDIT_TYPES.would_deny, AUTHORITY_AUDIT_TYPES.would_require_approval, AUTHORITY_AUDIT_TYPES.denied]) {
      expect(await world.audits(world.tenantA, type)).toHaveLength(0);
      expect(await world.audits(world.tenantB, type)).toHaveLength(0);
    }
    expect(await world.approvalCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// E. Tenant-filtrene i SELVE forbruksetningen (fiks-runde 1, A-F8: S03, S05, S13)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Runtime-poolen er bundet av RLS, så en manglende `tenant_id`-betingelse i setningen ville ikke vist seg der (dybdeforsvar). Disse testene kjører SAMME setning over admin-poolen (superbruker: RLS omgås), så den ENESTE barrieren mot
 * kryss-tenant-treff er setningens egne filtre: godkjennerens medlemskap (`pt.tenant_id`), enheten (`d.tenant_id`) og policyversjonen (`ap.tenant_id`). Hver test har en ellers GYLDIG godkjenning og en kontroll som viser at den virker i riktig tenant.
 */
describe("E. forbruksetningens egne tenant-filtre (RLS omgått)", () => {
  const adminConsumer = (): PgApprovalConsumerV2 => new PgApprovalConsumerV2(db.admin);
  const expectNothingWritten = async (world: Mc7World, nonce: string): Promise<void> => expect(await world.approvalRow(nonce)).toBeUndefined();

  it("S03: godkjennerens medlemskap slås opp i RIKTIG tenant: et brukbart medlemskap (samme person, samme epoke) i en ANNEN tenant redder ikke et ubrukbart medlemskap i denne", async () => {
    const world = await buildMc7World(db, "mc7te");
    const inA = world.actors.multiA;
    const inB = world.actors.multiB;
    const epochB = await world.epochOf(inB);
    await world.setMembership(inA, { status: "suspended" });
    const approval = unlockApproval(world, inA, world.actors.aOwner, 0);
    // epoken i konteksten er tenant B sin, og tenant B-medlemskapet er brukbart: kun `pt.tenant_id = $2` stopper treffet
    expect(await adminConsumer().consume(await contextFor(world, inA, approval, { approver_epoch: epochB }))).toEqual({ ok: false, code: "approver_epoch_changed" });
    await expectNothingWritten(world, approval.nonce);
    // kontroll: med medlemskapet i tenant A brukbart igjen og tenant A sin egen epoke virker den samme godkjenningen
    await world.setMembership(inA, { status: "active" });
    expect(await adminConsumer().consume(await contextFor(world, inA, approval))).toEqual({ ok: true });
    expect(await world.approvalRow(approval.nonce)).toBeDefined();
  });

  it("S05: enheten slås opp i RIKTIG tenant: en tillitsverdig enhet (samme person, riktig nøkkel) som tilhører en ANNEN tenant godtas ikke som godkjenner i denne", async () => {
    const world = await buildMc7World(db, "mc7tf2");
    const inA = world.actors.multiA;
    const inB = world.actors.multiB;
    const approval = world.signV2(inA, {
      tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, requester: world.actors.aOwner, policy_version: 0, approving_device_id: inB.device
    });
    // godkjenneren er riktig (samme person), epoken er tenant A sin, nøkkelavtrykket er enhet B sin: kun `d.tenant_id = $2` stopper treffet
    expect(await adminConsumer().consume(await contextFor(world, inA, approval, { approver_key_fingerprint: inB.fingerprint }))).toEqual({ ok: false, code: "approver_device_changed" });
    await expectNothingWritten(world, approval.nonce);
    // kontroll: enheten i RIKTIG tenant virker
    const own = unlockApproval(world, inA, world.actors.aOwner, 0);
    expect(await adminConsumer().consume(await contextFor(world, inA, own))).toEqual({ ok: true });
  });

  it("S13: policyversjonen leses for RIKTIG tenant: en høyere versjon i en ANNEN tenant får ikke en godkjenning bundet til den versjonen til å passere i en tenant uten policy", async () => {
    const world = await buildMc7World(db, "mc7tg");
    // tenant B har v1 fra verdensbyggingen; gjør den globalt høyeste versjonen tydelig høyere enn tenant A sin (A har ingen policyrad = versjon 0)
    await world.publishPolicy(world.tenantB, (await db.admin.query("SELECT policy FROM authority_policies WHERE tenant_id = $1 AND version = 1", [world.tenantB])).rows[0].policy);
    const highest = Number((await db.admin.query("SELECT max(version) AS v FROM authority_policies")).rows[0].v);
    expect(highest).toBeGreaterThanOrEqual(2);
    expect(Number((await db.admin.query("SELECT count(*) AS n FROM authority_policies WHERE tenant_id = $1", [world.tenantA])).rows[0].n)).toBe(0);
    const approval = unlockApproval(world, world.actors.aOwner, world.actors.aOwner, highest);
    expect(await adminConsumer().consume(await contextFor(world, world.actors.aOwner, approval))).toEqual({ ok: false, code: "policy_version_changed" });
    await expectNothingWritten(world, approval.nonce);
    // kontroll: tenant A sin egen versjon (0) virker
    const own = unlockApproval(world, world.actors.aOwner, world.actors.aOwner, 0);
    expect(await adminConsumer().consume(await contextFor(world, world.actors.aOwner, own))).toEqual({ ok: true });
  });
});
