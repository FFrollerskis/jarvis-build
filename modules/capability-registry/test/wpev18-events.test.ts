import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CAPABILITY_EVENT_VERSION_FORMAT, CAPABILITY_POLICY_REF_FORMAT, CAPABILITY_STATES, CAPABILITY_STATE_CHANGED_EVENT, CAPABILITY_STATE_CHANGED_SCHEMA_VERSION, CAPABILITY_VERSION_FORMAT, CI_EVENT_CATALOG,
  CapabilityStateChangedPayloadSchema, EVENT_TYPE_REGISTRY, capabilityEventVersion, capabilityTraceRefProblem, capabilityVersionFromEvent, parseCiEventFromEnvelope, refProblem
} from "@jarvis/contracts";
import { appendEventV2, consumeEvents, type DeliveredEvent } from "@jarvis/core";
import { CapabilityRegistryError } from "../src/errors.ts";
import type { CapabilityEventDraft, CapabilityEventPublisher } from "../src/ports.ts";
import { CapabilityLifecycleService, EventWriterPublisher } from "../src/writer.ts";
import { FakeCatalog, SequentialIds, standardCatalogEntries } from "./support/fakes.ts";
import { seedTenants, startRegistryDb } from "./support/db.ts";
import { OWNER, register, step, walkTo, makeCtx, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 K7 (fiks-runde 1, B-M1/B-L9/Q-A): hendelsen `CapabilityStateChanged` (HF6 App B) og en ÆRLIG konformitetstest mot det HF6-konsumenten faktisk leser. Kjeden er den ekte: tjenesten -> `EventWriterPublisher` (DX1 `appendEventV2`, en
 * EventEnvelope v2) -> `events`-tabellen -> DX1-utboksens levering (`consumeEvents`) -> CI0s `parseCiEventFromEnvelope` mot den ekte `CI_EVENT_CATALOG`. Ingen lokal kopi av CI0 står igjen; CI0 er ikke rørt. (1) Typen er registrert med riktig eier og
 * versjon; (2) den ekte skriveren er idempotent (nøkkel = entry_hash) og en gjentakelse av en overgang sender hendelsen på nytt uten en ny rad; (3) ALLE fem bevistyper (sandkasse, eval, godkjenning, canary, avvikling) og eierens ACTIVE består CI0s minimum;
 * (4) en egenskapstest over genererte semver-verdier viser at ALLE lovlige registerversjoner er lovlige hos CI0 (`v`-prefikset, Q-A), og at `task_id`/`session_id`-reglene er i paritet med CI0s `refProblem`.
 */
const TENANT = "events-tenant";
const CONSUMER = "ev18-conformance";
let ctx: Ctx;
let realCtx: Ctx;
let realService: CapabilityLifecycleService;
/** Én id-kilde for alle tjenestene i denne filen (ellers ville to tjenester hver begynne på `cap_...01` i samme tenant). */
const sharedIds = new SequentialIds();

beforeAll(async () => {
  const db = await startRegistryDb("ev18-events");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: "owner-1" }]);
  ctx = makeCtx(db);
  realService = new CapabilityLifecycleService({ pool: db.appPool, clock: ctx.clock, authority: ctx.authority, catalog: new FakeCatalog(standardCatalogEntries()), ids: sharedIds, events: new EventWriterPublisher(db.appPool) });
  realCtx = { ...ctx, service: realService };
}, 120_000);
afterAll(async () => {
  await ctx.db.stop();
});

/** Leverer alle hendelser konsumenten ikke har sett (DX1-utboksen: i (tx_id, seq)-rekkefølge, hver levering sin transaksjon). */
async function drain(): Promise<DeliveredEvent[]> {
  const delivered: DeliveredEvent[] = [];
  const result = await consumeEvents(ctx.db.appPool, TENANT, CONSUMER, (event) => {
    delivered.push(event);
  });
  expect(result.outcome).toBe("drained");
  return delivered;
}

describe("hendelsestypen er registrert", () => {
  it("eier, versjon, art og retensjon", () => {
    const def = EVENT_TYPE_REGISTRY.get(CAPABILITY_STATE_CHANGED_EVENT);
    expect(def).toMatchObject({ type: "CapabilityStateChanged", owner: "ev.capability-registry", payload_schema_version: "1.0.0", kind: "external", retention_class: "full_evidence", legacy_source: null });
    expect(CAPABILITY_STATE_CHANGED_SCHEMA_VERSION).toBe(def?.payload_schema_version);
  });

  it("registeret validerer en ekte payload og avviser feil versjon", () => {
    const payload = { ev_capability_id: "cap_" + "a".repeat(24), prior_state: "SANDBOX", new_state: "VERIFIED", capability_version: "v1.0.0", policy_refs: ["eval:golden-suite"] };
    expect(EVENT_TYPE_REGISTRY.validatePayload("CapabilityStateChanged", "1.0.0", payload)).toEqual({ ok: true, payload });
    expect(EVENT_TYPE_REGISTRY.validatePayload("CapabilityStateChanged", "2.0.0", payload)).toEqual({ ok: false, code: "payload_schema_version_mismatch" });
  });
});

describe("payload-skjemaet (strengt: kun refs, enum og `v`-versjon)", () => {
  const base = { ev_capability_id: "cap_" + "b".repeat(24), prior_state: "DISCOVERED", new_state: "SANDBOX", capability_version: "v1.2.3", policy_refs: [] as string[] };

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
    expect(bad({ prior_state: "RUNNING" })).toBe(false);
    expect(bad({ policy_refs: ["has space"] })).toBe(false);
    expect(bad({ policy_refs: ["noprefix"] })).toBe(false);
    expect(bad({ policy_refs: Array.from({ length: 10 }, (_, i) => `approval:a${i}`) })).toBe(true);
    expect(bad({ policy_refs: Array.from({ length: 11 }, (_, i) => `approval:a${i}`) })).toBe(false);
    expect(bad({ policy_refs: [`approval:${"x".repeat(100)}`] })).toBe(true);
    expect(bad({ policy_refs: [`approval:${"x".repeat(101)}`] })).toBe(false);
  });

  it("versjonen i hendelsen er `v` + semver: den bare semver-versjonen, store V, ledende null og manglende ledd avvises", () => {
    const ok = (v: string): boolean => CapabilityStateChangedPayloadSchema.safeParse({ ...base, capability_version: v }).success;
    expect(ok("v1.2.3")).toBe(true);
    expect(ok("v0.0.0")).toBe(true);
    expect(ok("v999999.999999.999999")).toBe(true);
    for (const v of ["1.2.3", "V1.2.3", "v1", "v1.2", "v01.2.3", "v1.2.3-rc1", "v1.2.1000000", " v1.2.3"]) expect(ok(v), v).toBe(false);
  });

  it("capabilityEventVersion og capabilityVersionFromEvent er hverandres omvendte (og avviser det som ikke er en hendelsesversjon)", () => {
    for (const v of ["0.0.0", "1.0.0", "12.34.567", "999999.0.1"]) {
      expect(capabilityEventVersion(v)).toBe(`v${v}`);
      expect(capabilityVersionFromEvent(capabilityEventVersion(v))).toBe(v);
    }
    for (const bad of ["1.0.0", "v1", "vv1.0.0", "v1.0.0 "]) expect(capabilityVersionFromEvent(bad)).toBeNull();
  });
});

describe("den ekte skriveren (appendEventV2 etter commit, idempotent på entry_hash)", () => {
  it("skriver én v2-rad per tilstandsendring med nøkkel = entry_hash, og samme hendelse to ganger gir fortsatt én rad (duplicate)", async () => {
    const r = await register(realCtx, TENANT);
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
    expect(row["envelope_version"]).toBe(2);
    expect(row["component_id"]).toBe("ev.capability-registry");
    expect(row["source"]).toBe("ev.capability-registry");
    expect(row["trust_level"]).toBe("internal");
    expect(row["actor_ref"]).toBe("service:radar-1");
    expect(row["task_id"]).toBe("task.evt-1");
    expect(row["session_id"]).toBe("session.evt-1");
    expect(String(row["trace_id"])).toMatch(/^[0-9a-f]{32}$/);
    expect(CapabilityStateChangedPayloadSchema.parse(row["payload"])).toEqual({ ev_capability_id: r.id, prior_state: "DISCOVERED", new_state: "SANDBOX", capability_version: "v1.0.0", policy_refs: ["sandbox:run.evt-1"] });

    // den samme hendelsen en gang til (retry/failover): ingen ny rad, og skriveren melder `duplicate`
    const draft: CapabilityEventDraft = {
      event_id: "22222222-2222-4222-8222-222222222222", event_type: "CapabilityStateChanged", payload_schema_version: "1.0.0", trace_id: "a".repeat(32), span_id: "b".repeat(16), tenant_id: TENANT, actor_ref: "service:radar-1",
      source_system: "ev.capability-registry", task_id: "task.evt-1", session_id: "session.evt-1", occurred_at: out.entry.at, payload: row["payload"] as CapabilityEventDraft["payload"], dedupe_key: out.entry.entry_hash, trust_level: "internal"
    };
    expect((await appendEventV2(ctx.db.appPool, draft)).status).toBe("duplicate");
    await new EventWriterPublisher(ctx.db.appPool).publish(draft);
    const again = await ctx.db.adminPool.query("SELECT 1 FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, out.entry.entry_hash]);
    expect(again.rowCount).toBe(1);
    // samme nøkkel med ANNET innhold er en konflikt (skal aldri skje): publisereren feiler i stedet for å late som om den er levert
    await expect(new EventWriterPublisher(ctx.db.appPool).publish({ ...draft, task_id: "task.other" })).rejects.toBeInstanceOf(CapabilityRegistryError);
  });

  it("en full livssyklus gir nøyaktig én hendelse per tilstandsendring (ingen for opprettelsen)", async () => {
    const r = await register(realCtx, TENANT);
    const before = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND type = 'CapabilityStateChanged'", [TENANT])).rows[0]?.n);
    await walkTo(realCtx, TENANT, r.id, r.version, "ACTIVE");
    const after = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND type = 'CapabilityStateChanged'", [TENANT])).rows[0]?.n);
    expect(after - before).toBe(4);
  });

  it("B-L8 ende til ende: en utboks som feilet første gang repareres av en gjentakelse med samme nøkkel (én rad, ingen dobbel sending)", async () => {
    let fail = true;
    const flaky: CapabilityEventPublisher = {
      async publish(draft) {
        if (fail) throw new TypeError("utboks nede");
        await new EventWriterPublisher(ctx.db.appPool).publish(draft);
      }
    };
    const svc = new CapabilityLifecycleService({ pool: ctx.db.appPool, clock: ctx.clock, authority: ctx.authority, catalog: new FakeCatalog(standardCatalogEntries()), ids: sharedIds, events: flaky });
    const r = await register({ ...ctx, service: svc }, TENANT);
    const view = (await ctx.reader.get(TENANT, r.id))!.versions[0]!;
    const input = {
      tenant_id: TENANT, actor: { kind: "discovery" as const, ref: "service:radar-1" }, source: "ev.test", idempotency_key: "evt.repair", ev_capability_id: r.id, version: r.version, to_state: "SANDBOX" as const, expected_prev_hash: view.head_hash,
      evidence: { kind: "sandbox_run", run_ref: "run.repair", credential_scope: "none" }
    };
    const first = await svc.transition(input);
    expect(first.events).toEqual([{ entry_hash: first.entry.entry_hash, published: false, error: "TypeError" }]);
    expect((await ctx.db.adminPool.query("SELECT 1 FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, first.entry.entry_hash])).rowCount).toBe(0);
    fail = false;
    const second = await svc.transition(input);
    expect(second.replayed).toBe(true);
    expect(second.events).toEqual([{ entry_hash: first.entry.entry_hash, published: true, error: null }]);
    const third = await svc.transition(input);
    expect(third.events).toEqual([{ entry_hash: first.entry.entry_hash, published: true, error: null }]);
    expect((await ctx.db.adminPool.query("SELECT 1 FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, first.entry.entry_hash])).rowCount).toBe(1);
  });
});

describe("konformitet mot HF6-konsumenten (CI0): den ekte katalogen og den ekte envelope-parseren", () => {
  it("katalogen eier typen: eier ev.capability-registry, konsument ci.skill-learning, mottatt (HF6 leser, aldri produserer)", () => {
    const entry = CI_EVENT_CATALOG.find((e) => e.type === "CapabilityStateChanged");
    expect(entry).toBeDefined();
    expect(entry?.owner_component).toBe("ev.capability-registry");
    expect([...(entry?.consumers ?? [])]).toEqual(["ci.skill-learning"]);
    expect(entry?.role).toBe("consumed");
  });

  it("ALLE fem bevistyper (sandkasse, eval, godkjenning, canary, avvikling) og eierens ACTIVE: hendelsen leveres av DX1-utboksen og består CI0s `parseCiEventFromEnvelope`", async () => {
    await drain();
    // E1: sandbox_run, eval_result, owner_approval (APPROVED), canary (ACTIVE), deprecation
    const e1 = await register(realCtx, TENANT);
    await walkTo(realCtx, TENANT, e1.id, e1.version, "ACTIVE");
    await step(realCtx, TENANT, e1.id, e1.version, "DEPRECATED", { task_id: "task.conf-1", session_id: "session.conf-1" });
    // E2: eierens ACTIVE (owner_approval) i stedet for canary
    const e2 = await register(realCtx, TENANT, { spec: { tool_refs: [{ tool_id: "notes", action: "write_note" }], eval_suite_ref: { suite_id: "golden-suite", digest: "a".repeat(64) } } });
    await walkTo(realCtx, TENANT, e2.id, e2.version, "ACTIVE");
    const delivered = await drain();
    expect(delivered).toHaveLength(9);
    const kinds = new Set<string>();
    for (const d of delivered) {
      expect(d.stored_envelope_version).toBe(2);
      const parsed = parseCiEventFromEnvelope(d.envelope);
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.type).toBe("CapabilityStateChanged");
      expect(parsed.role).toBe("consumed");
      // ingen ekstra felt: nyttelasten er nøyaktig CI0s minimum
      expect(parsed.extra_keys).toEqual([]);
      const payload = d.envelope.payload as { ev_capability_id: string; prior_state: string; new_state: string; capability_version: string; policy_refs: string[] };
      expect(parsed.view).toMatchObject({ ev_capability_id: payload.ev_capability_id, prior_state: payload.prior_state, new_state: payload.new_state, capability_version: payload.capability_version, policy_refs: payload.policy_refs });
      expect(parsed.view["scope"]).toEqual({ tenant_id: TENANT });
      expect(parsed.view["source_system"]).toBe("ev.capability-registry");
      expect(parsed.view["trust_level"]).toBe("internal");
      expect(parsed.view["dedupe_key"]).toBe(d.envelope.dedupe_key);
      for (const ref of payload.policy_refs) {
        expect(ref).toMatch(CAPABILITY_POLICY_REF_FORMAT);
        kinds.add(ref.split(":")[0]!);
      }
    }
    // alle fem bevistyper er dekket (sandbox:, eval:, approval:, canary:, reason:) og versjonen står som `v1.0.0`
    expect([...kinds].sort()).toEqual(["approval", "canary", "eval", "reason", "sandbox"]);
    expect(new Set(delivered.map((d) => (d.envelope.payload as { capability_version: string }).capability_version))).toEqual(new Set(["v1.0.0"]));
    // sporing fra innkallingen når CI0s visning
    const traced = delivered.filter((d) => d.envelope.task_id === "task.conf-1");
    expect(traced).toHaveLength(1);
    expect(parseCiEventFromEnvelope(traced[0]!.envelope)).toMatchObject({ ok: true, view: { task_id: "task.conf-1", session_id: "session.conf-1" } });
  }, 120_000);

  it("Q-A: CI0 avviser en versjon med sju siffer eller flere uten bokstav (`numeric_only`), så hendelsen bærer `v` + semver, og ALLE lovlige registerversjoner er lovlige refs hos CI0", () => {
    expect(refProblem("12.34.567")).toBe("numeric_only");
    expect(refProblem("100.20.30")).toBe("numeric_only");
    expect(refProblem("v12.34.567")).toBeNull();
    // egenskapstest med FAST frø (mulberry32): genererte semver-verdier, 1-6 siffer per ledd, inkl. grensene
    let t = 20261210;
    const next = (): number => {
      t = (t + 0x6d2b79f5) >>> 0;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
    const part = (): string => {
      const digits = 1 + Math.floor(next() * 6);
      if (digits === 1) return String(Math.floor(next() * 10));
      return String(10 ** (digits - 1) + Math.floor(next() * 9 * 10 ** (digits - 1)));
    };
    const versions = ["0.0.0", "1.0.0", "999999.999999.999999", "100000.100000.100000", "10.10.100", "12.34.567", "123456.0.0"];
    for (let i = 0; i < 600; i += 1) versions.push(`${part()}.${part()}.${part()}`);
    let numericOnly = 0;
    for (const v of versions) {
      expect(v).toMatch(CAPABILITY_VERSION_FORMAT);
      if (refProblem(v) === "numeric_only") numericOnly += 1;
      const payload = CapabilityStateChangedPayloadSchema.parse({ ev_capability_id: "cap_" + "d".repeat(24), prior_state: "SANDBOX", new_state: "VERIFIED", capability_version: capabilityEventVersion(v), policy_refs: ["eval:golden-suite"] });
      expect(payload.capability_version).toMatch(CAPABILITY_EVENT_VERSION_FORMAT);
      const parsed = parseCiEventFromEnvelope({
        event_id: "33333333-3333-4333-8333-333333333333", event_type: "CapabilityStateChanged", payload_schema_version: "1.0.0", tenant_id: TENANT, occurred_at: "2026-12-10T10:00:00.000Z", dedupe_key: "e".repeat(64),
        source_system: "ev.capability-registry", trust_level: "internal", payload
      });
      expect(parsed.ok, `${v}: ${JSON.stringify(parsed)}`).toBe(true);
    }
    // kontrollen er ikke vakuøs: uten prefikset ville mange av de genererte versjonene (og de eksplisitte) feilet hos CI0
    expect(numericOnly).toBeGreaterThan(100);
  });

  it("`task_id`/`session_id` i hendelsen følger CI0s `refProblem` (URL, personlig prefiks og rene tall avvises ved inngangen i stedet for at konsumenten forkaster hendelsen)", () => {
    const corpus = [
      "task.1", "task-1", "t1", "12345678", "1234567", "123456", "https:evil", "http:x", "www.example", "mailto:a", "email:a", "phone:12345678", "name:kari", "id:5", "ssn:1", "card:9", "iban:1", "a:b:c", "x".repeat(100),
      "a1b2c3d4-0000-4000-8000-000000000000", "00000000-0000-4000-8000-000000000000", "task:12345678", "T-0000001", "0000000", "1.2.3.4.5.6.7", "9-9-9-9-9-9-9", "javascript:1", "git:repo", "ftp:x", "tel:1"
    ];
    let rejected = 0;
    for (const value of corpus) {
      // alle verdiene har registerets alfabet og lengde, så CI0 kan kun si `url_scheme`, `personal_prefix`, `numeric_only` eller null: registeret sier det samme
      const theirs = refProblem(value);
      expect(["url_scheme", "personal_prefix", "numeric_only", null], value).toContain(theirs);
      expect(capabilityTraceRefProblem(value), value).toBe(theirs);
      if (theirs !== null) rejected += 1;
    }
    expect(rejected).toBeGreaterThan(10);
  });
});
