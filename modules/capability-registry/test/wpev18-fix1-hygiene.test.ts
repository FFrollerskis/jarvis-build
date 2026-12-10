import { randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_RESERVED_KEY_PREFIXES, canonicalStringify, isReservedCapabilityKey, type CapabilityReviewRequest, type JsonValue } from "@jarvis/contracts";
import { reviewRequestsForDrift, type DriftReport } from "../src/drift.ts";
import { CapabilityRegistryError, REGISTRY_ERROR_CODES } from "../src/errors.ts";
import { canonicalJson, plainCopy } from "../src/json.ts";
import { baselineDigest, chainIsIntact, supersedeKey } from "../src/service.ts";
import { grandfatheredCapabilityId } from "../src/skill.ts";
import { mapDatabaseError } from "../src/store.ts";
import { isE3ToolNamespace } from "../src/risk.ts";
import { standardCatalogEntries } from "./support/fakes.ts";
import { auditRows, countRows, DISCOVERY, expectReason, key, nextSlug, OWNER, register, RELEASE, specInput, startCtx, stateOfVersion, step, versionView, walkTo, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 fiks-runde 1, lave funn: nøkkelrom (A-L1/B-L6), gjennomgangsforespørsler (A-L2/B-L7), revisjon av avvisninger (A-L3/B-L4/B-L5), kanonisk JSON (A-L4), databasefeil (A-L6), seeding uten kallerkatalog (B-M2) og kjedens `ok` (S20).
 * Alt går mot ekte kode (og ekte embedded Postgres der databasen er med): ingen testlokale kopier av logikken.
 */
const T_KEY = "hy-key";
const T_REV = "hy-rev";
const T_AUD = "hy-aud";
const T_REG = "hy-reg";
const T_SEED = "hy-seed";
const T_SEED2 = "hy-seed2";
const T_JSON = "hy-json";
let ctx: Ctx;
beforeAll(async () => {
  ctx = await startCtx("ev18-fix1-hygiene", [T_KEY, T_REV, T_AUD, T_REG, T_SEED, T_SEED2, T_JSON]);
}, 180_000);
afterAll(async () => {
  await ctx.db.stop();
});

type TIn = Parameters<Ctx["service"]["transition"]>[0];

/** Token-formede verdier bygges ved kjøring (aldri som bokstaver i kildekoden). */
const slackLike = (): string => {
  const digits = (n: number): string => Array.from({ length: n }, () => String(randomInt(0, 10))).join("");
  const lower = (n: number): string => Array.from({ length: n }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(0, 36)]).join("");
  return `${["xo", "xb"].join("")}-${digits(12)}-${digits(12)}-${lower(24)}`;
};
const ghLike = (): string => ["gh", "p_"].join("") + randomBytes(27).toString("base64").replace(/[^A-Za-z0-9]/g, "C").slice(0, 36);

const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof CapabilityRegistryError ? `${e.reason}${e.detail === null ? "" : `:${e.detail}`}` : `RAW:${String(e).slice(0, 100)}`;
  }
};

const allAuditText = async (tenant: string): Promise<string> => JSON.stringify((await ctx.db.adminPool.query("SELECT * FROM audit_events WHERE tenant_id = $1", [tenant])).rows);

// ---------------------------------------------------------------------------------------------------- A-L1/B-L6: reserverte nøkkelprefikser

describe("A-L1/B-L6: nøkkelprefiksene sup., seed. og drift. er registerets egne (en kaller kan aldri forhåndsbruke dem)", () => {
  it("listen er nøyaktig de tre prefiksene, og predikatet treffer dem og bare dem", () => {
    expect([...CAPABILITY_RESERVED_KEY_PREFIXES]).toEqual(["sup.", "seed.", "drift."]);
    for (const k of ["sup.a", "seed.a", "drift.a", "sup.", "drift.0123"]) expect(isReservedCapabilityKey(k), k).toBe(true);
    for (const k of ["sup", "seed", "drift", "xsup.a", "Sup.a", "reg.1", "activate.planned.key.0001", "supersede.a", "seeded.a", "drifted.a"]) expect(isReservedCapabilityKey(k), k).toBe(false);
  });

  it.each(["sup.abc", "seed.abc", "drift.abc"])("registerSkill, registerVersion og transition avviser nøkkelen %s (key_reserved), skriver ingenting og reviderer avslaget", async (reserved) => {
    const r = await register(ctx, T_KEY);
    const v = await versionView(ctx, T_KEY, r.id, r.version);
    const skills0 = await countRows(ctx.db.adminPool, "capability_registry_skills", T_KEY);
    const transitions0 = await countRows(ctx.db.adminPool, "capability_registry_transitions", T_KEY);
    const register0 = (await auditRows(ctx.db.adminPool, T_KEY, "capability_registry.register_denied")).length;
    const denied0 = (await auditRows(ctx.db.adminPool, T_KEY, "capability_registry.transition_denied")).length;

    const e1 = await expectReason(ctx.service.registerSkill({ tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: reserved, slug: nextSlug("rk"), version: "1.0.0", spec: specInput(), source_ref: "radar.1" }), "key_reserved");
    expect(e1.code).toBe(REGISTRY_ERROR_CODES.key_reserved);
    await expectReason(ctx.service.registerVersion({ tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: reserved, ev_capability_id: r.id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" }), "key_reserved");
    await expectReason(
      ctx.service.transition({
        tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: reserved, ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: v.head_hash, evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" }
      } as unknown as TIn),
      "key_reserved"
    );
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", T_KEY)).toBe(skills0);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", T_KEY)).toBe(transitions0);
    expect(await stateOfVersion(ctx, T_KEY, r.id, r.version)).toBe("DISCOVERED");
    expect((await auditRows(ctx.db.adminPool, T_KEY, "capability_registry.register_denied")).length).toBe(register0 + 2);
    expect((await auditRows(ctx.db.adminPool, T_KEY, "capability_registry.transition_denied")).length).toBe(denied0 + 1);
  });

  it("B-L6 C4 (snudd): en nøkkel i `sup.`-rommet kan ikke forhåndsbrukes for å blokkere en aktivering; aktiveringen avvikler forrige ACTIVE som vanlig", async () => {
    const v1 = await register(ctx, T_KEY);
    await walkTo(ctx, T_KEY, v1.id, v1.version, "ACTIVE");
    await ctx.service.registerVersion({ tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: v1.id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" });
    await walkTo(ctx, T_KEY, v1.id, "2.0.0", "APPROVED");
    const victimKey = key("activate.planned");
    const squat = supersedeKey(victimKey);
    expect(squat).toMatch(/^sup\.[0-9a-f]{40}$/);
    // angriperen prøver å forhåndsbruke den avledede nøkkelen i en annen registrering: avvist før noe lagres
    await expectReason(
      ctx.service.registerSkill({ tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: squat, slug: nextSlug("squat"), version: "1.0.0", spec: specInput(), source_ref: "radar.3" }),
      "key_reserved"
    );
    const head = await versionView(ctx, T_KEY, v1.id, "2.0.0");
    const done = await ctx.service.transition({
      tenant_id: T_KEY, actor: RELEASE, source: "ev.test", idempotency_key: victimKey, ev_capability_id: v1.id, version: "2.0.0", to_state: "ACTIVE", expected_prev_hash: head.head_hash, evidence: { kind: "canary", canary_ref: key("canary"), result: "pass" }
    } as unknown as TIn);
    expect(done.entry.to_state).toBe("ACTIVE");
    expect(done.superseded?.idempotency_key).toBe(squat);
    expect(await stateOfVersion(ctx, T_KEY, v1.id, "1.0.0")).toBe("DEPRECATED");
    expect(await stateOfVersion(ctx, T_KEY, v1.id, "2.0.0")).toBe("ACTIVE");
  });

  it("B-L6 C4b (snudd): en `seed.`-nøkkel kan ikke forhåndsbrukes for å avbryte en seeding; seedingen går gjennom", async () => {
    const entries = standardCatalogEntries();
    const digest = baselineDigest(entries);
    const slug = "notes.read_notes";
    const squat = `seed.${digest.slice(0, 16)}.${grandfatheredCapabilityId(slug).slice(4, 16)}`;
    await expectReason(
      ctx.service.registerSkill({ tenant_id: T_SEED, actor: DISCOVERY, source: "ev.test", idempotency_key: squat, slug: "hy.squat", version: "1.0.0", spec: specInput(), source_ref: "radar.4" }),
      "key_reserved"
    );
    const report = await ctx.service.seedBaseline({ tenant_id: T_SEED, source: "ev.seed" });
    expect(report.seeded_active).toBe(entries.filter((e) => !isE3ToolNamespace(e.tool_id)).length);
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", T_SEED)).toBe(report.seeded_active);
  });

  it("alle nøkler registeret selv avleder (seeding, avvikling av forrige ACTIVE, drift) ligger i de reserverte prefiksene, og en kallers egne nøkler gjør det aldri", async () => {
    const seeded = await ctx.db.adminPool.query("SELECT idempotency_key FROM capability_registry_transitions WHERE tenant_id = $1", [T_SEED]);
    expect(seeded.rows.length).toBeGreaterThan(0);
    for (const row of seeded.rows as Array<{ idempotency_key: string }>) expect(row.idempotency_key).toMatch(/^seed\.[0-9a-f]{16}\.[0-9a-f]{12}$/);
    const superseded = await ctx.db.adminPool.query("SELECT idempotency_key FROM capability_registry_transitions WHERE tenant_id = $1 AND evidence LIKE '%\"reason_code\":\"superseded\"%'", [T_KEY]);
    expect(superseded.rows.length).toBeGreaterThan(0);
    for (const row of superseded.rows as Array<{ idempotency_key: string }>) expect(row.idempotency_key).toMatch(/^sup\.[0-9a-f]{40}$/);
    const callers = await ctx.db.adminPool.query("SELECT idempotency_key FROM capability_registry_transitions WHERE tenant_id = $1 AND idempotency_key NOT LIKE 'sup.%'", [T_KEY]);
    for (const row of callers.rows as Array<{ idempotency_key: string }>) expect(isReservedCapabilityKey(row.idempotency_key), row.idempotency_key).toBe(false);
    const report: DriftReport = {
      findings: [{ kind: "class_raised", ev_capability_id: "cap_" + "a".repeat(24), slug: "notes.x", version: "1.0.0", state: "ACTIVE", tool_ref: null, stored: { risk_class: "A", activation_class: "E1" }, derived: { risk_class: "C", activation_class: "E2" } }],
      checked_skills: 1, checked_versions: 1, catalog_entries: 1
    };
    for (const request of reviewRequestsForDrift(T_KEY, report, { kind: "discovery", ref: "service:drift-1" }, "ev.test")) expect(request.idempotency_key).toMatch(/^drift\.[0-9a-f]{40}$/);
  });

  it("supersedeKey er deterministisk, hashet og alltid i `sup.`-rommet med fast lengde (en lang kallernøkkel sprenger aldri taket)", () => {
    const keys = ["k", "a".repeat(100), "x.y:z", "activate.1", "Æ"];
    for (const k of keys) {
      const derived = supersedeKey(k);
      expect(derived).toMatch(/^sup\.[0-9a-f]{40}$/);
      expect(derived).toBe(supersedeKey(k));
      expect(derived.length).toBe(44);
      expect(isReservedCapabilityKey(derived)).toBe(true);
    }
    expect(new Set(keys.map(supersedeKey)).size).toBe(keys.length);
  });

  it("gjennomgangsforespørsler: `sup.` og `seed.` avvises alltid, `drift.` kun for læringsprojeksjonen (drift-hjelperens egne nøkler er lov for de andre aktørene)", async () => {
    const r = await register(ctx, T_KEY);
    const base = (over: Partial<CapabilityReviewRequest>): CapabilityReviewRequest => ({
      tenant_id: T_KEY, ev_capability_id: r.id, requested_by: { kind: "discovery", ref: "service:radar-1" }, reason_code: "drift_detected", source: "ev.test", idempotency_key: key("rev"), ...over
    });
    for (const kind of ["discovery", "owner", "learning_projection"] as const) {
      const ref = kind === "owner" ? "user:owner-1" : "service:x-1";
      await expectReason(ctx.reader.requestReview(base({ requested_by: { kind, ref }, idempotency_key: "sup.0001" })), "key_reserved");
      await expectReason(ctx.reader.requestReview(base({ requested_by: { kind, ref }, idempotency_key: "seed.0001" })), "key_reserved");
    }
    await expectReason(ctx.reader.requestReview(base({ requested_by: { kind: "learning_projection", ref: "service:learning-1" }, idempotency_key: "drift.0001" })), "key_reserved");
    const allowed = await ctx.reader.requestReview(base({ idempotency_key: `drift.${"c".repeat(40)}` }));
    expect(allowed.inserted).toBe(true);
    // en annen aktør kan ikke gjenbruke nøkkelen drift-hjelperen avleder, for en annen forespørsel (konflikt, ikke stille svelging)
    await expectReason(ctx.reader.requestReview(base({ idempotency_key: `drift.${"c".repeat(40)}`, reason_code: "tool_missing" })), "idempotency_conflict");
  });
});

// ---------------------------------------------------------------------------------------------------- A-L2/B-L7: gjennomgangsforespørsler

describe("A-L2/B-L7: requestReview skiller replay fra konflikt, og typen henger sammen med referansen", () => {
  let id = "";
  let other = "";
  beforeAll(async () => {
    const r = await register(ctx, T_REV);
    id = r.id;
    other = (await register(ctx, T_REV)).id;
    await ctx.service.registerVersion({ tenant_id: T_REV, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" });
  }, 60_000);

  const request = (over: Partial<CapabilityReviewRequest> = {}): CapabilityReviewRequest => ({
    tenant_id: T_REV, ev_capability_id: id, version: "1.0.0", requested_by: { kind: "learning_projection", ref: "service:learning-1" }, reason_code: "degraded_evidence", evidence_ref: "evidence.1", source: "ci.skill-learning",
    idempotency_key: "fixed.key.1", ...over
  });

  it("nøyaktig samme forespørsel er en replay: ingen ny rad, samme request_id, og ingen ny revisjon", async () => {
    const first = await ctx.reader.requestReview(request({ idempotency_key: key("same") }));
    const req = request({ idempotency_key: key("same2") });
    const a = await ctx.reader.requestReview(req);
    const audits0 = (await auditRows(ctx.db.adminPool, T_REV, "capability_registry.review_requested")).length;
    const b = await ctx.reader.requestReview(req);
    expect(a.inserted).toBe(true);
    expect(b).toEqual({ inserted: false, request_id: a.request_id });
    expect(first.request_id).not.toBe(a.request_id);
    expect((await auditRows(ctx.db.adminPool, T_REV, "capability_registry.review_requested")).length).toBe(audits0);
  });

  it.each([
    ["en annen skill (samme versjon)", () => ({ ev_capability_id: other })],
    ["en annen skill (uten versjon)", () => ({ ev_capability_id: other, version: undefined })],
    ["en annen versjon", () => ({ version: "2.0.0" })],
    ["ingen versjon (hele skillen)", () => ({ version: undefined })],
    ["en annen grunn", () => ({ reason_code: "recalled_evidence" as const })],
    ["en annen bevis-ref", () => ({ evidence_ref: "evidence.2" })],
    ["ingen bevis-ref", () => ({ evidence_ref: undefined })],
    ["en annen aktørtype", () => ({ requested_by: { kind: "discovery" as const, ref: "service:learning-1" } })],
    ["en annen aktør-ref", () => ({ requested_by: { kind: "learning_projection" as const, ref: "service:learning-2" } })]
  ])("samme nøkkel med %s er idempotency_conflict (aldri en stille svelging), og ingenting nytt lagres", async (_name, change) => {
    const k = key("conflict");
    const first = await ctx.reader.requestReview(request({ idempotency_key: k }));
    expect(first.inserted).toBe(true);
    const before = await countRows(ctx.db.adminPool, "capability_registry_review_requests", T_REV);
    const next = { ...request({ idempotency_key: k }), ...change() } as CapabilityReviewRequest;
    for (const optional of ["version", "evidence_ref"] as const) if (next[optional] === undefined) delete (next as unknown as Record<string, unknown>)[optional];
    await expectReason(ctx.reader.requestReview(next), "idempotency_conflict");
    expect(await countRows(ctx.db.adminPool, "capability_registry_review_requests", T_REV)).toBe(before);
    // den første forespørselen er uendret
    const row = await ctx.db.adminPool.query("SELECT reason_code, evidence_ref FROM capability_registry_review_requests WHERE tenant_id = $1 AND request_id = $2", [T_REV, first.request_id]);
    expect(row.rows[0]).toEqual({ reason_code: "degraded_evidence", evidence_ref: "evidence.1" });
  });

  it("kilde, oppgave og sesjon er ikke del av identiteten: en retry fra en annen kilde er fortsatt en replay", async () => {
    const k = key("retry");
    const a = await ctx.reader.requestReview(request({ idempotency_key: k, task_id: "task.1" }));
    const b = await ctx.reader.requestReview(request({ idempotency_key: k, task_id: "task.2", source: "ci.retry-worker" }));
    expect(b).toEqual({ inserted: false, request_id: a.request_id });
  });

  it("typen må henge sammen med referansen: en eier er `user:`, alt annet er `service:` (review_actor_not_allowed)", async () => {
    await expectReason(ctx.reader.requestReview(request({ idempotency_key: key("k"), requested_by: { kind: "owner", ref: "service:owner-1" } })), "review_actor_not_allowed");
    for (const kind of ["discovery", "evolution_pipeline", "release_pipeline", "learning_projection"] as const) {
      const e = await expectReason(ctx.reader.requestReview(request({ idempotency_key: key("k"), requested_by: { kind, ref: "user:owner-1" } })), "review_actor_not_allowed");
      expect(e.detail).toBe("actor_ref");
    }
    expect((await ctx.reader.requestReview(request({ idempotency_key: key("k"), requested_by: { kind: "owner", ref: "user:owner-1" } }))).inserted).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------- A-L3/B-L4: revisjon av avvisninger skannes

describe("A-L3/B-L4: ingen kallerbestemt verdi havner rått i revisjonen av et avslag (token-formede felt erstattes med en fast kode)", () => {
  it("transition: token-formet task_id, session_id, kilde, aktørreferanse og person gir en revidert avvisning uten et eneste token i noen audit_events-rad", async () => {
    const r = await register(ctx, T_AUD);
    const v = await versionView(ctx, T_AUD, r.id, r.version);
    const [task, session, source, person] = [ghLike(), ghLike(), slackLike(), ghLike()];
    const denied0 = (await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.transition_denied")).length;
    const out = await reasonOf(
      ctx.service.transition({
        tenant_id: T_AUD, actor: { kind: "owner", ref: `user:${person}` }, source, idempotency_key: key("aud"), ev_capability_id: r.id, version: r.version, to_state: "DEPRECATED", expected_prev_hash: v.head_hash,
        task_id: task, session_id: session, evidence: { kind: "deprecation", reason_code: "owner_decision" }
      } as unknown as TIn)
    );
    expect(out).toBe("evidence_invalid:secret_shaped");
    expect(await stateOfVersion(ctx, T_AUD, r.id, r.version)).toBe("DISCOVERED");
    const denials = await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.transition_denied");
    expect(denials.length).toBe(denied0 + 1);
    const last = denials[denials.length - 1]!;
    expect(last["reason"]).toBe("evidence_invalid");
    expect(last["task_id"]).toBe("redacted");
    expect(last["session_id"]).toBe("redacted");
    expect(last["person_id"]).toBe("redacted");
    expect(last["payload"]).toMatchObject({ actor_ref: "redacted", source: "redacted", actor_kind: "owner", to_state: "DEPRECATED", error_code: REGISTRY_ERROR_CODES.evidence_invalid });
    const text = await allAuditText(T_AUD);
    for (const token of [task, session, source, person]) expect(text).not.toContain(token);
  });

  it("transition: ufarlige felt står uendret i revisjonen (person, oppgave, sesjon, kilde er ikke «redacted» uten grunn)", async () => {
    const r = await register(ctx, T_AUD);
    const v = await versionView(ctx, T_AUD, r.id, r.version);
    const out = await reasonOf(
      ctx.service.transition({
        tenant_id: T_AUD, actor: OWNER, source: "ev.test", idempotency_key: key("aud"), ev_capability_id: r.id, version: r.version, to_state: "ACTIVE", expected_prev_hash: v.head_hash, task_id: "task.ok-1", session_id: "session.ok-1",
        evidence: { kind: "canary", canary_ref: "c.1", result: "pass" }
      } as unknown as TIn)
    );
    expect(out).toBe("edge_illegal");
    const denials = await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.transition_denied");
    const last = denials[denials.length - 1]!;
    expect(last["task_id"]).toBe("task.ok-1");
    expect(last["session_id"]).toBe("session.ok-1");
    expect(last["person_id"]).toBe("owner-1");
    expect(last["payload"]).toMatchObject({ actor_ref: OWNER.ref, source: "ev.test" });
  });

  it("registrering: token-formet slug, kilde, sesjon og oppgave gir en revidert avvisning (register_denied) uten et eneste token, og aldri sluggen eller spesifikasjonen", async () => {
    const [slug, source, session, task] = [ghLike().toLowerCase(), slackLike(), ghLike(), ghLike()];
    const denied0 = (await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.register_denied")).length;
    const out = await reasonOf(ctx.service.registerSkill({ tenant_id: T_AUD, actor: DISCOVERY, source, idempotency_key: key("reg"), slug, version: "1.0.0", spec: specInput(), source_ref: "radar.1", session_id: session, task_id: task }));
    expect(out).toMatch(/^spec_invalid:secret_shaped$/);
    const denials = await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.register_denied");
    expect(denials.length).toBe(denied0 + 1);
    const last = denials[denials.length - 1]!;
    expect(last["reason"]).toBe("spec_invalid");
    expect(last["session_id"]).toBe("redacted");
    expect(last["task_id"]).toBe("redacted");
    expect(last["payload"]).toMatchObject({ source: "redacted", actor_kind: "discovery", actor_ref: DISCOVERY.ref, version: "1.0.0", error_code: REGISTRY_ERROR_CODES.spec_invalid });
    const text = await allAuditText(T_AUD);
    for (const token of [slug, source, session, task]) expect(text).not.toContain(token);
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", T_AUD)).toBeGreaterThan(0); // tenantens andre skills er uberørt
  });
});

describe("A-L3/B-L5: en token-formet eier-referanse i en avvist registrering blir «redacted» i person og aktørreferanse", () => {
  it("registerSkill: person_id og payload.actor_ref er faste koder, og tokenet står ingen steder i revisjonen", async () => {
    const person = ghLike();
    const denied0 = (await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.register_denied")).length;
    const out = await reasonOf(ctx.service.registerSkill({ tenant_id: T_AUD, actor: { kind: "owner", ref: `user:${person}` }, source: "ev.test", idempotency_key: key("reg"), slug: ghLike().toLowerCase(), version: "1.0.0", spec: specInput(), source_ref: "radar.1" }));
    expect(out).toBe("spec_invalid:secret_shaped");
    const denials = await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.register_denied");
    expect(denials.length).toBe(denied0 + 1);
    const last = denials[denials.length - 1]!;
    expect(last["person_id"]).toBe("redacted");
    expect(last["payload"]).toMatchObject({ actor_kind: "owner", actor_ref: "redacted", source: "ev.test" });
    expect(await allAuditText(T_AUD)).not.toContain(person);
  });

  it("registerVersion: samme regel (person, aktørreferanse, kilde, oppgave og sesjon)", async () => {
    const r = await register(ctx, T_AUD);
    const [person, source, task, session] = [ghLike(), slackLike(), ghLike(), ghLike()];
    const denied0 = (await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.register_denied")).length;
    const out = await reasonOf(
      ctx.service.registerVersion({ tenant_id: T_AUD, actor: { kind: "owner", ref: `user:${person}` }, source, idempotency_key: key("rv"), ev_capability_id: r.id, version: "1.0.0", spec: specInput(), source_ref: "radar.2", task_id: task, session_id: session })
    );
    expect(out).toBe("version_exists");
    const denials = await auditRows(ctx.db.adminPool, T_AUD, "capability_registry.register_denied");
    expect(denials.length).toBe(denied0 + 1);
    const last = denials[denials.length - 1]!;
    expect(last).toMatchObject({ person_id: "redacted", task_id: "redacted", session_id: "redacted", action: "register_version" });
    expect(last["payload"]).toMatchObject({ actor_ref: "redacted", source: "redacted", ev_capability_id: r.id });
    const text = await allAuditText(T_AUD);
    for (const token of [person, source, task, session]) expect(text).not.toContain(token);
  });
});

// ---------------------------------------------------------------------------------------------------- B-M1: sporings-refs avvises ved inngangen

describe("B-M1: `task_id` og `session_id` som CI0 ville forkastet avvises ved inngangen (spec_invalid), på hvert inngangspunkt", () => {
  const BAD = ["https:example", "email:person-1", "phone:12345678", "name:x.y", "www.example.org", "1234567", "12.34.567", "id:abc"];

  it.each(BAD)("%s", async (bad) => {
    const r = await register(ctx, T_KEY);
    const v = await versionView(ctx, T_KEY, r.id, r.version);
    for (const field of ["task_id", "session_id"] as const) {
      const extra = { [field]: bad };
      const skills0 = await countRows(ctx.db.adminPool, "capability_registry_skills", T_KEY);
      const e1 = await expectReason(ctx.service.registerSkill({ tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: key("reg"), slug: nextSlug("tr"), version: "1.0.0", spec: specInput(), source_ref: "radar.1", ...extra }), "spec_invalid");
      expect(e1.detail).toBe(field);
      await expectReason(ctx.service.registerVersion({ tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: r.id, version: "9.0.0", spec: specInput(), source_ref: "radar.2", ...extra }), "spec_invalid");
      await expectReason(
        ctx.service.transition({ tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: key("tr"), ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: v.head_hash, evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" }, ...extra } as unknown as TIn),
        "spec_invalid"
      );
      await expectReason(ctx.service.seedBaseline({ tenant_id: T_SEED2, source: "ev.seed", ...extra }), "spec_invalid");
      expect(await countRows(ctx.db.adminPool, "capability_registry_skills", T_KEY)).toBe(skills0);
    }
    expect(await stateOfVersion(ctx, T_KEY, r.id, r.version)).toBe("DISCOVERED");
  });

  it("kontroll: lovlige refs (også UUID og tall med bokstaver) godtas", async () => {
    const r = await register(ctx, T_KEY);
    const v = await versionView(ctx, T_KEY, r.id, r.version);
    const done = await ctx.service.transition({
      tenant_id: T_KEY, actor: DISCOVERY, source: "ev.test", idempotency_key: key("tr"), ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: v.head_hash,
      evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" }, task_id: "11111111-2222-4333-8444-555555555555", session_id: "s1234567x"
    } as unknown as TIn);
    expect(done.entry).toMatchObject({ task_id: "11111111-2222-4333-8444-555555555555", session_id: "s1234567x" });
  });
});

// ---------------------------------------------------------------------------------------------------- B-L5: avvisninger av registreringer revideres

describe("B-L5: avviste registreringer revideres med faste koder (register_denied), aldri med slug, spesifikasjon eller verktøy", () => {
  const registerAudit = async (): Promise<Array<Record<string, unknown>>> => auditRows(ctx.db.adminPool, T_REG, "capability_registry.register_denied");

  it.each([
    ["e3_rejected", () => specInput({ tool_refs: [{ tool_id: "owner_controls", action: "kill_switch" }] })],
    ["class_understated", () => specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }], claimed: { risk_class: "A" } })],
    ["tool_ref_unknown", () => specInput({ tool_refs: [{ tool_id: "ghosttool", action: "vanish" }] })],
    ["spec_invalid", () => ({ tool_refs: [] })]
  ] as const)("%s: én revisjonsrad med fast kode, uten slug, spesifikasjon eller verktøynavn", async (reason, spec) => {
    const before = (await registerAudit()).length;
    const slug = nextSlug("audsecret");
    const out = await reasonOf(ctx.service.registerSkill({ tenant_id: T_REG, actor: DISCOVERY, source: "ev.test", idempotency_key: key("reg"), slug, version: "1.0.0", spec: spec(), source_ref: "radar.1", task_id: "task.reg-1" }));
    expect(out.split(":")[0]).toBe(reason);
    const rows = await registerAudit();
    expect(rows.length).toBe(before + 1);
    const last = rows[rows.length - 1]!;
    expect(last["reason"]).toBe(reason);
    expect(last["decision"]).toBe("denied");
    expect(last["action"]).toBe("register_skill");
    expect(last["task_id"]).toBe("task.reg-1");
    expect(Object.keys(last["payload"] as Record<string, unknown>).sort()).toEqual(["actor_kind", "actor_ref", "error_code", "source", "version"]);
    const text = JSON.stringify(last);
    for (const secret of [slug, "owner_controls", "kill_switch", "ghosttool", "vanish", "write_note"]) expect(text).not.toContain(secret);
  });

  it("slug_reserved, slug_taken og key_reserved revideres også", async () => {
    const first = nextSlug("dup");
    await ctx.service.registerSkill({ tenant_id: T_REG, actor: DISCOVERY, source: "ev.test", idempotency_key: key("reg"), slug: first, version: "1.0.0", spec: specInput(), source_ref: "radar.1" });
    const reasons: string[] = [];
    for (const [slug, idempotency_key] of [
      ["notes.read_notes", key("reg")],
      [first, key("reg")],
      [nextSlug("rk"), "seed.abc"]
    ] as const) {
      const before = (await registerAudit()).length;
      reasons.push(await reasonOf(ctx.service.registerSkill({ tenant_id: T_REG, actor: DISCOVERY, source: "ev.test", idempotency_key, slug, version: "1.0.0", spec: specInput(), source_ref: "radar.1" })));
      expect((await registerAudit()).length).toBe(before + 1);
    }
    expect(reasons).toEqual(["slug_reserved", "slug_taken", "key_reserved"]);
  });

  it("registerVersion: en avvist versjon revideres med skill-id og fast kode", async () => {
    const r = await register(ctx, T_REG);
    const before = (await registerAudit()).length;
    expect(await reasonOf(ctx.service.registerVersion({ tenant_id: T_REG, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: r.id, version: "1.0.0", spec: specInput(), source_ref: "radar.2" }))).toBe("version_exists");
    const rows = await registerAudit();
    expect(rows.length).toBe(before + 1);
    const last = rows[rows.length - 1]!;
    expect(last["action"]).toBe("register_version");
    expect(last["reason"]).toBe("version_exists");
    expect(last["payload"]).toMatchObject({ ev_capability_id: r.id, version: "1.0.0", actor_kind: "discovery", error_code: REGISTRY_ERROR_CODES.version_exists });
  });

  it("en vellykket registrering gir ingen register_denied-rad, og en replay heller ikke", async () => {
    const before = (await registerAudit()).length;
    const k = key("reg");
    const slug = nextSlug("okreg");
    await ctx.service.registerSkill({ tenant_id: T_REG, actor: DISCOVERY, source: "ev.test", idempotency_key: k, slug, version: "1.0.0", spec: specInput(), source_ref: "radar.1" });
    await ctx.service.registerSkill({ tenant_id: T_REG, actor: DISCOVERY, source: "ev.test", idempotency_key: k, slug, version: "1.0.0", spec: specInput(), source_ref: "radar.1" });
    expect((await registerAudit()).length).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------------- A-L6: databasefeil

describe("A-L6: en databasefeil uten kjent årsak er en FAST kode (store_error:<SQLSTATE>), aldri databasens tekst", () => {
  it("en registrering i en tenant som ikke finnes (fremmednøkkel) gir store_error:23503 og lekker ingen databasetekst", async () => {
    const err = await expectReason(ctx.service.registerSkill({ tenant_id: "hy-no-such-tenant", actor: DISCOVERY, source: "ev.test", idempotency_key: key("reg"), slug: nextSlug("ghost"), version: "1.0.0", spec: specInput(), source_ref: "radar.1" }), "store_error");
    expect(err.detail).toBe("23503");
    expect(err.message).toBe("capability_registry:store_error:23503");
    expect(err.code).toBe(REGISTRY_ERROR_CODES.store_error);
    expect(err.message).not.toMatch(/violates|foreign key|constraint|tenants|relation/i);
  });

  describe("mapDatabaseError (ren)", () => {
    const pgError = (fields: Record<string, unknown>): unknown => Object.assign(new Error(String(fields["message"] ?? "db")), fields);
    const reasonAndDetail = (error: unknown): string => {
      const mapped = mapDatabaseError(error);
      return mapped instanceof CapabilityRegistryError ? `${mapped.reason}${mapped.detail === null ? "" : `:${mapped.detail}`}` : `RAW:${String(mapped)}`;
    };

    it.each([
      ["en ukjent SQLSTATE", pgError({ code: "22P02", message: "invalid input syntax for type bigint: \"super-secret-value\"" }), "store_error:22P02"],
      ["en SQLSTATE med bokstaver", pgError({ code: "XX000", message: "internal" }), "store_error:XX000"],
      ["en fremmednøkkel", pgError({ code: "23503", message: "insert violates foreign key constraint \"x\"", constraint: "x" }), "store_error:23503"],
      ["en feil uten kode", new Error("connection reset"), "store_error:unknown"],
      ["en kode med feil format", pgError({ code: "not-a-sqlstate" }), "store_error:unknown"],
      ["en kode som ikke er en streng", pgError({ code: 23505 }), "store_error:unknown"],
      ["null", null, "store_error:unknown"],
      ["en streng", "boom", "store_error:unknown"],
      ["unik-brudd: godkjenning brukt", pgError({ code: "23505", constraint: "capability_registry_transitions_approval_once" }), "approval_replayed"],
      ["unik-brudd: idempotensnøkkel (overgang)", pgError({ code: "23505", constraint: "capability_registry_transitions_idempotency_key" }), "idempotency_conflict"],
      ["unik-brudd: idempotensnøkkel (forespørsel)", pgError({ code: "23505", constraint: "capability_registry_review_requests_idempotency_key" }), "idempotency_conflict"],
      ["unik-brudd: slug", pgError({ code: "23505", constraint: "capability_registry_skills_slug_key" }), "slug_taken"],
      ["unik-brudd: skill-id", pgError({ code: "23505", constraint: "capability_registry_skills_pkey" }), "slug_taken"],
      ["unik-brudd: versjon", pgError({ code: "23505", constraint: "capability_registry_versions_pkey" }), "version_exists"],
      ["unik-brudd: annen", pgError({ code: "23505", constraint: "something_else" }), "concurrent_transition"],
      ["unik-brudd uten navn", pgError({ code: "23505" }), "concurrent_transition"],
      ["CHECK-brudd", pgError({ code: "23514", message: "new row violates check constraint" }), "database_constraint"],
      ["RLS-avvisning", pgError({ code: "42501", message: "new row violates row-level security policy for table x" }), "tenant_mismatch"],
      ["manglende rettighet (ikke RLS)", pgError({ code: "42501", message: "permission denied for table x" }), "store_error:42501"],
      ["triggerens lukkede årsak", pgError({ code: "23514", message: "capability_registry:edge_illegal" }), "edge_illegal"],
      ["triggerens ukjente ord", pgError({ code: "P0001", message: "capability_registry:not_a_reason" }), "store_error:P0001"]
    ])("%s", (_name, error, expected) => {
      expect(reasonAndDetail(error)).toBe(expected);
    });

    it("en registerfeil går gjennom uendret, og feilens egen tekst gjengis aldri i resultatet", () => {
      const own = new CapabilityRegistryError("slug_taken");
      expect(mapDatabaseError(own)).toBe(own);
      const mapped = mapDatabaseError(pgError({ code: "22P02", message: "contains super-secret-value" })) as CapabilityRegistryError;
      expect(mapped.message).toBe("capability_registry:store_error:22P02");
      expect(JSON.stringify(mapped)).not.toContain("super-secret-value");
    });
  });
});

// ---------------------------------------------------------------------------------------------------- A-L4: kanonisk JSON

describe("A-L4: canonicalJson (registerets lokale kanoniske tekst) og plainCopy", () => {
  it("`undefined` utelates som i JSON.stringify: aldri teksten `undefined`", () => {
    expect(canonicalJson({ a: 1, b: undefined, c: [undefined, 2], d: { e: undefined } })).toBe('{"a":1,"c":[null,2],"d":{}}');
    expect(canonicalJson({ b: undefined })).toBe("{}");
    expect(canonicalJson([undefined])).toBe("[null]");
    expect(canonicalJson({ z: 1, a: 2, m: { y: 1, b: 2 } })).toBe('{"a":2,"m":{"b":2,"y":1},"z":1}');
    expect(canonicalJson("ø\"\\")).toBe(JSON.stringify("ø\"\\"));
    expect(canonicalJson(null)).toBe("null");
    expect(() => JSON.parse(canonicalJson({ k: undefined, n: [undefined] }))).not.toThrow();
  });

  it("er byte-lik canonicalStringify i kontraktene for alle definerte verdier (600 tilfeldige JSON-verdier, fast frø)", () => {
    let t = 424242;
    const rnd = (): number => {
      t = (t + 0x6d2b79f5) >>> 0;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)] as X;
    const gen = (depth: number): JsonValue => {
      const kind = depth > 3 ? Math.floor(rnd() * 4) : Math.floor(rnd() * 6);
      if (kind === 0) return null;
      if (kind === 1) return rnd() < 0.5;
      if (kind === 2) return pick([0, 1, -1, 3.5, 1e21, 123456789, -0.25]);
      if (kind === 3) return pick(["", "a", "ø", "漢字", "😀", 'q"uote', "back\\slash", "line\nbreak", "tab\t", "\u0001"]);
      if (kind === 4) return Array.from({ length: Math.floor(rnd() * 4) }, () => gen(depth + 1));
      const out: Record<string, JsonValue> = {};
      for (let i = Math.floor(rnd() * 5); i > 0; i -= 1) out[pick(["a", "b", "c", "ø", "z", "10", "2", "k.k", "漢"]) + String(Math.floor(rnd() * 3))] = gen(depth + 1);
      return out;
    };
    for (let i = 0; i < 600; i += 1) {
      const value = gen(0);
      expect(canonicalJson(value), JSON.stringify(value)).toBe(canonicalStringify(value));
    }
  });

  it("avviser det som ikke er JSON: funksjon, symbol, bigint, ikke-endelige tall og det som er for dypt; en ren `undefined` på toppnivå", () => {
    for (const bad of [() => 1, Symbol("x"), 10n, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined]) expect(() => canonicalJson(bad)).toThrow(CapabilityRegistryError);
    expect(() => canonicalJson({ nested: { f: () => 1 } })).toThrow(CapabilityRegistryError);
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(/spec_invalid:not_json/);
    let deep: unknown = 1;
    for (let i = 0; i < 70; i += 1) deep = { d: deep };
    expect(() => canonicalJson(deep)).toThrow(/spec_invalid:too_deep/);
    let ok: unknown = 1;
    for (let i = 0; i < 60; i += 1) ok = { d: ok };
    expect(() => canonicalJson(ok)).not.toThrow();
  });

  it("et bevis med `superseded_by: undefined` lagres kanonisk uten nøkkelen, og kjeden verifiseres (SQL og TypeScript)", async () => {
    const r = await register(ctx, T_JSON);
    await walkTo(ctx, T_JSON, r.id, r.version, "ACTIVE");
    const done = await step(ctx, T_JSON, r.id, r.version, "DEPRECATED", { evidence: { kind: "deprecation", reason_code: "owner_decision", superseded_by: undefined } });
    expect(done.entry.evidence).toEqual({ kind: "deprecation", reason_code: "owner_decision" });
    const stored = await ctx.db.adminPool.query("SELECT evidence FROM capability_registry_transitions WHERE tenant_id = $1 AND seq = $2::bigint", [T_JSON, done.entry.seq]);
    expect((stored.rows[0] as { evidence: string }).evidence).toBe('{"kind":"deprecation","reason_code":"owner_decision"}');
    const report = await ctx.service.verifyChain(T_JSON);
    expect(report).toMatchObject({ ok: true, db_broken_seq: null, ts_broken_seq: null, spec_problems: [] });
  });

  describe("plainCopy: en frisk, ren kopi av portsvar", () => {
    it("kopierer kun egne, tellbare dataegenskaper til objekter uten prototype; lister kopieres elementvis", () => {
      const source = { a: 1, nested: { b: [1, { c: "x" }] }, n: null, u: undefined };
      const copy = plainCopy(source) as Record<string, unknown>;
      expect(copy).toEqual(source);
      expect(Object.getPrototypeOf(copy)).toBeNull();
      expect(Object.getPrototypeOf((copy["nested"] as Record<string, unknown>))).toBeNull();
      expect(copy).not.toBe(source);
      expect(copy["nested"]).not.toBe(source.nested);
      const list = (copy["nested"] as Record<string, unknown>)["b"] as unknown[];
      expect(Array.isArray(list)).toBe(true);
      expect(list).not.toBe(source.nested.b);
      expect(list[1]).not.toBe(source.nested.b[1]);
      expect(Object.getPrototypeOf(list[1])).toBeNull();
    });

    it("felt som bare arves fra en prototype følger ikke med, og `__proto__` blir en vanlig nøkkel (ikke en prototype)", () => {
      const inherited = plainCopy(Object.create({ ok: true })) as Record<string, unknown>;
      expect(Object.keys(inherited)).toEqual([]);
      const parsed = JSON.parse('{"x":1,"__proto__":{"polluted":true}}') as Record<string, unknown>;
      const copy = plainCopy(parsed) as Record<string, unknown>;
      expect(Object.keys(copy).sort()).toEqual(["__proto__", "x"]);
      expect(Object.getPrototypeOf(copy)).toBeNull();
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    });

    it("en getter leses nøyaktig én gang", () => {
      let reads = 0;
      const obj: Record<string, unknown> = {};
      Object.defineProperty(obj, "v", {
        enumerable: true,
        get() {
          reads += 1;
          return reads;
        }
      });
      const copy = plainCopy(obj) as Record<string, unknown>;
      expect(copy["v"]).toBe(1);
      expect(copy["v"]).toBe(1);
      expect(reads).toBe(1);
    });

    it("kaster for funksjoner, symboler, bigint og for dype strukturer", () => {
      for (const bad of [{ f: () => 1 }, { s: Symbol("x") }, { b: 1n }, [() => 1]]) expect(() => plainCopy(bad)).toThrow(CapabilityRegistryError);
      let deep: unknown = 1;
      for (let i = 0; i < 70; i += 1) deep = [deep];
      expect(() => plainCopy(deep)).toThrow(/too_deep/);
      expect(plainCopy("s")).toBe("s");
      expect(plainCopy(undefined)).toBeUndefined();
      expect(plainCopy(null)).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------------------------------- B-M2: seeding tar kun den injiserte katalogen

describe("B-M2: seeding tar katalogen KUN fra den konstruktør-injiserte porten", () => {
  it.each([
    ["catalog", { catalog: [{ tool_id: "evil", action: "x", risk: "A", effect: "read", network: "none", sensitivity: "public", step_up_required: false, source: "tool_manifest" }] }],
    ["entries", { entries: [] }],
    ["allowE3", { allowE3: true }],
    ["catalog_port", { catalog_port: {} }]
  ])("et ekstra `%s`-felt i inndataene avvises (strengt skjema), og ingenting seedes", async (_name, extra) => {
    const before = await countRows(ctx.db.adminPool, "capability_registry_skills", T_SEED2);
    await expectReason(ctx.service.seedBaseline({ tenant_id: T_SEED2, source: "ev.seed", ...extra } as never), "spec_invalid");
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", T_SEED2)).toBe(before);
  });

  it("E3 (owner_controls) blir aldri ACTIVE, verken i første seeding eller senere: rapportert som e3_rejected, aldri lagret", async () => {
    const report = await ctx.service.seedBaseline({ tenant_id: T_SEED2, source: "ev.seed" });
    expect(report.rejected).toEqual([{ slug: "owner_controls.kill_switch", reason: "e3_rejected" }]);
    const again = await ctx.service.seedBaseline({ tenant_id: T_SEED2, source: "ev.seed" });
    expect(again.rejected).toEqual([{ slug: "owner_controls.kill_switch", reason: "e3_rejected" }]);
    expect(again.seeded_active).toBe(0);
    const stored = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_skills WHERE tenant_id = $1 AND slug LIKE 'owner_controls.%'", [T_SEED2]);
    expect((stored.rows[0] as { n: number }).n).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------- S20: kjedens ok

describe("S20: kjedens `ok` krever at BÅDE databasens og TypeScript-verifiseringen og spesifikasjonskontrollen er rene", () => {
  const cases: Array<[string | null, string | null, string[]]> = [
    [null, null, []],
    ["3", null, []],
    [null, "3", []],
    [null, null, ["cap_x@1.0.0"]],
    ["3", "3", []],
    ["3", null, ["cap_x@1.0.0"]],
    [null, "3", ["cap_x@1.0.0"]],
    ["3", "3", ["cap_x@1.0.0"]]
  ];

  it.each(cases)("db=%s ts=%s problemer=%j", (db, ts, problems) => {
    expect(chainIsIntact({ db_broken_seq: db, ts_broken_seq: ts, spec_problems: problems })).toBe(db === null && ts === null && problems.length === 0);
  });

  it("en kjede der en versjonsrad er slettet er ikke ok, og SQL og TypeScript peker nå på SAMME seq (venstrejoin i eksporten)", async () => {
    const r = await register(ctx, T_JSON);
    expect((await ctx.service.verifyChain(T_JSON)).ok).toBe(true);
    const admin = await ctx.db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("DELETE FROM capability_registry_versions WHERE tenant_id = $1 AND ev_capability_id = $2", [T_JSON, r.id]);
      await admin.query("COMMIT");
    } finally {
      await admin.end();
    }
    const report = await ctx.service.verifyChain(T_JSON);
    expect(report.ok).toBe(false);
    expect(report.db_broken_seq).not.toBeNull();
    expect(report.ts_broken_seq).toBe(report.db_broken_seq);
  });
});

// ---------------------------------------------------------------------------------------------------- hjelpere som kontraktene ikke eksponerer

describe("verifikasjon av at tabelltestene bruker ekte tenant-isolasjon", () => {
  it("versjonsvisningen fra en annen tenant er null (ingen lekkasje via de nye kolonnene)", async () => {
    const r = await register(ctx, T_REV);
    expect(await ctx.reader.get(T_AUD, r.id)).toBeNull();
    await expect(versionView(ctx, T_AUD, r.id, r.version)).rejects.toThrow();
    expect((await ctx.reader.transitionsSince(T_AUD, "0", 500)).entries.every((e) => e.bound.slug !== "")).toBe(true);
  });
});
