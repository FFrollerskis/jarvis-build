import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CapabilityStateChangedPayloadSchema, type ActivationBinding, type CapabilityActor, type CapabilityState } from "@jarvis/contracts";
import { REGISTRY_ERROR_CODES } from "../src/errors.ts";
import { CapabilityLifecycleService } from "../src/service.ts";
import { grandfatheredCapabilityId } from "../src/skill.ts";
import { inTenantTx } from "./support/db.ts";
import { FakeActivationAuthority, RecordingPublisher } from "./support/fakes.ts";
import { evidenceOf, insertSkillRaw, insertTransitionRaw, insertVersionRaw, specOf } from "./support/raw.ts";
import {
  auditRows, countRows, DISCOVERY, EVOLUTION, expectReason, key, LEARNING, OWNER, RELEASE, SEED, SUITE, register, specInput, startCtx, stateOfVersion, step, TENANT_A, TENANT_B, versionView, walkTo, type Ctx
} from "./support/harness.ts";

/**
 * WP-EV18 K3/K6/K7: overganger gjennom tjenesten (ekte embedded Postgres som app-rollen). Hver avvisning har en lukket årsak; databasen er siste skanse (egne tester). Godkjenningen verifiseres mot en FAKE
 * aktiveringsautoritet som aldri sammenligner bindingen selv: det er REGISTERET som sammenligner hvert felt.
 */
const SEED_TENANT = "tenant-seed";
const TAMPER_TENANT = "tenant-tamper";
let ctx: Ctx;
beforeAll(async () => {
  ctx = await startCtx("ev18-transition", [TENANT_A, TENANT_B, SEED_TENANT, TAMPER_TENANT, "t-one", "t-two", "t-conc"]);
}, 120_000);
afterAll(async () => {
  await ctx.db.stop();
});

type TransitionArgs = Parameters<Ctx["service"]["transition"]>[0];

/** Et forsøk på en overgang med eksplisitt aktør/bevis/godkjenning (uten den lovlige veiens automatikk). */
async function attempt(tenant: string, id: string, version: string, to: CapabilityState, actor: CapabilityActor, extra: Partial<Record<string, unknown>> = {}): ReturnType<Ctx["service"]["transition"]> {
  const v = await versionView(ctx, tenant, id, version);
  return ctx.service.transition({ tenant_id: tenant, actor, source: "ev.test", idempotency_key: key("att"), ev_capability_id: id, version, to_state: to, expected_prev_hash: v.head_hash, ...extra } as unknown as TransitionArgs);
}

const eventsFor = (id: string) => ctx.publisher.events.filter((e) => (e.payload as { ev_capability_id?: string }).ev_capability_id === id);

describe("livssyklusen: lovlig vei", () => {
  it("E1: DISCOVERED -> SANDBOX -> VERIFIED -> APPROVED -> ACTIVE (canary fra release-pipeline)", async () => {
    const r = await register(ctx, TENANT_A);
    const states: CapabilityState[] = [];
    for (const to of ["SANDBOX", "VERIFIED", "APPROVED", "ACTIVE"] as const) {
      const result = await step(ctx, TENANT_A, r.id, r.version, to, { task_id: "task.life-1", session_id: "session.life-1" });
      expect(result.replayed).toBe(false);
      expect(result.entry.to_state).toBe(to);
      expect(result.superseded).toBeNull();
      states.push(await stateOfVersion(ctx, TENANT_A, r.id, r.version));
    }
    expect(states).toEqual(["SANDBOX", "VERIFIED", "APPROVED", "ACTIVE"]);
    const view = await ctx.reader.get(TENANT_A, r.id);
    expect(view?.active_version).toBe("1.0.0");
    const log = (await ctx.reader.transitionsSince(TENANT_A, "0", 500)).entries.filter((e) => e.ev_capability_id === r.id);
    expect(log.map((e) => [e.from_state, e.to_state, e.actor_kind])).toEqual([
      [null, "DISCOVERED", "discovery"], ["DISCOVERED", "SANDBOX", "discovery"], ["SANDBOX", "VERIFIED", "release_pipeline"], ["VERIFIED", "APPROVED", "owner"], ["APPROVED", "ACTIVE", "release_pipeline"]
    ]);
    expect(log.slice(1).every((e) => e.task_id === "task.life-1" && e.session_id === "session.life-1")).toBe(true);
    expect(log[3]?.evidence.kind).toBe("owner_approval");
    expect(log[4]?.evidence.kind).toBe("canary");
  });

  it("E2: ACTIVE krever eierens godkjenning; release-pipeline kan ikke aktivere en E2", async () => {
    const r = await register(ctx, TENANT_A, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }] }) });
    await walkTo(ctx, TENANT_A, r.id, r.version, "APPROVED");
    const canary = { kind: "canary", canary_ref: "canary.e2", result: "pass" };
    await expectReason(attempt(TENANT_A, r.id, r.version, "ACTIVE", RELEASE, { evidence: canary }), "e2_requires_owner");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("APPROVED");
    const done = await step(ctx, TENANT_A, r.id, r.version, "ACTIVE");
    expect(done.entry.actor_kind).toBe("owner");
    expect(done.entry.approval_ref).not.toBeNull();
    expect(done.entry.evidence.kind).toBe("owner_approval");
  });

  it("eieren kan også aktivere en E1 (med signert godkjenning), og avvikle fra enhver ikke-terminal tilstand", async () => {
    const a = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, a.id, a.version, "APPROVED");
    const approval = key("appr");
    const v = await versionView(ctx, TENANT_A, a.id, a.version);
    ctx.authority.grant(approval, { tenant_id: TENANT_A, ev_capability_id: a.id, version: a.version, spec_hash: v.spec_hash, target_state: "ACTIVE" }, ctx.clock.now());
    const act = await attempt(TENANT_A, a.id, a.version, "ACTIVE", OWNER, { approval_ref: approval });
    expect(act.entry.actor_kind).toBe("owner");
    for (const from of ["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE"] as const) {
      const s = await register(ctx, TENANT_A);
      await walkTo(ctx, TENANT_A, s.id, s.version, from);
      const dep = await step(ctx, TENANT_A, s.id, s.version, "DEPRECATED");
      expect(dep.entry.from_state).toBe(from);
      expect(await stateOfVersion(ctx, TENANT_A, s.id, s.version)).toBe("DEPRECATED");
    }
  });

  it("DEPRECATED er terminal: ingen vei ut, ikke engang for eieren", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "DEPRECATED");
    for (const to of ["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE", "DEPRECATED"] as const) {
      await expectReason(attempt(TENANT_A, r.id, r.version, to, OWNER, { evidence: { kind: "deprecation", reason_code: "owner_decision" } }), "edge_illegal");
    }
  });

  it("ulovlige kanter avvises med `edge_illegal` (hopp over tilstander, bakover, til seg selv)", async () => {
    const r = await register(ctx, TENANT_A);
    for (const to of ["VERIFIED", "APPROVED", "ACTIVE", "DISCOVERED"] as const) {
      await expectReason(attempt(TENANT_A, r.id, r.version, to, OWNER, { evidence: { kind: "deprecation", reason_code: "owner_decision" } }), "edge_illegal");
    }
    await walkTo(ctx, TENANT_A, r.id, r.version, "VERIFIED");
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", OWNER, {}), "edge_illegal");
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", OWNER, {}), "edge_illegal");
    await expectReason(attempt(TENANT_A, r.id, r.version, "ACTIVE", OWNER, {}), "edge_illegal");
  });
});

describe("aktørmatrisen", () => {
  it("læring kan aldri flytte en tilstand (alle måltilstander)", async () => {
    const r = await register(ctx, TENANT_A);
    for (const to of ["SANDBOX", "VERIFIED", "APPROVED", "ACTIVE", "DEPRECATED"] as const) {
      await expectReason(attempt(TENANT_A, r.id, r.version, to, LEARNING, {}), "learning_cannot_transition");
    }
    // (til samme tilstand er det en ikke-kant: `edge_illegal` kommer først i den dokumenterte rekkefølgen)
    await expectReason(attempt(TENANT_A, r.id, r.version, "DISCOVERED", LEARNING, {}), "edge_illegal");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("DISCOVERED");
  });

  it("seed-aktøren kan kun seede (ingen -> ACTIVE), aldri en overgang på en eksisterende versjon", async () => {
    const r = await register(ctx, TENANT_A);
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", SEED, {}), "seed_not_allowed");
    await expectReason(attempt(TENANT_A, r.id, r.version, "ACTIVE", SEED, {}), "edge_illegal");
  });

  it("hver aktør kan kun kantene den eier", async () => {
    const r = await register(ctx, TENANT_A);
    const sandbox = { kind: "sandbox_run", run_ref: "run.x", credential_scope: "sandbox" };
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", RELEASE, { evidence: sandbox }), "actor_not_allowed");
    const ok = await attempt(TENANT_A, r.id, r.version, "SANDBOX", EVOLUTION, { evidence: sandbox });
    expect(ok.entry.actor_kind).toBe("evolution_pipeline");
    const evalOk = { kind: "eval_result", run_ref: "evalrun.x", suite_id: SUITE.suite_id, suite_digest: SUITE.digest, result: "pass" };
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", DISCOVERY, { evidence: evalOk }), "actor_not_allowed");
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", EVOLUTION, { evidence: evalOk }), "actor_not_allowed");
    await attempt(TENANT_A, r.id, r.version, "VERIFIED", RELEASE, { evidence: evalOk });
    // APPROVED: kun eier
    await expectReason(attempt(TENANT_A, r.id, r.version, "APPROVED", RELEASE, { approval_ref: "appr.any" }), "actor_not_allowed");
    await expectReason(attempt(TENANT_A, r.id, r.version, "APPROVED", DISCOVERY, { approval_ref: "appr.any" }), "actor_not_allowed");
  });

  it("aktørens referanse må stemme med typen (eier = user:, resten = service:)", async () => {
    const r = await register(ctx, TENANT_A);
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", { kind: "discovery", ref: "user:owner-1" }, {}), "actor_not_allowed");
    await expectReason(attempt(TENANT_A, r.id, r.version, "DEPRECATED", { kind: "owner", ref: "service:owner-1" }, {}), "actor_not_allowed");
  });

  it("et avslått forsøk revideres (capability_registry.transition_denied) uten innhold fra beviset", async () => {
    const r = await register(ctx, TENANT_A);
    const before = (await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.transition_denied")).length;
    await expectReason(attempt(TENANT_A, r.id, r.version, "ACTIVE", RELEASE, { evidence: { kind: "canary", canary_ref: "canary.deny", result: "pass" } }), "edge_illegal");
    const rows = await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.transition_denied");
    expect(rows.length).toBe(before + 1);
    const last = rows[rows.length - 1]!;
    expect(last["decision"]).toBe("denied");
    expect(last["reason"]).toBe("edge_illegal");
    expect(last["actor_kind"]).toBe("system");
    const payload = last["payload"] as Record<string, unknown>;
    expect(payload["error_code"]).toBe(REGISTRY_ERROR_CODES.edge_illegal);
    expect(payload["ev_capability_id"]).toBe(r.id);
    expect(payload["to_state"]).toBe("ACTIVE");
    expect(payload).not.toHaveProperty("evidence");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("DISCOVERED");
  });
});

describe("bevis per kant", () => {
  it("sandkasse-kjøring med produksjonscredential avvises; manglende, feil type og ugyldig bevis avvises", async () => {
    const r = await register(ctx, TENANT_A);
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { evidence: { kind: "sandbox_run", run_ref: "run.p", credential_scope: "production" } }), "sandbox_credential_scope");
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, {}), "evidence_missing");
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { evidence: { kind: "canary", canary_ref: "c.1", result: "pass" } }), "evidence_kind_mismatch");
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { evidence: { kind: "sandbox_run", run_ref: "run.q", credential_scope: "none", note: "free text" } }), "evidence_invalid");
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { evidence: { kind: "sandbox_run", run_ref: "has space", credential_scope: "none" } }), "evidence_invalid");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("DISCOVERED");
  });

  it("eval-resultatet må gjelde versjonens egen suite og digest, og bestå", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "SANDBOX");
    const base = { kind: "eval_result", run_ref: "evalrun.v", suite_id: SUITE.suite_id, suite_digest: SUITE.digest, result: "pass" };
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", RELEASE, { evidence: { ...base, suite_digest: "b".repeat(64) } }), "eval_digest_mismatch");
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", RELEASE, { evidence: { ...base, suite_id: "other-suite" } }), "eval_digest_mismatch");
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", RELEASE, { evidence: { ...base, result: "fail" } }), "eval_failed");
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", RELEASE, { evidence: { ...base, suite_digest: "xyz" } }), "evidence_invalid");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("SANDBOX");
    await attempt(TENANT_A, r.id, r.version, "VERIFIED", RELEASE, { evidence: base });
  });

  it("en versjon uten eval-suite kan ikke nå VERIFIED", async () => {
    const r = await register(ctx, TENANT_A, { spec: { tool_refs: [{ tool_id: "notes", action: "read_notes" }] } });
    await walkTo(ctx, TENANT_A, r.id, r.version, "SANDBOX");
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", RELEASE, { evidence: { kind: "eval_result", run_ref: "evalrun.n", suite_id: SUITE.suite_id, suite_digest: SUITE.digest, result: "pass" } }), "eval_suite_required");
  });

  it("canary må bestå; deprecation har et lukket årsaksvokabular", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "APPROVED");
    await expectReason(attempt(TENANT_A, r.id, r.version, "ACTIVE", RELEASE, { evidence: { kind: "canary", canary_ref: "canary.f", result: "fail" } }), "canary_failed");
    await attempt(TENANT_A, r.id, r.version, "ACTIVE", RELEASE, { evidence: { kind: "canary", canary_ref: "canary.ok", result: "pass" } });
    await expectReason(attempt(TENANT_A, r.id, r.version, "DEPRECATED", OWNER, { evidence: { kind: "deprecation", reason_code: "because i said so" } }), "evidence_invalid");
    await expectReason(attempt(TENANT_A, r.id, r.version, "DEPRECATED", OWNER, { evidence: { kind: "deprecation", reason_code: "owner_decision", superseded_by: "not-a-version" } }), "evidence_invalid");
    const done = await attempt(TENANT_A, r.id, r.version, "DEPRECATED", OWNER, { evidence: { kind: "deprecation", reason_code: "recalled" } });
    expect(done.entry.evidence).toEqual({ kind: "deprecation", reason_code: "recalled" });
  });

  it("bevis som ligner en hemmelighet avvises og lagres aldri", async () => {
    const r = await register(ctx, TENANT_A);
    const secretLike = ["gh", "p_", "Q7w8".repeat(6)].join("");
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { evidence: { kind: "sandbox_run", run_ref: secretLike, credential_scope: "none" } }), "evidence_invalid");
    const rows = await ctx.db.adminPool.query("SELECT 1 FROM capability_registry_transitions WHERE tenant_id = $1 AND evidence LIKE $2", [TENANT_A, `%${secretLike}%`]);
    expect(rows.rowCount).toBe(0);
  });
});

describe("godkjenning: bundet, kontrollert på nytt, engangs og med utløp", () => {
  const needApproval = async (): Promise<{ id: string; version: string; hash: string }> => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "VERIFIED");
    return { id: r.id, version: r.version, hash: (await versionView(ctx, TENANT_A, r.id, r.version)).spec_hash };
  };

  it("mangler godkjenningen, avvises overgangen; en godkjenning på en kant som ikke krever den avvises også", async () => {
    const r = await needApproval();
    await expectReason(attempt(TENANT_A, r.id, r.version, "APPROVED", OWNER, {}), "approval_missing");
    await expectReason(attempt(TENANT_A, r.id, r.version, "APPROVED", OWNER, { approval_ref: "appr.x", evidence: { kind: "owner_approval" } }), "evidence_invalid");
    const s = await register(ctx, TENANT_A);
    await expectReason(attempt(TENANT_A, s.id, s.version, "SANDBOX", DISCOVERY, { approval_ref: "appr.y", evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" } }), "approval_not_applicable");
  });

  it.each([
    ["version", { version: "9.9.9" }],
    ["spec_hash", { spec_hash: "f".repeat(64) }],
    ["target_state", { target_state: "ACTIVE" as const }],
    ["ev_capability_id", { ev_capability_id: "cap_" + "e".repeat(24) }]
  ] as const)("avviser en godkjenning bundet til en annen %s", async (field, binding) => {
    const r = await needApproval();
    const e = await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { binding }), "approval_binding_mismatch");
    expect(e.detail).toBe(field);
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("VERIFIED");
  });

  it("avviser en godkjenning bundet til en annen tenant", async () => {
    const r = await needApproval();
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { binding: { tenant_id: TENANT_B } }), "tenant_mismatch");
  });

  it("avviser en godkjenning med en annen ref enn forespurt", async () => {
    const r = await needApproval();
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: TENANT_A, ev_capability_id: r.id, version: r.version, spec_hash: r.hash, target_state: "APPROVED" };
    ctx.authority.grant("appr.other-ref", binding, ctx.clock.now());
    ctx.authority.set(ref, { ok: true, approval: { approval_ref: "appr.other-ref", binding, approver_kind: "owner", approver_ref: OWNER.ref, issued_at: new Date(ctx.clock.now().getTime() - 1000).toISOString(), expires_at: new Date(ctx.clock.now().getTime() + 60_000).toISOString() } });
    const e = await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true }), "approval_binding_mismatch");
    expect(e.detail).toBe("approval_ref");
  });

  it("godkjenneren må være eieren og samme som aktøren", async () => {
    const r = await needApproval();
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: TENANT_A, ev_capability_id: r.id, version: r.version, spec_hash: r.hash, target_state: "APPROVED" };
    ctx.authority.grant(ref, binding, ctx.clock.now(), { approver_ref: "user:someone-else" });
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true }), "approver_actor_mismatch");
    const ref2 = key("appr");
    const good = ctx.authority.grant(ref2, binding, ctx.clock.now());
    ctx.authority.set(ref2, { ok: true, approval: { ...good, approver_kind: "service" } as never });
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: ref2, skipGrant: true }), "approver_not_owner");
  });

  it("utløpt, ikke gyldig ennå og for lang levetid avvises", async () => {
    const r = await needApproval();
    const binding: ActivationBinding = { tenant_id: TENANT_A, ev_capability_id: r.id, version: r.version, spec_hash: r.hash, target_state: "APPROVED" };
    const now = ctx.clock.now().getTime();
    const iso = (ms: number): string => new Date(now + ms).toISOString();
    const a = key("appr");
    ctx.authority.grant(a, binding, ctx.clock.now(), { issued_at: iso(-240_000), expires_at: iso(-60_000) });
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: a, skipGrant: true }), "approval_expired");
    const b = key("appr");
    ctx.authority.grant(b, binding, ctx.clock.now(), { issued_at: iso(600_000), expires_at: iso(780_000) });
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: b, skipGrant: true }), "approval_not_yet_valid");
    const c = key("appr");
    ctx.authority.grant(c, binding, ctx.clock.now(), { issued_at: iso(-60_000), expires_at: iso(900_000) });
    const e = await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: c, skipGrant: true }), "approval_malformed");
    expect(e.detail).toBe("ttl");
    const d = key("appr");
    ctx.authority.grant(d, binding, ctx.clock.now());
    ctx.clock.advance(10 * 60_000);
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: d, skipGrant: true }), "approval_expired");
  });

  it("autoritetens avvisning og en port som kaster er begge fail-closed", async () => {
    const r = await needApproval();
    const ref = key("appr");
    ctx.authority.reject(ref, "revoked");
    const e = await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true }), "approval_rejected");
    expect(e.detail).toBe("revoked");
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "APPROVED", { approval_ref: "appr.unknown", skipGrant: true }), "approval_rejected");
    const down = new FakeActivationAuthority();
    down.throwOnVerify = true;
    const svc = new CapabilityLifecycleService({ pool: ctx.db.appPool, clock: ctx.clock, authority: down, catalog: ctx.catalog, ids: ctx.ids, events: new RecordingPublisher() });
    const v = await versionView(ctx, TENANT_A, r.id, r.version);
    const err = await expectReason(svc.transition({ tenant_id: TENANT_A, actor: OWNER, source: "ev.test", idempotency_key: key("down"), ev_capability_id: r.id, version: r.version, to_state: "APPROVED", expected_prev_hash: v.head_hash, approval_ref: "appr.down" }), "approval_rejected");
    expect(err.detail).toBe("unavailable");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("VERIFIED");
  });

  it("bevisraden bygges av registeret (ikke av kalleren) og bærer godkjenningens fakta", async () => {
    const r = await needApproval();
    const done = await step(ctx, TENANT_A, r.id, r.version, "APPROVED");
    const ev = done.entry.evidence as Record<string, unknown>;
    expect(Object.keys(ev).sort()).toEqual(["approval_ref", "approver_ref", "expires_at", "issued_at", "kind"]);
    expect(ev["approver_ref"]).toBe(OWNER.ref);
    expect(done.entry.approval_ref).toBe(ev["approval_ref"]);
  });

  it("en godkjenning kan ikke gjenbrukes (engangs): samme ref på en annen kant avvises som replay", async () => {
    const r = await needApproval();
    const shared = key("appr");
    const bindingApproved: ActivationBinding = { tenant_id: TENANT_A, ev_capability_id: r.id, version: r.version, spec_hash: r.hash, target_state: "APPROVED" };
    ctx.authority.grant(shared, bindingApproved, ctx.clock.now());
    await attempt(TENANT_A, r.id, r.version, "APPROVED", OWNER, { approval_ref: shared });
    // En (feilende) autoritet utsteder SAMME ref også for ACTIVE: registeret husker at refen er brukt.
    ctx.authority.grant(shared, { ...bindingApproved, target_state: "ACTIVE" }, ctx.clock.now());
    await expectReason(attempt(TENANT_A, r.id, r.version, "ACTIVE", OWNER, { approval_ref: shared }), "approval_replayed");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("APPROVED");
  });

  it("en replay med en ANNEN godkjenning enn den som ble brukt avvises (`idempotency_conflict`), og med samme godkjenning er den en replay", async () => {
    const r = await needApproval();
    const idem = key("idem");
    const first = await step(ctx, TENANT_A, r.id, r.version, "APPROVED", { idempotency_key: idem });
    await expectReason(attempt(TENANT_A, r.id, r.version, "APPROVED", OWNER, { idempotency_key: idem, approval_ref: "appr.someone-elses" }), "idempotency_conflict");
    const same = await attempt(TENANT_A, r.id, r.version, "APPROVED", OWNER, { idempotency_key: idem, approval_ref: first.entry.approval_ref });
    expect(same.replayed).toBe(true);
    expect(same.entry.entry_hash).toBe(first.entry.entry_hash);
  });

  it("en avvist overgang bruker ikke opp godkjenningen (den kan brukes når overgangen er lovlig)", async () => {
    const r = await needApproval();
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: TENANT_A, ev_capability_id: r.id, version: r.version, spec_hash: r.hash, target_state: "APPROVED" };
    ctx.authority.grant(ref, binding, ctx.clock.now());
    const v = await versionView(ctx, TENANT_A, r.id, r.version);
    await expectReason(attempt(TENANT_A, r.id, r.version, "APPROVED", OWNER, { approval_ref: ref, expected_prev_hash: "0".repeat(64) }), "concurrent_transition");
    expect((await versionView(ctx, TENANT_A, r.id, r.version)).head_hash).toBe(v.head_hash);
    const ok = await attempt(TENANT_A, r.id, r.version, "APPROVED", OWNER, { approval_ref: ref });
    expect(ok.entry.approval_ref).toBe(ref);
  });
});

describe("samtidighet og idempotens", () => {
  it("foreldet expected_prev_hash avvises (`concurrent_transition`)", async () => {
    const r = await register(ctx, TENANT_A);
    const stale = (await versionView(ctx, TENANT_A, r.id, r.version)).head_hash;
    await step(ctx, TENANT_A, r.id, r.version, "SANDBOX");
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "VERIFIED", { expected_prev_hash: stale }), "concurrent_transition");
    await expectReason(step(ctx, TENANT_A, r.id, r.version, "VERIFIED", { expected_prev_hash: "0".repeat(64) }), "concurrent_transition");
  });

  it("nøyaktig én vinner når flere samtidige overganger har samme forventede hode", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "SANDBOX");
    const head = (await versionView(ctx, TENANT_A, r.id, r.version)).head_hash;
    const before = await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A);
    const runs = await Promise.allSettled(Array.from({ length: 8 }, () => step(ctx, TENANT_A, r.id, r.version, "VERIFIED", { expected_prev_hash: head })));
    const won = runs.filter((x) => x.status === "fulfilled");
    const lost = runs.filter((x): x is PromiseRejectedResult => x.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(7);
    for (const l of lost) expect((l.reason as { reason?: string }).reason).toBe("concurrent_transition");
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A)).toBe(before + 1);
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("VERIFIED");
  });

  it("samtidige aktiveringer av to versjoner gir nøyaktig én ACTIVE (den andre avvikles)", async () => {
    const r = await register(ctx, TENANT_A);
    const second = await ctx.service.registerVersion({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: r.id, version: "1.1.0", spec: specInput(), source_ref: "radar.item-9" });
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "APPROVED");
    await walkTo(ctx, TENANT_A, r.id, second.version, "APPROVED");
    const results = await Promise.allSettled([step(ctx, TENANT_A, r.id, "1.0.0", "ACTIVE"), step(ctx, TENANT_A, r.id, second.version, "ACTIVE")]);
    // Den ene vinner låsen først; den andre feiler på foreldet hode (supersede flytter hodet til den første), eller lykkes etter å ha avviklet den første.
    expect(results.filter((x) => x.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    const view = await ctx.reader.get(TENANT_A, r.id);
    expect(view?.versions.filter((v) => v.state === "ACTIVE")).toHaveLength(1);
    const active = view?.versions.filter((v) => v.state === "ACTIVE")[0];
    expect(view?.active_version).toBe(active?.version);
    for (const f of results.filter((x): x is PromiseRejectedResult => x.status === "rejected")) expect((f.reason as { reason?: string }).reason).toBe("concurrent_transition");
  });

  it("samme idempotensnøkkel gir samme resultat (replay) uten ny rad eller ny hendelse", async () => {
    const r = await register(ctx, TENANT_A);
    const idem = key("idem");
    const first = await step(ctx, TENANT_A, r.id, r.version, "SANDBOX", { idempotency_key: idem });
    const rows = await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A);
    const published = eventsFor(r.id).length;
    const again = await attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { idempotency_key: idem, evidence: { kind: "sandbox_run", run_ref: "run.replay", credential_scope: "none" }, expected_prev_hash: "0".repeat(64) });
    expect(again.replayed).toBe(true);
    expect(again.entry.entry_hash).toBe(first.entry.entry_hash);
    // B-L8: ingen ny RAD, men hendelsen sendes PÅ NYTT (idempotent: samme `dedupe_key` = entry_hash og samme innhold gir `duplicate` hos den ekte skriveren): en tapt hendelse repareres ved å kalle på nytt med samme nøkkel
    expect(again.events).toEqual([{ entry_hash: first.entry.entry_hash, published: true, error: null }]);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A)).toBe(rows);
    const sent = eventsFor(r.id);
    expect(sent.length).toBe(published + 1);
    expect(sent.slice(-2).map((e) => e.dedupe_key)).toEqual([first.entry.entry_hash, first.entry.entry_hash]);
    // samme INNHOLD (kun id og sporing er nye), så den ekte skriveren gir `duplicate` og aldri en `conflict`
    const content = (e: (typeof sent)[number]): unknown => ({ ...e, event_id: "", trace_id: "", span_id: "" });
    expect(content(sent[sent.length - 1]!)).toEqual(content(sent[sent.length - 2]!));
  });

  it("B-L8: en hendelse som feilet første gang (utboksen nede) sendes ved en gjentakelse med samme nøkkel; overgangen er den samme raden", async () => {
    const r = await register(ctx, TENANT_A);
    const idem = key("idem");
    ctx.publisher.failWith = new TypeError("utboks nede");
    let first;
    try {
      first = await step(ctx, TENANT_A, r.id, r.version, "SANDBOX", { idempotency_key: idem });
      expect(first.events).toEqual([{ entry_hash: first.entry.entry_hash, published: false, error: "TypeError" }]);
    } finally {
      ctx.publisher.failWith = null;
    }
    const before = eventsFor(r.id).length;
    const again = await attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { idempotency_key: idem, evidence: { kind: "sandbox_run", run_ref: "run.retry", credential_scope: "none" } });
    expect(again.replayed).toBe(true);
    expect(again.entry.entry_hash).toBe(first.entry.entry_hash);
    expect(again.events).toEqual([{ entry_hash: first.entry.entry_hash, published: true, error: null }]);
    expect(eventsFor(r.id).length).toBe(before + 1);
  });

  it("B-L8: den gjentatte hendelsen bærer den LAGREDE sporingen (task_id og session_id) fra første innkalling, også når gjentakelsen ikke oppgir dem", async () => {
    const r = await register(ctx, TENANT_A);
    const idem = key("idem");
    ctx.publisher.failWith = new TypeError("utboks nede");
    try {
      await step(ctx, TENANT_A, r.id, r.version, "SANDBOX", { idempotency_key: idem, task_id: "task.replay-1", session_id: "session.replay-1" });
    } finally {
      ctx.publisher.failWith = null;
    }
    const before = eventsFor(r.id).length;
    const again = await attempt(TENANT_A, r.id, r.version, "SANDBOX", DISCOVERY, { idempotency_key: idem, evidence: { kind: "sandbox_run", run_ref: "run.retry", credential_scope: "none" } });
    expect(again.replayed).toBe(true);
    const sent = eventsFor(r.id).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ task_id: "task.replay-1", session_id: "session.replay-1", actor_ref: DISCOVERY.ref });
  });

  it("B-L8: en gjentatt AKTIVERING sender også avviklingen av forrige ACTIVE (begge hendelsene, i rekkefølge) når begge feilet første gang", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "ACTIVE");
    await ctx.service.registerVersion({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: r.id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" });
    await walkTo(ctx, TENANT_A, r.id, "2.0.0", "APPROVED");
    const head = await versionView(ctx, TENANT_A, r.id, "2.0.0");
    const input = {
      tenant_id: TENANT_A, actor: RELEASE, source: "ev.test", idempotency_key: key("act"), ev_capability_id: r.id, version: "2.0.0", to_state: "ACTIVE", expected_prev_hash: head.head_hash,
      evidence: { kind: "canary", canary_ref: key("canary"), result: "pass" }
    } as unknown as TransitionArgs;
    ctx.publisher.failWith = new TypeError("utboks nede");
    let first;
    try {
      first = await ctx.service.transition(input);
    } finally {
      ctx.publisher.failWith = null;
    }
    expect(first.events.map((e) => e.published)).toEqual([false, false]);
    expect(first.superseded?.to_state).toBe("DEPRECATED");
    const before = eventsFor(r.id).length;
    const again = await ctx.service.transition(input);
    expect(again.replayed).toBe(true);
    expect(again.superseded?.entry_hash).toBe(first.superseded?.entry_hash);
    expect(again.events.map((e) => [e.entry_hash, e.published])).toEqual([[first.superseded?.entry_hash, true], [first.entry.entry_hash, true]]);
    const sent = eventsFor(r.id).slice(before);
    expect(sent.map((e) => [(e.payload as { prior_state: string }).prior_state, (e.payload as { new_state: string }).new_state, (e.payload as { capability_version: string }).capability_version])).toEqual([
      ["ACTIVE", "DEPRECATED", "v1.0.0"],
      ["APPROVED", "ACTIVE", "v2.0.0"]
    ]);
  });

  it("samme nøkkel med annet innhold avvises (`idempotency_conflict`)", async () => {
    const r = await register(ctx, TENANT_A);
    const idem = key("idem");
    await step(ctx, TENANT_A, r.id, r.version, "SANDBOX", { idempotency_key: idem });
    await expectReason(attempt(TENANT_A, r.id, r.version, "DEPRECATED", OWNER, { idempotency_key: idem, evidence: { kind: "deprecation", reason_code: "owner_decision" } }), "idempotency_conflict");
    await expectReason(attempt(TENANT_A, r.id, r.version, "SANDBOX", EVOLUTION, { idempotency_key: idem, evidence: { kind: "sandbox_run", run_ref: "run.z", credential_scope: "none" } }), "idempotency_conflict");
  });

  it("samtidige kall med samme nøkkel gir én rad (de øvrige er replay)", async () => {
    const r = await register(ctx, TENANT_A);
    const idem = key("idem");
    const before = await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A);
    const runs = await Promise.all(Array.from({ length: 5 }, () => step(ctx, TENANT_A, r.id, r.version, "SANDBOX", { idempotency_key: idem })));
    expect(runs.filter((x) => !x.replayed)).toHaveLength(1);
    expect(new Set(runs.map((x) => x.entry.entry_hash)).size).toBe(1);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A)).toBe(before + 1);
  });

  it("ukjent skill og versjon, og en skill i en annen tenant, avvises", async () => {
    const r = await register(ctx, TENANT_A);
    await expectReason(ctx.service.transition({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("u"), ev_capability_id: "cap_" + "1".repeat(24), version: "1.0.0", to_state: "SANDBOX", expected_prev_hash: "0".repeat(64), evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" } }), "skill_unknown");
    await expectReason(ctx.service.transition({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("u"), ev_capability_id: r.id, version: "7.0.0", to_state: "SANDBOX", expected_prev_hash: "0".repeat(64), evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" } }), "version_unknown");
    await expectReason(ctx.service.transition({ tenant_id: TENANT_B, actor: DISCOVERY, source: "ev.test", idempotency_key: key("u"), ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: "0".repeat(64), evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" } }), "skill_unknown");
  });

  it("ugyldig inndata avvises (ukjent felt, ugyldig tilstand, ugyldig hash)", async () => {
    const r = await register(ctx, TENANT_A);
    const base = { tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: "0".repeat(64) };
    await expectReason(ctx.service.transition({ ...base, idempotency_key: key("i"), extra: 1 } as never), "spec_invalid");
    await expectReason(ctx.service.transition({ ...base, idempotency_key: key("i"), to_state: "RUNNING" } as never), "spec_invalid");
    await expectReason(ctx.service.transition({ ...base, idempotency_key: key("i"), expected_prev_hash: "abc" } as never), "spec_invalid");
    await expectReason(ctx.service.transition({ ...base, idempotency_key: "has space" } as never), "spec_invalid");
  });
});

describe("maks én ACTIVE per skill", () => {
  it("ny aktivering avvikler den forrige i samme transaksjon (to hendelser, i rekkefølge)", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "ACTIVE");
    const v2 = await ctx.service.registerVersion({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: r.id, version: "2.0.0", spec: specInput(), source_ref: "radar.item-3" });
    await walkTo(ctx, TENANT_A, r.id, v2.version, "APPROVED");
    ctx.publisher.events.length = 0;
    const done = await step(ctx, TENANT_A, r.id, v2.version, "ACTIVE");
    expect(done.superseded?.from_state).toBe("ACTIVE");
    expect(done.superseded?.to_state).toBe("DEPRECATED");
    expect(done.superseded?.version).toBe("1.0.0");
    expect(done.superseded?.evidence).toEqual({ kind: "deprecation", reason_code: "superseded", superseded_by: "2.0.0" });
    expect(BigInt(done.superseded!.seq)).toBeLessThan(BigInt(done.entry.seq));
    expect(done.entry.prev_hash).toBe(done.superseded!.entry_hash);
    const view = await ctx.reader.get(TENANT_A, r.id);
    expect(view?.active_version).toBe("2.0.0");
    expect(view?.versions.map((v) => [v.version, v.state])).toEqual([["1.0.0", "DEPRECATED"], ["2.0.0", "ACTIVE"]]);
    const events = eventsFor(r.id);
    // hendelsen bærer versjonen som `v` + semver (Q-A: CI0 avviser rene tall med sju sifre eller flere)
    expect(events.map((e) => [(e.payload as { capability_version: string }).capability_version, (e.payload as { new_state: string }).new_state])).toEqual([["v1.0.0", "DEPRECATED"], ["v2.0.0", "ACTIVE"]]);
    expect(done.events.map((e) => e.published)).toEqual([true, true]);
  });

  it("avviklingen av forrige versjon klarer en idempotensnøkkel på 100 tegn (nøkkelen til avviklingen AVLEDES, den hektes ikke på)", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "ACTIVE");
    const v2 = await ctx.service.registerVersion({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: r.id, version: "1.0.1", spec: specInput(), source_ref: "radar.item-7" });
    await walkTo(ctx, TENANT_A, r.id, v2.version, "APPROVED");
    const longKey = `k${"x".repeat(99)}`;
    expect(longKey).toHaveLength(100);
    const done = await step(ctx, TENANT_A, r.id, v2.version, "ACTIVE", { idempotency_key: longKey });
    expect(done.superseded?.idempotency_key).toMatch(/^sup\.[0-9a-f]{40}$/);
    expect(await stateOfVersion(ctx, TENANT_A, r.id, "1.0.0")).toBe("DEPRECATED");
    expect(await stateOfVersion(ctx, TENANT_A, r.id, v2.version)).toBe("ACTIVE");
  });

  it("en skill kan ikke ha to ACTIVE versjoner selv om en kaller prøver (ingen kant APPROVED -> ACTIVE uten supersede)", async () => {
    const r = await register(ctx, TENANT_A);
    const v2 = await ctx.service.registerVersion({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: r.id, version: "1.1.0", spec: specInput(), source_ref: "radar.item-4" });
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "ACTIVE");
    await walkTo(ctx, TENANT_A, r.id, v2.version, "ACTIVE");
    const view = await ctx.reader.get(TENANT_A, r.id);
    expect(view?.versions.filter((v) => v.state === "ACTIVE")).toHaveLength(1);
    expect(await stateOfVersion(ctx, TENANT_A, r.id, "1.0.0")).toBe("DEPRECATED");
  });
});

describe("hendelsen (CapabilityStateChanged) etter commit", () => {
  it("bærer kun refs/enum/versjon, nøkkel = entry_hash, intern tillit og sporing fra innkallingen", async () => {
    const r = await register(ctx, TENANT_A);
    ctx.publisher.events.length = 0;
    const done = await step(ctx, TENANT_A, r.id, r.version, "SANDBOX", { task_id: "task.evt-1", session_id: "session.evt-1" });
    expect(ctx.publisher.events).toHaveLength(1);
    const e = ctx.publisher.events[0]!;
    expect(e.event_type).toBe("CapabilityStateChanged");
    expect(e.payload_schema_version).toBe("1.0.0");
    expect(e.source_system).toBe("ev.capability-registry");
    expect(e.dedupe_key).toBe(done.entry.entry_hash);
    expect(e.tenant_id).toBe(TENANT_A);
    expect(e.trust_level).toBe("internal");
    expect(e.task_id).toBe("task.evt-1");
    expect(e.session_id).toBe("session.evt-1");
    expect(e.actor_ref).toBe(DISCOVERY.ref);
    expect(e.occurred_at).toBe(done.entry.at);
    expect(e.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(e.span_id).toMatch(/^[0-9a-f]{16}$/);
    const payload = CapabilityStateChangedPayloadSchema.parse(e.payload);
    expect(payload).toEqual({ ev_capability_id: r.id, prior_state: "DISCOVERED", new_state: "SANDBOX", capability_version: "v1.0.0", policy_refs: [expect.stringMatching(/^sandbox:run\./)] });
    expect(Object.keys(e.payload).sort()).toEqual(["capability_version", "ev_capability_id", "new_state", "policy_refs", "prior_state"]);
  });

  it("eierens overgang bærer pseudonymet som person og godkjenningen som policy-ref", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "VERIFIED");
    ctx.publisher.events.length = 0;
    const done = await step(ctx, TENANT_A, r.id, r.version, "APPROVED");
    const e = ctx.publisher.events[0]!;
    expect(e.actor_ref).toBe("user:owner-1");
    expect((e.payload as { policy_refs: string[] }).policy_refs).toEqual([`approval:${done.entry.approval_ref}`]);
  });

  it("sendes ETTER commit (raden er allerede synlig for en annen forbindelse)", async () => {
    const seen: number[] = [];
    const probe = {
      async publish(event: { dedupe_key: string }): Promise<void> {
        const r = await ctx.db.adminPool.query("SELECT 1 FROM capability_registry_transitions WHERE entry_hash = $1", [event.dedupe_key]);
        seen.push(r.rowCount ?? 0);
      }
    };
    const svc = new CapabilityLifecycleService({ pool: ctx.db.appPool, clock: ctx.clock, authority: ctx.authority, catalog: ctx.catalog, ids: ctx.ids, events: probe });
    const r = await register(ctx, TENANT_A);
    const v = await versionView(ctx, TENANT_A, r.id, r.version);
    await svc.transition({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("probe"), ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: v.head_hash, evidence: { kind: "sandbox_run", run_ref: "run.probe", credential_scope: "none" } });
    expect(seen).toEqual([1]);
  });

  it("en utboks som feiler endrer ikke overgangen: den er committet og rapportert (kun feilklasse)", async () => {
    const r = await register(ctx, TENANT_A);
    ctx.publisher.failWith = new TypeError("outbox secret-looking detail must not leak");
    try {
      const done = await step(ctx, TENANT_A, r.id, r.version, "SANDBOX");
      expect(done.events).toEqual([{ entry_hash: done.entry.entry_hash, published: false, error: "TypeError" }]);
      expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("SANDBOX");
      expect((await ctx.reader.transitionsSince(TENANT_A, "0", 500)).entries.some((e) => e.entry_hash === done.entry.entry_hash)).toBe(true);
    } finally {
      ctx.publisher.failWith = null;
    }
  });

  it("en avvist overgang sender ingen hendelse", async () => {
    const r = await register(ctx, TENANT_A);
    const before = ctx.publisher.events.length;
    await expectReason(attempt(TENANT_A, r.id, r.version, "VERIFIED", OWNER, {}), "edge_illegal");
    expect(ctx.publisher.events.length).toBe(before);
  });
});

describe("revisjon per overgang", () => {
  it("hver overgang har en audit-rad med seq og entry_hash, merket med tenant, person og oppgave", async () => {
    const r = await register(ctx, TENANT_A);
    const done = await step(ctx, TENANT_A, r.id, r.version, "SANDBOX", { task_id: "task.aud-1", session_id: "session.aud-1" });
    const rows = await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.transition");
    const mine = rows.find((row) => (row["payload"] as { entry_hash?: string }).entry_hash === done.entry.entry_hash);
    expect(mine?.["task_id"]).toBe("task.aud-1");
    expect(mine?.["session_id"]).toBe("session.aud-1");
    expect(mine?.["action"]).toBe("DISCOVERED->SANDBOX");
    expect((mine?.["payload"] as { seq: string }).seq).toBe(done.entry.seq);
    expect(mine?.["capability_class"]).toBe("A");
  });

  it("supersede revideres også (begge overgangene)", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "ACTIVE");
    const v2 = await ctx.service.registerVersion({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: r.id, version: "1.0.1", spec: specInput(), source_ref: "radar.item-5" });
    await walkTo(ctx, TENANT_A, r.id, v2.version, "APPROVED");
    const done = await step(ctx, TENANT_A, r.id, v2.version, "ACTIVE");
    const rows = await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.transition");
    const hashes = rows.map((row) => (row["payload"] as { entry_hash?: string }).entry_hash);
    expect(hashes).toContain(done.superseded!.entry_hash);
    expect(hashes).toContain(done.entry.entry_hash);
  });
});

describe("E3 (frosset baseline: kun via databasens seed-vei, aldri via tjenesten)", () => {
  beforeAll(async () => {
    const report = await ctx.service.seedBaseline({ tenant_id: SEED_TENANT, source: "ev.test" });
    // tjenesten seeder aldri E3 (B-M2/A-L5): verktøyet rapporteres avvist
    expect(report.rejected).toEqual([{ slug: "owner_controls.kill_switch", reason: "e3_rejected" }]);
    // en frosset E3-baseline kan i dag kun lages som databasens `system_seed`-rad (en fremtidig, eier-signert forsegling, EV18c/EV22): her bygges den rått for å bevise at tjenesten behandler den som frosset
    const app = await ctx.db.connect("app");
    try {
      await inTenantTx(app, SEED_TENANT, async () => {
        const id = grandfatheredCapabilityId("owner_controls.kill_switch");
        expect(await insertSkillRaw(app, SEED_TENANT, id, "owner_controls.kill_switch", "grandfathered")).toBeNull();
        expect(await insertVersionRaw(app, SEED_TENANT, id, "1.0.0", specOf({ tool_refs: [{ tool_id: "owner_controls", action: "kill_switch" }], eval_suite_ref: null }), { activation_class: "E3", risk_class: "D" })).toBeNull();
        expect(await insertTransitionRaw(app, SEED_TENANT, { id, version: "1.0.0", from: null, to: "ACTIVE", actor: "system_seed", evidence: evidenceOf("baseline") })).toBeNull();
      });
    } finally {
      await app.end();
    }
  });

  it("kun eieren kan avvikle en E3; ingen annen overgang finnes", async () => {
    const id = grandfatheredCapabilityId("owner_controls.kill_switch");
    const view = await ctx.reader.get(SEED_TENANT, id);
    expect(view?.versions[0]?.activation_class).toBe("E3");
    expect(view?.versions[0]?.state).toBe("ACTIVE");
    const dep = { evidence: { kind: "deprecation", reason_code: "owner_decision" } };
    await expectReason(attempt(SEED_TENANT, id, "1.0.0", "DEPRECATED", RELEASE, dep), "e3_frozen");
    await expectReason(attempt(SEED_TENANT, id, "1.0.0", "DEPRECATED", LEARNING, dep), "learning_cannot_transition");
    await expectReason(attempt(SEED_TENANT, id, "1.0.0", "DEPRECATED", SEED, dep), "seed_not_allowed");
    await expectReason(attempt(SEED_TENANT, id, "1.0.0", "SANDBOX", OWNER, {}), "edge_illegal");
    const done = await attempt(SEED_TENANT, id, "1.0.0", "DEPRECATED", OWNER, dep);
    expect(done.entry.to_state).toBe("DEPRECATED");
  });

  it("en seedet E1 kan avvikles av release-pipeline og får en ny versjon gjennom den vanlige veien", async () => {
    const id = grandfatheredCapabilityId("notes.read_notes");
    const view = await ctx.reader.get(SEED_TENANT, id);
    expect(view?.origin).toBe("grandfathered");
    expect(view?.active_version).toBe("1.0.0");
    const v2 = await ctx.service.registerVersion({ tenant_id: SEED_TENANT, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: id, version: "1.1.0", spec: specInput(), source_ref: "radar.item-6" });
    expect(v2.entry.to_state).toBe("DISCOVERED");
    await walkTo(ctx, SEED_TENANT, id, "1.1.0", "ACTIVE");
    expect(await stateOfVersion(ctx, SEED_TENANT, id, "1.0.0")).toBe("DEPRECATED");
    expect(await stateOfVersion(ctx, SEED_TENANT, id, "1.1.0")).toBe("ACTIVE");
  });
});

describe("tenant-isolasjon", () => {
  it("en annen tenant ser ikke skillen og kan ikke flytte den", async () => {
    const r = await register(ctx, TENANT_A);
    expect(await ctx.reader.get(TENANT_B, r.id)).toBeNull();
    expect(await ctx.reader.stateOf(TENANT_B, r.id)).toBeNull();
    expect((await ctx.reader.list(TENANT_B)).skills.some((s) => s.ev_capability_id === r.id)).toBe(false);
    expect((await ctx.reader.transitionsSince(TENANT_B, "0", 500)).entries.some((e) => e.ev_capability_id === r.id)).toBe(false);
  });

  it("hver tenants kjede er sin egen: seq starter på 1 og hodet er per tenant", async () => {
    await register(ctx, "t-one");
    await register(ctx, "t-one");
    await register(ctx, "t-two");
    const one = (await ctx.reader.transitionsSince("t-one", "0", 500)).entries;
    const two = (await ctx.reader.transitionsSince("t-two", "0", 500)).entries;
    expect(one.map((e) => e.seq)).toEqual(["1", "2"]);
    expect(two.map((e) => e.seq)).toEqual(["1"]);
    expect(one[0]?.prev_hash).toBe("0".repeat(64));
    expect(two[0]?.prev_hash).toBe("0".repeat(64));
    expect(one[0]?.entry_hash).not.toBe(two[0]?.entry_hash);
    expect((await ctx.service.verifyChain("t-one")).ok).toBe(true);
    expect((await ctx.service.verifyChain("t-two")).ok).toBe(true);
  });
});

describe("kjeden under samtidighet", () => {
  it("samtidige registreringer i samme tenant gir en sammenhengende kjede uten hull (1..n) som verifiseres", async () => {
    await Promise.all(Array.from({ length: 12 }, () => register(ctx, "t-conc")));
    const log = (await ctx.reader.transitionsSince("t-conc", "0", 500)).entries;
    expect(log).toHaveLength(12);
    expect(log.map((e) => e.seq)).toEqual(log.map((_, i) => String(i + 1)));
    for (let i = 1; i < log.length; i += 1) expect(log[i]?.prev_hash).toBe(log[i - 1]?.entry_hash);
    expect((await ctx.service.verifyChain("t-conc")).ok).toBe(true);
  });

  it("samtidige overganger på ULIKE skills i samme tenant lykkes alle og holder kjeden hel", async () => {
    const skills = await Promise.all(Array.from({ length: 6 }, () => register(ctx, "t-conc")));
    const results = await Promise.allSettled(skills.map((s) => step(ctx, "t-conc", s.id, s.version, "SANDBOX")));
    expect(results.every((x) => x.status === "fulfilled")).toBe(true);
    expect((await ctx.service.verifyChain("t-conc")).ok).toBe(true);
  });
});

describe("verifyChain: to uavhengige verifiseringer og tukling oppdages", () => {
  it("en uberørt kjede er ok (SQL og TypeScript, kanoniske spesifikasjoner)", async () => {
    const report = await ctx.service.verifyChain(TENANT_A);
    expect(report.ok).toBe(true);
    expect(report.db_broken_seq).toBeNull();
    expect(report.ts_broken_seq).toBeNull();
    expect(report.spec_problems).toEqual([]);
    expect(report.count).toBeGreaterThan(50);
    expect(report.head).toEqual(await ctx.reader.head(TENANT_A));
  });

  it("endret overgangsrad (rolle-omgåelse som superbruker) gir brudd i begge verifiseringene", async () => {
    const r = await register(ctx, TAMPER_TENANT);
    await walkTo(ctx, TAMPER_TENANT, r.id, r.version, "VERIFIED");
    expect((await ctx.service.verifyChain(TAMPER_TENANT)).ok).toBe(true);
    const client = await ctx.db.connect("admin");
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE capability_registry_transitions SET actor_ref = 'service:intruder' WHERE tenant_id = $1 AND to_state = 'SANDBOX'", [TAMPER_TENANT]);
      await client.query("COMMIT");
    } finally {
      await client.end();
    }
    const report = await ctx.service.verifyChain(TAMPER_TENANT);
    expect(report.ok).toBe(false);
    expect(report.db_broken_seq).toBe("2");
    expect(report.ts_broken_seq).toBe("2");
  });

  it("endret spesifikasjonstekst (hashen stemmer ikke lenger) rapporteres som spec_problems", async () => {
    const r = await register(ctx, TAMPER_TENANT);
    const client = await ctx.db.connect("admin");
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE capability_registry_versions SET spec = replace(spec, 'read_notes', 'list_notes') WHERE tenant_id = $1 AND ev_capability_id = $2", [TAMPER_TENANT, r.id]);
      await client.query("COMMIT");
    } finally {
      await client.end();
    }
    const report = await ctx.service.verifyChain(TAMPER_TENANT);
    expect(report.spec_problems).toContain(`${r.id}@${r.version}`);
    expect(report.ok).toBe(false);
  });
});
