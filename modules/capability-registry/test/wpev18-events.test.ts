import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CAPABILITY_POLICY_REF_FORMAT, CAPABILITY_STATES, CAPABILITY_STATE_CHANGED_EVENT, CAPABILITY_STATE_CHANGED_SCHEMA_VERSION, CapabilityStateChangedPayloadSchema, EVENT_TYPE_REGISTRY, EventEnvelopeSchema
} from "@jarvis/contracts";
import { CapabilityLifecycleService, EventWriterPublisher } from "../src/writer.ts";
import { FakeCatalog, SequentialIds, standardCatalogEntries } from "./support/fakes.ts";
import { seedTenants, startRegistryDb } from "./support/db.ts";
import { register, step, walkTo, makeCtx, type Ctx } from "./support/harness.ts";
import { ROOT } from "./support/ast.ts";

/**
 * WP-EV18 K7: hendelsen `CapabilityStateChanged` (HF6 App B). (1) Typen er registrert i `EVENT_TYPE_REGISTRY` med riktig eier og versjon; (2) den ekte `EventWriter` skriver den idempotent (nøkkel = entry_hash) etter commit; (3) payloaden
 * består HF6-konsumentens MINIMUMSSKJEMA (CI0, `CapabilityStateChangedMinimumSchema`): en lokal kopi av skjemaet er pinnet her, og når CI0 er flettet (`packages/contracts/src/learning-events.ts`) kjøres den ekte `CI_EVENT_CATALOG`.
 * CI0 er IKKE flettet i denne grenen: konformitet mot den ekte katalogen er DEFERRED (se siste describe), og den lokale kopien er det som kjører.
 */
const TENANT = "events-tenant";
let ctx: Ctx;
let realService: CapabilityLifecycleService;

beforeAll(async () => {
  const db = await startRegistryDb("ev18-events");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: "owner-1" }]);
  ctx = makeCtx(db);
  realService = new CapabilityLifecycleService({ pool: db.appPool, clock: ctx.clock, authority: ctx.authority, catalog: new FakeCatalog(standardCatalogEntries()), ids: new SequentialIds(), events: new EventWriterPublisher(db.appPool) });
}, 120_000);
afterAll(async () => {
  await ctx.db.stop();
});

describe("hendelsestypen er registrert", () => {
  it("eier, versjon, art og retensjon", () => {
    const def = EVENT_TYPE_REGISTRY.get(CAPABILITY_STATE_CHANGED_EVENT);
    expect(def).toMatchObject({ type: "CapabilityStateChanged", owner: "ev.capability-registry", payload_schema_version: "1.0.0", kind: "external", retention_class: "full_evidence", legacy_source: null });
    expect(CAPABILITY_STATE_CHANGED_SCHEMA_VERSION).toBe(def?.payload_schema_version);
  });

  it("registeret validerer en ekte payload og avviser feil versjon", () => {
    const payload = { ev_capability_id: "cap_" + "a".repeat(24), prior_state: "SANDBOX", new_state: "VERIFIED", capability_version: "1.0.0", policy_refs: ["eval:golden-suite"] };
    expect(EVENT_TYPE_REGISTRY.validatePayload("CapabilityStateChanged", "1.0.0", payload)).toEqual({ ok: true, payload });
    expect(EVENT_TYPE_REGISTRY.validatePayload("CapabilityStateChanged", "2.0.0", payload)).toEqual({ ok: false, code: "payload_schema_version_mismatch" });
  });
});

describe("payload-skjemaet (strengt: kun refs, enum og versjon)", () => {
  const base = { ev_capability_id: "cap_" + "b".repeat(24), prior_state: "DISCOVERED", new_state: "SANDBOX", capability_version: "1.2.3", policy_refs: [] as string[] };

  it("godtar hver tilstandsendring (prior != new) og avviser en uendret tilstand", () => {
    for (const prior of CAPABILITY_STATES) {
      for (const next of CAPABILITY_STATES) {
        const ok = CapabilityStateChangedPayloadSchema.safeParse({ ...base, prior_state: prior, new_state: next }).success;
        expect(ok, `${prior}->${next}`).toBe(prior !== next);
      }
    }
  });

  it("avviser ukjente felt (fritekst), feil formater og for mange policy-refs", () => {
    const bad = (over: Record<string, unknown>): boolean => CapabilityStateChangedPayloadSchema.safeParse({ ...base, ...over }).success;
    expect(bad({})).toBe(true);
    expect(bad({ reason: "free text" })).toBe(false);
    expect(bad({ ev_capability_id: "skill-1" })).toBe(false);
    expect(bad({ capability_version: "v1" })).toBe(false);
    expect(bad({ prior_state: "RUNNING" })).toBe(false);
    expect(bad({ policy_refs: ["has space"] })).toBe(false);
    expect(bad({ policy_refs: ["noprefix"] })).toBe(false);
    expect(bad({ policy_refs: Array.from({ length: 10 }, (_, i) => `approval:a${i}`) })).toBe(true);
    expect(bad({ policy_refs: Array.from({ length: 11 }, (_, i) => `approval:a${i}`) })).toBe(false);
    expect(bad({ policy_refs: [`approval:${"x".repeat(100)}`] })).toBe(true);
    expect(bad({ policy_refs: [`approval:${"x".repeat(101)}`] })).toBe(false);
  });
});

describe("den ekte EventWriter (etter commit, idempotent på entry_hash)", () => {
  it("skriver én rad per tilstandsendring med nøkkel = entry_hash, og samme hendelse to ganger gir fortsatt én rad", async () => {
    const r = await register(ctx, TENANT);
    const view = (await ctx.reader.get(TENANT, r.id))!.versions[0]!;
    const out = await realService.transition({
      tenant_id: TENANT, actor: { kind: "discovery", ref: "service:radar-1" }, source: "ev.test", idempotency_key: "evt.1", ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: view.head_hash,
      evidence: { kind: "sandbox_run", run_ref: "run.evt-1", credential_scope: "none" }, task_id: "task.evt-1", session_id: "session.evt-1"
    });
    expect(out.events).toEqual([{ entry_hash: out.entry.entry_hash, published: true, error: null }]);
    const rows = await ctx.db.adminPool.query("SELECT * FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, out.entry.entry_hash]);
    expect(rows.rowCount).toBe(1);
    const row = rows.rows[0]!;
    expect(row["type"]).toBe("CapabilityStateChanged");
    expect(row["source"]).toBe("ev.capability-registry");
    expect(row["trust_level"]).toBe("internal");
    expect(row["task_id"]).toBe("task.evt-1");
    expect(row["session_id"]).toBe("session.evt-1");
    expect(CapabilityStateChangedPayloadSchema.parse(row["payload"])).toEqual({ ev_capability_id: r.id, prior_state: "DISCOVERED", new_state: "SANDBOX", capability_version: "1.0.0", policy_refs: ["sandbox:run.evt-1"] });

    // den samme hendelsen en gang til (retry/failover): ingen ny rad, og et duplikat-revisjonsspor
    const publisher = new EventWriterPublisher(ctx.db.appPool);
    const envelope = EventEnvelopeSchema.parse({
      event_id: "22222222-2222-4222-8222-222222222222", idempotency_key: out.entry.entry_hash, occurred_at: out.entry.at, source: "ev.capability-registry", type: "CapabilityStateChanged", tenant_id: TENANT, trust_level: "internal",
      payload: row["payload"]
    });
    await publisher.publish(envelope);
    const again = await ctx.db.adminPool.query("SELECT 1 FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, out.entry.entry_hash]);
    expect(again.rowCount).toBe(1);
    const dup = await ctx.db.adminPool.query("SELECT 1 FROM audit_events WHERE tenant_id = $1 AND type = 'event.duplicate_ignored' AND payload ->> 'idempotency_key' = $2", [TENANT, out.entry.entry_hash]);
    expect(dup.rowCount).toBe(1);
  });

  it("en full livssyklus gir nøyaktig én hendelse per tilstandsendring (ingen for opprettelsen)", async () => {
    const r = await register(ctx, TENANT);
    const before = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND type = 'CapabilityStateChanged'", [TENANT])).rows[0]?.n);
    const v = (await ctx.reader.get(TENANT, r.id))!.versions[0]!;
    expect(v.state).toBe("DISCOVERED");
    // fire overganger fra registreringen (SANDBOX, VERIFIED, APPROVED, ACTIVE) = fire hendelser via den ekte writeren
    const svc = realService;
    let hash = v.head_hash;
    const evidence = { sandbox: { kind: "sandbox_run", run_ref: "run.life", credential_scope: "none" }, verified: { kind: "eval_result", run_ref: "evalrun.life", suite_id: "golden-suite", suite_digest: "a".repeat(64), result: "pass" }, canary: { kind: "canary", canary_ref: "canary.life", result: "pass" } };
    const a = await svc.transition({ tenant_id: TENANT, actor: { kind: "discovery", ref: "service:radar-1" }, source: "ev.test", idempotency_key: "life.1", ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: hash, evidence: evidence.sandbox });
    hash = a.entry.entry_hash;
    const b = await svc.transition({ tenant_id: TENANT, actor: { kind: "release_pipeline", ref: "service:release-1" }, source: "ev.test", idempotency_key: "life.2", ev_capability_id: r.id, version: r.version, to_state: "VERIFIED", expected_prev_hash: hash, evidence: evidence.verified });
    hash = b.entry.entry_hash;
    ctx.authority.grant("appr.life", { tenant_id: TENANT, ev_capability_id: r.id, version: r.version, spec_hash: v.spec_hash, target_state: "APPROVED" }, ctx.clock.now());
    const c = await svc.transition({ tenant_id: TENANT, actor: { kind: "owner", ref: "user:owner-1" }, source: "ev.test", idempotency_key: "life.3", ev_capability_id: r.id, version: r.version, to_state: "APPROVED", expected_prev_hash: hash, approval_ref: "appr.life" });
    hash = c.entry.entry_hash;
    const d = await svc.transition({ tenant_id: TENANT, actor: { kind: "release_pipeline", ref: "service:release-1" }, source: "ev.test", idempotency_key: "life.4", ev_capability_id: r.id, version: r.version, to_state: "ACTIVE", expected_prev_hash: hash, evidence: evidence.canary });
    expect(d.entry.to_state).toBe("ACTIVE");
    const after = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND type = 'CapabilityStateChanged'", [TENANT])).rows[0]?.n);
    expect(after - before).toBe(4);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// HF6-konsumentens minimum (CI0). Lokal kopi, pinnet; erstattes av den ekte katalogen når CI0 er flettet.
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const CI_REF_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const URL_SCHEME_PREFIX = /^(?:https?|ftps?|sftp|ssh|file|mailto|tel|sms|data|javascript|wss?|git)(?::)|^www\./i;
const PERSONAL_KIND_PREFIX = /^(?:id|card|ssn|nin|fnr|pnr|iban|passport|phone|mobile|email|mail|name):/i;
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** CI0 `refProblem` (kopi): null = gyldig ref. */
function ciRefProblem(value: unknown): string | null {
  if (typeof value !== "string") return "not_a_string";
  if (value.length === 0 || value.length > 120) return "length";
  if (!CI_REF_FORMAT.test(value)) return "alphabet";
  if (URL_SCHEME_PREFIX.test(value)) return "url_scheme";
  if (PERSONAL_KIND_PREFIX.test(value)) return "personal_prefix";
  if (!/[A-Za-z]/.test(value) && (value.match(/[0-9]/g)?.length ?? 0) >= 7 && !UUID_FORMAT.test(value)) return "numeric_only";
  return null;
}

/** CI0 `CapabilityStateChangedMinimumSchema` (kopi, uten konvolutt-feltene): payloadens egne felt. */
function ciAccepts(payload: Record<string, unknown>): boolean {
  const states: readonly string[] = CAPABILITY_STATES;
  return (
    ciRefProblem(payload["ev_capability_id"]) === null &&
    typeof payload["prior_state"] === "string" && states.includes(payload["prior_state"]) &&
    typeof payload["new_state"] === "string" && states.includes(payload["new_state"]) &&
    ciRefProblem(payload["capability_version"]) === null &&
    Array.isArray(payload["policy_refs"]) && payload["policy_refs"].length <= 10 && payload["policy_refs"].every((r) => ciRefProblem(r) === null)
  );
}

describe("konformitet mot HF6-konsumentens minimum (CI0)", () => {
  it("hver hendelse registeret faktisk sender består konsumentens minimum (id, tilstander, versjon, policy-refs)", async () => {
    ctx.publisher.events.length = 0;
    for (let i = 0; i < 3; i += 1) {
      const r = await register(ctx, TENANT);
      await walkTo(ctx, TENANT, r.id, r.version, "ACTIVE");
      await step(ctx, TENANT, r.id, r.version, "DEPRECATED");
    }
    const seen = ctx.publisher.events.map((e) => e.payload as Record<string, unknown>);
    expect(seen.length).toBe(15);
    for (const p of seen) {
      CapabilityStateChangedPayloadSchema.parse(p);
      expect(ciAccepts(p), JSON.stringify(p)).toBe(true);
      for (const ref of p["policy_refs"] as string[]) expect(ref).toMatch(CAPABILITY_POLICY_REF_FORMAT);
    }
  });

  it("alle policy-ref-kategoriene registeret bruker passerer CI0s ref-regler (ingen URL-skjema, ingen personlig prefiks)", () => {
    for (const category of ["approval", "sandbox", "eval", "canary", "reason", "baseline", "source"]) expect(ciRefProblem(`${category}:abc.123`), category).toBeNull();
  });

  it("KJENT GRENSE (meldes til lead): CI0 avviser en versjon med sju siffer eller flere uten bokstav (`numeric_only`), selv om registerets semver tillater den", () => {
    expect(ciRefProblem("1.12.30")).toBeNull();
    expect(ciRefProblem("12.34.567")).toBe("numeric_only");
    expect(CapabilityStateChangedPayloadSchema.safeParse({ ev_capability_id: "cap_" + "c".repeat(24), prior_state: "SANDBOX", new_state: "VERIFIED", capability_version: "12.34.567", policy_refs: [] }).success).toBe(true);
  });

  it("DEFERRED: konformitet mot den ekte `CI_EVENT_CATALOG` kjører når `learning-events.ts` er flettet (CI0); til da er filen fraværende", async () => {
    const file = join(ROOT, "packages", "contracts", "src", "learning-events.ts");
    if (!existsSync(file)) {
      expect(existsSync(file)).toBe(false);
      return;
    }
    const mod = (await import(file)) as { CI_EVENT_CATALOG: ReadonlyArray<{ type: string; owner_component: string; consumers: readonly string[] }>; parseCiEvent: (type: unknown, input: unknown) => { ok: boolean } };
    const entry = mod.CI_EVENT_CATALOG.find((e) => e.type === "CapabilityStateChanged");
    expect(entry?.owner_component).toBe("ev.capability-registry");
    expect(entry?.consumers).toEqual(["ci.skill-learning"]);
    for (const e of ctx.publisher.events) {
      const p = e.payload as Record<string, unknown>;
      const input = { event_type: "CapabilityStateChanged", schema_version: "1.0.0", scope: `tenant:${e.tenant_id}`, payload_ref: `event:${e.event_id}`, occurred_at: e.occurred_at, dedupe_key: e.idempotency_key, ...p };
      expect(mod.parseCiEvent("CapabilityStateChanged", input).ok).toBe(true);
    }
  });
});
