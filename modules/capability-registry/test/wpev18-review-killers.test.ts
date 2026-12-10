import { randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalStringify, type JsonValue } from "@jarvis/contracts";
import { CapabilityRegistryError } from "../src/errors.ts";
import { reviewRequestsForDrift, type DriftReport } from "../src/drift.ts";
import { isE3ToolNamespace, resolveRegistrationClasses, type ToolFacts } from "../src/risk.ts";
import { parseSkillSpec } from "../src/skill.ts";
import { standardCatalogEntries } from "./support/fakes.ts";
import { inTenantTx, tryQuery } from "./support/db.ts";
import { evidenceOf, insertSkillRaw, insertTransitionRaw, insertVersionRaw, specOf } from "./support/raw.ts";
import { DISCOVERY, key, nextSlug, OWNER, RELEASE, register, specInput, startCtx, step, TENANT_A, TENANT_B, versionView, walkTo, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 fiks-runde 1 (A-M2, B-L10): REVIEWERNES KILLER-TESTER, overtatt som ekte repo-tester. Hver test hører til en mutant som overlevde byggerens egne tester (reviewer A: T09, T11, T18, T23, T27, S01-S05, S08, S11, S37, S47,
 * S52, S53, S54; reviewer B: R15, K07, F04, F05, S06, S07, S20, T05); id-ene står i testnavnene. T18 (godkjenning som utløper under låsen) og S20 (kjedens `ok`) ligger i `wpev18-fix1-authority.test.ts` og `wpev18-fix1-hygiene.test.ts`.
 * Alle binder produksjonskoden (ingen kopi av logikken).
 */
let ctx: Ctx;
const T_TOK = "kl-tok";
const T_SEED = "kl-seed";
const T_TAMP = "kl-tamper";
const T_RAW = "kl-raw";
const T_LOCK_A = "kl-la";
const T_LOCK_B = "kl-lb";
const T_B = ["kl-b1", "kl-b2", "kl-b3"] as const;

beforeAll(async () => {
  ctx = await startCtx("ev18-review-killers", [TENANT_A, TENANT_B, T_TOK, T_SEED, T_TAMP, T_RAW, T_LOCK_A, T_LOCK_B, ...T_B]);
}, 300_000);
afterAll(async () => {
  await ctx?.db.stop();
}, 120_000);

type TIn = Parameters<Ctx["service"]["transition"]>[0];

const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof CapabilityRegistryError ? `${e.reason}${e.detail === null ? "" : `:${e.detail}`}` : `RAW:${String(e).slice(0, 100)}`;
  }
};

/** Token-formede verdier bygges ved kjøring (aldri som bokstaver i kildekoden). */
const slackLike = (): string => {
  const digits = (n: number): string => Array.from({ length: n }, () => String(randomInt(0, 10))).join("");
  const lower = (n: number): string => Array.from({ length: n }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(0, 36)]).join("");
  return `${["xo", "xb"].join("")}-${digits(12)}-${digits(12)}-${lower(24)}`;
};
const ghLike = (): string => ["gh", "p_"].join("") + randomBytes(27).toString("base64").replace(/[^A-Za-z0-9]/g, "C").slice(0, 36);

// ---------------------------------------------------------------------------------------------------- reviewer A: tjenestelaget

describe("reviewer A: tjenestelaget", () => {
  it("T23: samme nøkkel med samme aktørtype men ANNEN aktør-ref er ikke en replay (idempotency_conflict)", async () => {
    const s = await register(ctx, TENANT_A, { slug: nextSlug("kc23") });
    const k = key("kc23");
    await step(ctx, TENANT_A, s.id, "1.0.0", "SANDBOX", { idempotency_key: k });
    const v = await versionView(ctx, TENANT_A, s.id, "1.0.0");
    const out = await reasonOf(
      ctx.service.transition({
        tenant_id: TENANT_A, actor: { kind: "discovery", ref: "service:radar-2" }, source: "ev.test", idempotency_key: k, ev_capability_id: s.id, version: "1.0.0", to_state: "SANDBOX", expected_prev_hash: v.head_hash,
        evidence: { kind: "sandbox_run", run_ref: "r9", credential_scope: "sandbox" }
      } as unknown as TIn)
    );
    expect(out).toBe("idempotency_conflict");
  });

  it("T27: fire samtidige seedinger i samme tenant lykkes alle (idempotent under tenant-låsen), og baselinen blir nøyaktig det som kan seedes (E3 aldri)", async () => {
    const outs = await Promise.all(
      Array.from({ length: 4 }, () => ctx.service.seedBaseline({ tenant_id: T_SEED, source: "ev.seed" }).then((r) => ({ ok: true as const, seeded: r.seeded_active, present: r.already_present }), (e: unknown) => ({ ok: false as const, e: String(e).slice(0, 80) })))
    );
    expect(outs.filter((o) => !o.ok)).toEqual([]);
    const seedable = standardCatalogEntries().filter((e) => !isE3ToolNamespace(e.tool_id)).length;
    expect(seedable).toBeGreaterThan(0);
    expect(outs.reduce((sum, o) => sum + (o.ok ? o.seeded : 0), 0)).toBe(seedable);
    // de tre øvrige ser alt som «finnes fra før» (ingen dobbelt-seeding, ingen avvist konflikt)
    expect(outs.reduce((sum, o) => sum + (o.ok ? o.present : 0), 0)).toBe(seedable * 3);
    const rows = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_skills WHERE tenant_id = $1", [T_SEED]);
    expect((rows.rows[0] as { n: number }).n).toBe(seedable);
  }, 60_000);

  it("T09: en slug som ligner et token (små bokstaver og sifre) avvises av hemmelighetsvakten og lagres aldri", async () => {
    const before = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_skills WHERE tenant_id = $1", [T_TOK]);
    const out = await reasonOf(ctx.service.registerSkill({ tenant_id: T_TOK, actor: DISCOVERY, source: "ev.test", idempotency_key: key("kc09"), slug: slackLike(), version: "1.0.0", spec: specInput(), source_ref: "radar.x" }));
    expect(out).toMatch(/^spec_invalid(:secret_shaped)?$/);
    expect(out).not.toBe("OK");
    const after = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_skills WHERE tenant_id = $1", [T_TOK]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  }, 60_000);

  it("T05: hemmelighetsvakten dekker også slug (en gh-lignende slug avvises som spec_invalid:secret_shaped og lagres aldri)", async () => {
    const out = await reasonOf(ctx.service.registerSkill({ tenant_id: T_B[2], actor: DISCOVERY, source: "ev.test", idempotency_key: key("sl"), slug: ghLike().toLowerCase(), version: "1.0.0", spec: specInput(), source_ref: "radar.1" }));
    expect(out).toBe("spec_invalid:secret_shaped");
    const n = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_skills WHERE tenant_id = $1", [T_B[2]])).rows[0]?.n);
    expect(n).toBe(0);
  });

  it("T11: token-formet task_id, session_id og idempotensnøkkel på en ellers gyldig overgang avvises FØR lagring", async () => {
    const s = await register(ctx, T_TOK, { slug: nextSlug("kc11") });
    const outs: string[] = [];
    for (const field of ["task_id", "session_id", "idempotency_key"] as const) {
      const v = await versionView(ctx, T_TOK, s.id, "1.0.0");
      const input: Record<string, unknown> = {
        tenant_id: T_TOK, actor: DISCOVERY, source: "ev.test", idempotency_key: key("kc11"), ev_capability_id: s.id, version: "1.0.0", to_state: "SANDBOX", expected_prev_hash: v.head_hash,
        evidence: { kind: "sandbox_run", run_ref: "r1", credential_scope: "none" }
      };
      input[field] = ghLike();
      outs.push(await reasonOf(ctx.service.transition(input as never)));
    }
    expect(outs).toEqual(["evidence_invalid:secret_shaped", "evidence_invalid:secret_shaped", "evidence_invalid:secret_shaped"]);
    const stored = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_transitions WHERE tenant_id = $1 AND to_state = 'SANDBOX'", [T_TOK]);
    expect((stored.rows[0] as { n: number }).n).toBe(0);
  }, 60_000);

  it("S52: tidsstempelet `at` i overgangsvisningen har nøyaktig seks desimaler (mikrosekunder)", async () => {
    const s = await register(ctx, TENANT_B);
    await walkTo(ctx, TENANT_B, s.id, s.version, "VERIFIED");
    const page = await ctx.reader.transitionsSince(TENANT_B, "0", 500);
    expect(page.entries.length).toBeGreaterThanOrEqual(3);
    for (const e of page.entries) {
      expect(e.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      expect(e.bound.skill_created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      expect(e.bound.version_created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------- reviewer A: databasen

describe("reviewer A: databasens CHECK-grenser", () => {
  async function withTx(fn: (c: import("pg").Client) => Promise<void>): Promise<void> {
    const c = await ctx.db.connect("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T_RAW]);
      await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      await c.end();
    }
  }

  it("S01 id for kort, S02 slug på 121 tegn, S03 ukjent origin avvises av CHECK (23514)", async () => {
    await withTx(async (c) => {
      expect((await tryQuery(c, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, 'cap_abc', 'short.id', 'manual')", [T_RAW]))?.code).toBe("23514");
      expect((await tryQuery(c, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, $2, $3, 'manual')", [T_RAW, `cap_${"1".repeat(24)}`, "a".repeat(121)]))?.code).toBe("23514");
      expect((await tryQuery(c, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, $2, 'ok.slug', 'system')", [T_RAW, `cap_${"2".repeat(24)}`]))?.code).toBe("23514");
      // kontroll: grensene er ikke strammere enn de skal (120 tegn og en gyldig id passerer)
      expect(await insertSkillRaw(c, T_RAW, `cap_${"6".repeat(24)}`, "a".repeat(120), "manual")).toBeNull();
    });
  }, 60_000);

  it("S04 versjon med sju siffer, S05 spesifikasjon over 32 KiB, S08 eval-id uten digest avvises av CHECK (23514)", async () => {
    await withTx(async (c) => {
      const id = `cap_${"3".repeat(24)}`;
      expect(await insertSkillRaw(c, T_RAW, id, "kc.chk", "manual")).toBeNull();
      expect((await insertVersionRaw(c, T_RAW, id, "1234567.0.0", specOf(), { activation_class: "E1", risk_class: "A" }))?.code).toBe("23514");
      expect(await insertVersionRaw(c, T_RAW, id, "123456.0.0", specOf(), { activation_class: "E1", risk_class: "A" })).toBeNull();
      const big = `{"pad":"${"x".repeat(33000)}"}`;
      expect(
        (await tryQuery(c, "INSERT INTO capability_registry_versions (tenant_id, ev_capability_id, version, spec, spec_hash, activation_class, risk_class) VALUES ($1, $2, '1.0.0', $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'E1', 'A')", [T_RAW, id, big]))?.code
      ).toBe("23514");
      const half = `{"eval_suite_ref":{"suite_id":"s1"}}`;
      expect(
        (await tryQuery(c, "INSERT INTO capability_registry_versions (tenant_id, ev_capability_id, version, spec, spec_hash, activation_class, risk_class, eval_suite_id) VALUES ($1, $2, '1.0.1', $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'E1', 'A', 's1')", [T_RAW, id, half]))?.code
      ).toBe("23514");
    });
  }, 60_000);

  it("S05 (grensen): en spesifikasjon på NØYAKTIG 32768 oktetter godtas av databasen, 32769 avvises (23514)", async () => {
    await withTx(async (c) => {
      const id = `cap_${"7".repeat(24)}`;
      expect(await insertSkillRaw(c, T_RAW, id, "kc.bound", "manual")).toBeNull();
      const textOf = (octets: number): string => `{"pad":"${"x".repeat(octets - 10)}"}`;
      const insert = async (version: string, text: string): Promise<string | undefined> =>
        (await tryQuery(c, "INSERT INTO capability_registry_versions (tenant_id, ev_capability_id, version, spec, spec_hash, activation_class, risk_class) VALUES ($1, $2, $3, $4, encode(sha256(convert_to($4, 'UTF8')), 'hex'), 'E1', 'A')", [T_RAW, id, version, text]))?.code;
      expect(Buffer.byteLength(textOf(32768), "utf8")).toBe(32768);
      expect(await insert("1.0.0", textOf(32768))).toBeUndefined();
      expect(await insert("1.0.1", textOf(32769))).toBe("23514");
      expect(await insert("1.0.2", textOf(32767))).toBeUndefined();
    });
  }, 60_000);

  it("S11 bevis over 4096 tegn og S37 baseline-bevis med ugyldig digest avvises", async () => {
    await withTx(async (c) => {
      const id = `cap_${"4".repeat(24)}`;
      expect(await insertSkillRaw(c, T_RAW, id, "kc.evi", "manual")).toBeNull();
      expect(await insertVersionRaw(c, T_RAW, id, "1.0.0", specOf(), { activation_class: "E1", risk_class: "A" })).toBeNull();
      const long = evidenceOf("registration", { pad: "x".repeat(4100) });
      expect((await insertTransitionRaw(c, T_RAW, { id, version: "1.0.0", from: null, to: "DISCOVERED", actor: "discovery", evidence: long }))?.code).toBe("23514");
      // grensen: kanonisk bevis på NØYAKTIG 4096 tegn godtas, 4097 avvises
      const sized = (chars: number): Record<string, JsonValue> => {
        for (let n = 3900; ; n += 1) {
          const candidate = evidenceOf("registration", { pad: "x".repeat(n) });
          if (canonicalStringify(candidate).length >= chars) return candidate;
        }
      };
      expect(canonicalStringify(sized(4096)).length).toBe(4096);
      expect(canonicalStringify(sized(4097)).length).toBe(4097);
      expect((await insertTransitionRaw(c, T_RAW, { id, version: "1.0.0", from: null, to: "DISCOVERED", actor: "discovery", evidence: sized(4097) }))?.code).toBe("23514");
      expect(await insertTransitionRaw(c, T_RAW, { id, version: "1.0.0", from: null, to: "DISCOVERED", actor: "discovery", evidence: sized(4096) })).toBeNull();
      const gid = `cap_${"5".repeat(24)}`;
      expect(await insertSkillRaw(c, T_RAW, gid, "kc.base", "grandfathered")).toBeNull();
      expect(await insertVersionRaw(c, T_RAW, gid, "1.0.0", specOf(), { activation_class: "E1", risk_class: "A" })).toBeNull();
      const bad = evidenceOf("baseline", { baseline_digest: "zz" });
      expect((await insertTransitionRaw(c, T_RAW, { id: gid, version: "1.0.0", from: null, to: "ACTIVE", actor: "system_seed", evidence: bad }))?.code).toBe("23514");
    });
  }, 60_000);
});

describe("reviewer A: kjeden og låsen", () => {
  it("S47: tenant A sin kjedelås blokkerer IKKE en skriver i tenant B (låsen er per tenant)", async () => {
    const a = `cap_${"a".repeat(24)}`;
    const b = `cap_${"b".repeat(24)}`;
    const setup = await ctx.db.connect("app");
    try {
      for (const [tenant, id, slug] of [[T_LOCK_A, a, "lock.a"], [T_LOCK_B, b, "lock.b"]] as const) {
        await inTenantTx(setup, tenant, async () => {
          await insertSkillRaw(setup, tenant, id, slug, "manual");
          await insertVersionRaw(setup, tenant, id, "1.0.0", specOf(), { activation_class: "E1", risk_class: "A" });
          await insertTransitionRaw(setup, tenant, { id, version: "1.0.0", from: null, to: "DISCOVERED", actor: "discovery", evidence: evidenceOf("registration") });
        });
      }
    } finally {
      await setup.end();
    }
    const c1 = await ctx.db.connect("app");
    const c2 = await ctx.db.connect("app");
    try {
      await c1.query("BEGIN");
      await c1.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T_LOCK_A]);
      expect(await insertTransitionRaw(c1, T_LOCK_A, { id: a, version: "1.0.0", from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run") })).toBeNull();
      await c2.query("BEGIN");
      await c2.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T_LOCK_B]);
      await c2.query("SET LOCAL lock_timeout = '1500ms'");
      expect(await insertTransitionRaw(c2, T_LOCK_B, { id: b, version: "1.0.0", from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run") })).toBeNull();
      await c2.query("COMMIT");
      await c1.query("COMMIT");
    } finally {
      await c1.query("ROLLBACK").catch(() => undefined);
      await c2.query("ROLLBACK").catch(() => undefined);
      await c1.end();
      await c2.end();
    }
  }, 60_000);

  describe("S53/S54: verify oppdager tukling med versjonsradene", () => {
    let x = "";
    beforeAll(async () => {
      const s = await register(ctx, T_TAMP, { slug: nextSlug("kctamper") });
      x = s.id;
      for (const to of ["SANDBOX", "VERIFIED"] as const) await step(ctx, T_TAMP, s.id, "1.0.0", to);
    }, 60_000);

    async function verifyAfter(sql: string): Promise<string | null> {
      const admin = await ctx.db.connect("admin");
      try {
        await admin.query("BEGIN");
        await admin.query("SET LOCAL session_replication_role = replica");
        await admin.query(sql, [T_TAMP, x]);
        const r = await admin.query("SELECT capability_registry_verify($1)::text AS b", [T_TAMP]);
        await admin.query("ROLLBACK");
        return (r.rows[0] as { b: string | null }).b;
      } finally {
        await admin.end();
      }
    }

    it("kontroll: en oppdatering som ikke endrer noe (uten triggere) lar kjeden stå hel, så brudd under skyldes tuklingen", async () => {
      expect(await verifyAfter("UPDATE capability_registry_versions SET version = version WHERE tenant_id = $1 AND ev_capability_id = $2")).toBeNull();
    });

    it("S53: en versjonsrad som er omdøpt (overgangene peker på en versjon som ikke finnes) gir brudd ved første overgang", async () => {
      expect(await verifyAfter("UPDATE capability_registry_versions SET version = '9.9.9' WHERE tenant_id = $1 AND ev_capability_id = $2")).not.toBeNull();
    }, 60_000);

    it("S54: spesifikasjon og spec_hash omskrevet KONSISTENT i versjonsraden (overgangene bærer den gamle hashen) gir brudd", async () => {
      expect(
        await verifyAfter("UPDATE capability_registry_versions SET spec = spec || ' ', spec_hash = encode(sha256(convert_to(spec || ' ', 'UTF8')), 'hex') WHERE tenant_id = $1 AND ev_capability_id = $2")
      ).not.toBeNull();
    }, 60_000);
  });
});

// ---------------------------------------------------------------------------------------------------- reviewer B

const facts = (over: Partial<ToolFacts> = {}): ToolFacts => ({ tool_id: "notes", action: "x", risk: "A", effect: "read", network: "none", sensitivity: "public", step_up_required: false, ...over });

describe("reviewer B: ren logikk", () => {
  it("R15: en risikopåstand LIK utledet er lov og lagres (ikke class_understated)", () => {
    const spec = parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "x" }], claimed: { risk_class: "B" } });
    expect(resolveRegistrationClasses(spec, [facts({ effect: "write" })])).toEqual({ risk_class: "B", activation_class: "E2" });
    const spec2 = parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "x" }], claimed: { risk_class: "A" } });
    expect(resolveRegistrationClasses(spec2, [facts()])).toEqual({ risk_class: "A", activation_class: "E1" });
    // og en LAVERE påstand er fortsatt avvist
    expect(() => resolveRegistrationClasses(spec, [facts({ effect: "send" })])).toThrow(CapabilityRegistryError);
  });

  it("K07: utgående domene er vertsnavn med bokstav-TLD (IP-adresser avvises uansett antall sifre i siste oktett)", () => {
    for (const host of ["10.0.0.10", "192.168.100.100", "8.8.8.88", "1.2.3.4", "10.0.0.1"]) {
      expect(() => parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "x" }], permissions: { outbound_domains: [host] } }), host).toThrow();
    }
    expect(() => parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "x" }], permissions: { outbound_domains: ["api.example.org"] } })).not.toThrow();
  });

  describe("F04/F05: gjennomgangsforespørsler fra drift", () => {
    const report = (kind: "class_lowered" | "class_raised"): DriftReport => ({
      findings: [{ kind, ev_capability_id: "cap_" + "a".repeat(24), slug: "notes.x", version: "1.0.0", state: "ACTIVE", tool_ref: null, stored: { risk_class: "C", activation_class: "E2" }, derived: { risk_class: "A", activation_class: "E1" } }],
      checked_skills: 1, checked_versions: 1, catalog_entries: 1
    });
    const requester = { kind: "discovery" as const, ref: "service:drift-1" };

    it("F04: class_lowered og class_raised gir begge reason_code class_changed", () => {
      expect(reviewRequestsForDrift("t-1", report("class_lowered"), requester, "ev.test")[0]?.reason_code).toBe("class_changed");
      expect(reviewRequestsForDrift("t-1", report("class_raised"), requester, "ev.test")[0]?.reason_code).toBe("class_changed");
    });

    it("F05: nøkkelen er `drift.` + 40 heksadesimale tegn (160 bit mot kollisjon), og ulik drift gir ulik nøkkel", () => {
      const a = reviewRequestsForDrift("t-1", report("class_lowered"), requester, "ev.test")[0]!.idempotency_key;
      const b = reviewRequestsForDrift("t-1", report("class_raised"), requester, "ev.test")[0]!.idempotency_key;
      expect(a).toMatch(/^drift\.[0-9a-f]{40}$/);
      expect(a).not.toBe(b);
    });
  });
});

describe("reviewer B: replay-reglene", () => {
  it("S06: samme nøkkel, samme aktørtype men ANNEN aktør-ref gir idempotency_conflict", async () => {
    const r = await register(ctx, T_B[0]);
    await walkTo(ctx, T_B[0], r.id, r.version, "SANDBOX");
    const v = await versionView(ctx, T_B[0], r.id, r.version);
    const base = {
      tenant_id: T_B[0], source: "ev.test", idempotency_key: key("rp"), ev_capability_id: r.id, version: r.version, to_state: "VERIFIED", expected_prev_hash: v.head_hash,
      evidence: { kind: "eval_result", run_ref: "e.1", suite_id: "golden-suite", suite_digest: "a".repeat(64), result: "pass" }
    } as const;
    await ctx.service.transition({ ...base, actor: RELEASE } as unknown as TIn);
    const err = await ctx.service.transition({ ...base, actor: { kind: "release_pipeline", ref: "service:release-2" } } as unknown as TIn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CapabilityRegistryError);
    expect((err as CapabilityRegistryError).reason).toBe("idempotency_conflict");
    // kontroll: nøyaktig samme kall er en replay
    expect((await ctx.service.transition({ ...base, actor: RELEASE } as unknown as TIn)).replayed).toBe(true);
  });

  it("S07: samme nøkkel, samme skill/versjon/aktør men ANNEN måltilstand gir idempotency_conflict", async () => {
    const r = await register(ctx, T_B[0]);
    const v = await versionView(ctx, T_B[0], r.id, r.version);
    const base = { tenant_id: T_B[0], actor: DISCOVERY, source: "ev.test", idempotency_key: key("rp"), ev_capability_id: r.id, version: r.version, expected_prev_hash: v.head_hash } as const;
    await ctx.service.transition({ ...base, to_state: "SANDBOX", evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" } } as unknown as TIn);
    const err = await ctx.service.transition({ ...base, to_state: "DEPRECATED", evidence: { kind: "deprecation", reason_code: "owner_decision" } } as unknown as TIn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CapabilityRegistryError);
    expect((err as CapabilityRegistryError).reason).toBe("idempotency_conflict");
  });

  it("en eier kan ikke bruke en annens nøkkel: samme nøkkel med en annen aktørtype er også en konflikt", async () => {
    const r = await register(ctx, T_B[1]);
    const v = await versionView(ctx, T_B[1], r.id, r.version);
    const k = key("rp");
    await ctx.service.transition({ tenant_id: T_B[1], actor: DISCOVERY, source: "ev.test", idempotency_key: k, ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: v.head_hash, evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" } } as unknown as TIn);
    expect(
      await reasonOf(
        ctx.service.transition({ tenant_id: T_B[1], actor: OWNER, source: "ev.test", idempotency_key: k, ev_capability_id: r.id, version: r.version, to_state: "SANDBOX", expected_prev_hash: v.head_hash, evidence: { kind: "sandbox_run", run_ref: "r.1", credential_scope: "none" } } as unknown as TIn)
      )
    ).toBe("idempotency_conflict");
  });
});
