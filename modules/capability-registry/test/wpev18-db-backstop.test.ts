import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_ACTOR_KINDS, CAPABILITY_STATES, capabilityChainHash, verifyCapabilityChain, type CapabilityActivationClass, type CapabilityActorKind, type CapabilityOrigin, type CapabilityState } from "@jarvis/contracts";
import { assessEdge } from "../src/lifecycle.ts";
import { canonicalSpecText, specHash } from "../src/skill.ts";
import { SHA, SUITE, createRaw, evidenceOf, exportChainRaw, insertSkillRaw, insertTransitionRaw, insertVersionRaw, legalStep, nextKey, specOf, type ChainExportRow, type EvidenceKind } from "./support/raw.ts";
import { inTenantTx, seedTenants, startRegistryDb, tryQuery, type DbFailure, type RegistryDb } from "./support/db.ts";

/**
 * WP-EV18 K5: DATABASENS BACKSTOP (migrasjon 284) mot ekte Postgres 16 som runtime-rollen, UTEN tjenestelaget (rå SQL: ingen TypeScript-vakt hjelper). Beviser at triggerne alene håndhever
 *  (1) kant-, aktør- og klasseregelen, UTTØMMENDE og i paritet med TypeScript `assessEdge` (SQL-funksjonen over 1512 kombinasjoner, og selve triggeren over hver kant mot hver aktør, klasse og opprinnelse),
 *  (2) beviskravene per kant og `approval_ref NOT NULL`, engangsbruk av godkjenning og idempotens,
 *  (3) maks én ACTIVE versjon, én seeding per skill, E3 kun for seedet baseline, spesifikasjonens hash og eval-par,
 *  (4) at kallere ikke kan velge seq, prev_hash, entry_hash, tid eller spec_hash,
 *  (5) hash-kjeden: TypeScript `capabilityChainHash` er byte-lik SQL, `capability_registry_verify` og `verifyCapabilityChain` er enige, og hver slags tukling (som superbruker uten triggere) oppdages,
 *  (6) samtidighet: to samtidige innsettinger i samme tenant gir en entydig kjede uten hull.
 */
const TENANT_A = "ev18-bs-a";
const TENANT_B = "ev18-bs-b";
const STATES = [...CAPABILITY_STATES] as CapabilityState[];

let db: RegistryDb;
let idCounter = 0;
const newId = (): string => `cap_${(++idCounter).toString(16).padStart(24, "0")}`;

beforeAll(async () => {
  db = await startRegistryDb("ev18b");
  await seedTenants(db.adminPool, [TENANT_A, TENANT_B, "ev18-bs-c", "ev18-bs-d", "ev18-bs-e", "ev18-bs-f", "ev18-bs-g"].map((t) => ({ tenant_id: t, person_id: `p-${t}` })));
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

/** Åpner en transaksjon som runtime-rollen med tenant-kontekst; `fn` får klienten. Alltid ROLLBACK (testene etterlater ingenting). */
async function rolledBack<T>(tenant: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = await db.connect("app");
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
}

const reason = (f: DbFailure | null): string | null => (f === null ? null : (/capability_registry:([a-z0-9_]+)/.exec(f.message)?.[1] ?? `other:${f.code ?? ""}:${f.message.slice(0, 60)}`));

const kindFor = (from: CapabilityState | null, to: CapabilityState, actor: CapabilityActorKind): EvidenceKind => {
  if (from === null && to === "DISCOVERED") return "registration";
  if (from === null && to === "ACTIVE") return "baseline";
  if (to === "SANDBOX") return "sandbox_run";
  if (to === "VERIFIED") return "eval_result";
  if (to === "APPROVED") return "owner_approval";
  if (to === "ACTIVE") return actor === "owner" ? "owner_approval" : "canary";
  return "deprecation";
};

interface Attempt {
  readonly id: string;
  readonly version: string;
}

/** Forsøker en overgang med riktig bevis for kanten (og en frisk godkjenning når kanten krever den). */
async function attempt(c: pg.Client, tenant: string, at: Attempt, from: CapabilityState | null, to: CapabilityState, actor: CapabilityActorKind): Promise<DbFailure | null> {
  const kind = kindFor(from, to, actor);
  const approval = kind === "owner_approval" ? nextKey("appr") : null;
  return insertTransitionRaw(c, tenant, { id: at.id, version: at.version, from, to, actor, evidence: evidenceOf(kind, approval === null ? {} : { approval_ref: approval }), approval_ref: approval });
}

/** Bygger en skill i en gitt tilstand/klasse/opprinnelse. `null` hvis kombinasjonen ikke kan finnes (databasen nekter den). */
async function scenario(c: pg.Client, tenant: string, from: CapabilityState | null, cls: CapabilityActivationClass, origin: CapabilityOrigin): Promise<Attempt | null> {
  const id = newId();
  const version = "1.0.0";
  if (cls === "E3") {
    if (origin !== "grandfathered" || (from !== null && from !== "ACTIVE")) return null;
    expect(await insertSkillRaw(c, tenant, id, `s.${id.slice(-6)}`, origin)).toBeNull();
    expect(await insertVersionRaw(c, tenant, id, version, specOf(), { activation_class: "E3", risk_class: "D" })).toBeNull();
    if (from === "ACTIVE") expect(await insertTransitionRaw(c, tenant, { id, version, from: null, to: "ACTIVE", actor: "system_seed", evidence: evidenceOf("baseline") })).toBeNull();
    return { id, version };
  }
  if (from === null) {
    expect(await insertSkillRaw(c, tenant, id, `s.${id.slice(-6)}`, origin)).toBeNull();
    expect(await insertVersionRaw(c, tenant, id, version, specOf(), { activation_class: cls, risk_class: "A" })).toBeNull();
    return { id, version };
  }
  await createRaw(c, tenant, { id, slug: `s.${id.slice(-6)}`, target: from, activation_class: cls, origin });
  return { id, version };
}

/** Kjører `fn` i et eget savepoint som ALLTID rulles tilbake (en vellykket overgang endrer ikke scenarioet for neste forsøk). */
async function probe<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query("SAVEPOINT probe");
  try {
    return await fn();
  } finally {
    await c.query("ROLLBACK TO SAVEPOINT probe");
    await c.query("RELEASE SAVEPOINT probe");
  }
}

describe("(1) kant-, aktør- og klasseregelen: SQL-funksjonen er i paritet med TypeScript over ALLE kombinasjoner", () => {
  it("capability_registry_edge_rule gir nøyaktig samme svar som assessEdge for 1512 kombinasjoner (7 fra x 6 til x 6 aktører x 3 klasser x 2 opprinnelser)", async () => {
    const combos: Array<{ from: CapabilityState | null; to: CapabilityState; actor: CapabilityActorKind; cls: CapabilityActivationClass; origin: CapabilityOrigin }> = [];
    for (const from of [null, ...STATES]) for (const to of STATES) for (const actor of CAPABILITY_ACTOR_KINDS) for (const cls of ["E1", "E2", "E3"] as const) for (const origin of ["grandfathered", "discovered"] as const) combos.push({ from, to, actor, cls, origin });
    expect(combos).toHaveLength(1512);
    const r = await db.adminPool.query<{ i: number; reason: string | null }>(
      `SELECT g.i::int AS i, capability_registry_edge_rule(f.v, t.v, a.v, c.v, o.v) AS reason
         FROM generate_subscripts($1::text[], 1) AS g(i)
         CROSS JOIN LATERAL (SELECT ($1::text[])[g.i] AS v) f CROSS JOIN LATERAL (SELECT ($2::text[])[g.i] AS v) t CROSS JOIN LATERAL (SELECT ($3::text[])[g.i] AS v) a
         CROSS JOIN LATERAL (SELECT ($4::text[])[g.i] AS v) c CROSS JOIN LATERAL (SELECT ($5::text[])[g.i] AS v) o ORDER BY g.i`,
      [combos.map((x) => x.from), combos.map((x) => x.to), combos.map((x) => x.actor), combos.map((x) => x.cls), combos.map((x) => x.origin)]
    );
    expect(r.rows).toHaveLength(combos.length);
    const mismatches: string[] = [];
    for (const row of r.rows) {
      const x = combos[row.i - 1]!;
      const ts = assessEdge({ from: x.from, to: x.to, actor: x.actor, activation_class: x.cls, origin: x.origin });
      const expected = ts.ok ? null : ts.reason;
      if (expected !== row.reason) mismatches.push(`${JSON.stringify(x)}: TS=${String(expected)} SQL=${String(row.reason)}`);
    }
    expect(mismatches).toEqual([]);
    expect(r.rows.filter((row) => row.reason === null).length).toBe(combos.filter((x) => assessEdge({ from: x.from, to: x.to, actor: x.actor, activation_class: x.cls, origin: x.origin }).ok).length);
  });
});

describe("(1b) selve TRIGGEREN avgjør hver kant mot hver aktør, klasse og opprinnelse (uten tjenestelaget)", () => {
  it("for hver (fra, til, aktør) i hver klasse og opprinnelse: innsettingen lykkes nøyaktig når assessEdge sier ok, og ellers avvises den med SAMME lukkede årsak", async () => {
    const outcomes = { accepted: 0, rejected: 0 };
    const wrong: string[] = [];
    await rolledBack(TENANT_A, async (c) => {
      for (const cls of ["E1", "E2", "E3"] as const) {
        for (const origin of ["grandfathered", "discovered"] as const) {
          for (const from of [null, ...STATES]) {
            await c.query("SAVEPOINT built");
            const at = await scenario(c, TENANT_A, from, cls, origin);
            if (at === null) {
              await c.query("ROLLBACK TO SAVEPOINT built");
              await c.query("RELEASE SAVEPOINT built");
              continue;
            }
            for (const to of STATES) {
              for (const actor of CAPABILITY_ACTOR_KINDS) {
                const ts = assessEdge({ from, to, actor, activation_class: cls, origin });
                const failure = await probe(c, () => attempt(c, TENANT_A, at, from, to, actor));
                const got = reason(failure);
                const expected = ts.ok ? null : ts.reason;
                if (got !== expected) wrong.push(`${String(from)}->${to} ${actor} ${cls}/${origin}: forventet ${String(expected)}, fikk ${String(got)}`);
                if (failure === null) outcomes.accepted += 1;
                else outcomes.rejected += 1;
              }
            }
            await c.query("ROLLBACK TO SAVEPOINT built");
            await c.query("RELEASE SAVEPOINT built");
          }
        }
      }
    });
    expect(wrong).toEqual([]);
    // testen er ikke vakuøs: begge utfall finnes mange ganger
    expect(outcomes.accepted).toBeGreaterThan(40);
    expect(outcomes.rejected).toBeGreaterThan(800);
  }, 240_000);
});

describe("(1c) uttrykkelige regler", () => {
  it("learning_projection kan ALDRI sette ACTIVE (eller noe annet): triggeren avviser den før noe annet, og CHECK avviser den også uten trigger", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const at = await scenario(c, TENANT_A, "APPROVED", "E1", "discovered");
      const failure = await insertTransitionRaw(c, TENANT_A, { id: at!.id, version: at!.version, from: "APPROVED", to: "ACTIVE", actor: "learning_projection", evidence: evidenceOf("canary") });
      expect(reason(failure)).toBe("learning_cannot_transition");
    });
    // uten triggeren (superbruker): kolonne-CHECK nekter likevel verdien
    const admin = await db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_A]);
      const at = await scenario(admin, TENANT_A, "APPROVED", "E1", "discovered");
      await admin.query("SET LOCAL session_replication_role = replica");
      const failure = await insertTransitionRaw(admin, TENANT_A, {
        id: at!.id, version: at!.version, from: "APPROVED", to: "ACTIVE", actor: "learning_projection", evidence: evidenceOf("canary"),
        extra: { seq: 99, prev_hash: SHA("0"), entry_hash: SHA("1"), spec_hash: specHash(specOf()) }
      });
      expect(failure?.message).toMatch(/capability_registry_transitions_actor_kind_ck/);
      await admin.query("ROLLBACK");
    } finally {
      await admin.end();
    }
  });

  it("E2 kan ikke aktiveres av release_pipeline (e2_requires_owner), men E1 kan (med canary-bevis), og eieren kan begge (med godkjenning)", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const e2 = (await scenario(c, TENANT_A, "APPROVED", "E2", "discovered"))!;
      expect(reason(await insertTransitionRaw(c, TENANT_A, { id: e2.id, version: e2.version, from: "APPROVED", to: "ACTIVE", actor: "release_pipeline", evidence: evidenceOf("canary") }))).toBe("e2_requires_owner");
      const ref = nextKey("appr");
      expect(await insertTransitionRaw(c, TENANT_A, { id: e2.id, version: e2.version, from: "APPROVED", to: "ACTIVE", actor: "owner", evidence: evidenceOf("owner_approval", { approval_ref: ref }), approval_ref: ref })).toBeNull();
      const e1 = (await scenario(c, TENANT_A, "APPROVED", "E1", "discovered"))!;
      expect(await insertTransitionRaw(c, TENANT_A, { id: e1.id, version: e1.version, from: "APPROVED", to: "ACTIVE", actor: "release_pipeline", evidence: evidenceOf("canary") })).toBeNull();
    });
  });

  it("E3 er frosset: en seedet E3-skill kan kun avvikles av eier (ikke av release_pipeline), og en E3-versjon for en ikke-seedet skill kan ikke opprettes", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const e3 = (await scenario(c, TENANT_A, "ACTIVE", "E3", "grandfathered"))!;
      expect(reason(await attempt(c, TENANT_A, e3, "ACTIVE", "DEPRECATED", "release_pipeline"))).toBe("e3_frozen");
      expect(await attempt(c, TENANT_A, e3, "ACTIVE", "DEPRECATED", "owner")).toBeNull();
      const id = newId();
      expect(await insertSkillRaw(c, TENANT_A, id, "e3.discovered", "discovered")).toBeNull();
      expect(reason(await insertVersionRaw(c, TENANT_A, id, "1.0.0", specOf(), { activation_class: "E3", risk_class: "D" }))).toBe("e3_frozen");
    });
  });

  it("seeding skjer én gang per skill, og kun for en grandfathered skill", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const id = newId();
      expect(await insertSkillRaw(c, TENANT_A, id, "seed.once", "grandfathered")).toBeNull();
      expect(await insertVersionRaw(c, TENANT_A, id, "1.0.0", specOf(), { activation_class: "E1", risk_class: "A" })).toBeNull();
      expect(await insertVersionRaw(c, TENANT_A, id, "1.1.0", specOf({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }), { activation_class: "E1", risk_class: "A" })).toBeNull();
      expect(await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: null, to: "ACTIVE", actor: "system_seed", evidence: evidenceOf("baseline") })).toBeNull();
      // en andre seeding for en annen versjon av SAMME skill avvises (én gang per skill)
      expect(reason(await insertTransitionRaw(c, TENANT_A, { id, version: "1.1.0", from: null, to: "ACTIVE", actor: "system_seed", evidence: evidenceOf("baseline") }))).toBe("seed_not_allowed");
      // og samme versjon to ganger gir from_state-brudd
      expect(reason(await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: null, to: "ACTIVE", actor: "system_seed", evidence: evidenceOf("baseline") }))).toBe("from_state_mismatch");
    });
  });
});

describe("(2) beviskrav, godkjenning og idempotens", () => {
  it("hver kant avviser feil bevistype, og de tre innholdskravene håndheves (sandkasse uten produksjonscredential, eval med lik digest og pass, canary pass)", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const mk = async (target: CapabilityState, cls: CapabilityActivationClass = "E1"): Promise<Attempt> => (await scenario(c, TENANT_A, target, cls, "discovered"))!;
      const t = async (at: Attempt, from: CapabilityState | null, to: CapabilityState, actor: CapabilityActorKind, evidence: Record<string, unknown> | string, approval: string | null = null): Promise<string | null> =>
        reason(await probe(c, () => insertTransitionRaw(c, TENANT_A, { id: at.id, version: at.version, from, to, actor, evidence: evidence as never, approval_ref: approval })));

      const discovered = await mk("DISCOVERED");
      expect(await t(discovered, "DISCOVERED", "SANDBOX", "discovery", evidenceOf("sandbox_run", { credential_scope: "production" }))).toBe("sandbox_credential_scope");
      expect(await t(discovered, "DISCOVERED", "SANDBOX", "discovery", evidenceOf("sandbox_run", { credential_scope: "none" }))).toBeNull();
      expect(await t(discovered, "DISCOVERED", "SANDBOX", "discovery", evidenceOf("sandbox_run", { credential_scope: "sandbox" }))).toBeNull();
      expect(await t(discovered, "DISCOVERED", "SANDBOX", "discovery", { kind: "sandbox_run", run_ref: "r1" })).toBe("sandbox_credential_scope");
      expect(await t(discovered, "DISCOVERED", "SANDBOX", "discovery", evidenceOf("eval_result"))).toBe("evidence_kind_mismatch");
      expect(await t(discovered, "DISCOVERED", "SANDBOX", "discovery", { run_ref: "r1" })).toBe("evidence_kind_mismatch");

      const sandbox = await mk("SANDBOX");
      expect(await t(sandbox, "SANDBOX", "VERIFIED", "release_pipeline", evidenceOf("eval_result"))).toBeNull();
      expect(await t(sandbox, "SANDBOX", "VERIFIED", "release_pipeline", evidenceOf("eval_result", { suite_digest: SHA("c") }))).toBe("eval_digest_mismatch");
      expect(await t(sandbox, "SANDBOX", "VERIFIED", "release_pipeline", evidenceOf("eval_result", { suite_id: "other-suite" }))).toBe("eval_digest_mismatch");
      expect(await t(sandbox, "SANDBOX", "VERIFIED", "release_pipeline", evidenceOf("eval_result", { result: "fail" }))).toBe("eval_failed");
      expect(await t(sandbox, "SANDBOX", "VERIFIED", "release_pipeline", evidenceOf("sandbox_run"))).toBe("evidence_kind_mismatch");
      expect(await t(sandbox, "SANDBOX", "VERIFIED", "release_pipeline", "[]")).toBe("evidence_invalid");

      const approved = await mk("APPROVED");
      expect(await t(approved, "APPROVED", "ACTIVE", "release_pipeline", evidenceOf("canary", { result: "fail" }))).toBe("canary_failed");
      expect(await t(approved, "APPROVED", "ACTIVE", "release_pipeline", evidenceOf("canary"))).toBeNull();
      expect(await t(approved, "APPROVED", "ACTIVE", "release_pipeline", evidenceOf("owner_approval", { approval_ref: "a1" }), "a1")).toBe("evidence_kind_mismatch");

      // en versjon UTEN eval-suite kan aldri nå VERIFIED
      const id = newId();
      expect(await insertSkillRaw(c, TENANT_A, id, "no.suite", "discovered")).toBeNull();
      expect(await insertVersionRaw(c, TENANT_A, id, "1.0.0", specOf({ eval_suite_ref: null }), { activation_class: "E1", risk_class: "A" })).toBeNull();
      expect(await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: null, to: "DISCOVERED", actor: "discovery", evidence: evidenceOf("registration") })).toBeNull();
      expect(await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run") })).toBeNull();
      expect(reason(await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: "SANDBOX", to: "VERIFIED", actor: "release_pipeline", evidence: evidenceOf("eval_result") }))).toBe("eval_suite_required");
    });
  });

  it("approval_ref er PÅKREVD for APPROVED og eierens ACTIVE, må være det samme som i beviset, og er forbudt på alle andre kanter", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const verified = (await scenario(c, TENANT_A, "VERIFIED", "E2", "discovered"))!;
      const approvedAt = (await scenario(c, TENANT_A, "APPROVED", "E2", "discovered"))!;
      const t = async (at: Attempt, from: CapabilityState, to: CapabilityState, actor: CapabilityActorKind, ev: Record<string, never> | ReturnType<typeof evidenceOf>, approval: string | null): Promise<string | null> =>
        reason(await probe(c, () => insertTransitionRaw(c, TENANT_A, { id: at.id, version: at.version, from, to, actor, evidence: ev, approval_ref: approval })));
      expect(await t(verified, "VERIFIED", "APPROVED", "owner", evidenceOf("owner_approval", { approval_ref: "ap.1" }), null)).toBe("approval_missing");
      expect(await t(verified, "VERIFIED", "APPROVED", "owner", evidenceOf("owner_approval", { approval_ref: "ap.1" }), "ap.2")).toBe("approval_binding_mismatch");
      expect(await t(verified, "VERIFIED", "APPROVED", "owner", evidenceOf("owner_approval", { approval_ref: "ap.1" }), "ap.1")).toBeNull();
      expect(await t(approvedAt, "APPROVED", "ACTIVE", "owner", evidenceOf("owner_approval", { approval_ref: "ap.3" }), null)).toBe("approval_missing");
      expect(await t(approvedAt, "APPROVED", "ACTIVE", "owner", evidenceOf("owner_approval", { approval_ref: "ap.3" }), "ap.3")).toBeNull();
      // forbudt der den ikke hører hjemme
      const discovered = (await scenario(c, TENANT_A, "DISCOVERED", "E1", "discovered"))!;
      expect(await t(discovered, "DISCOVERED", "SANDBOX", "discovery", evidenceOf("sandbox_run"), "ap.4")).toBe("approval_not_applicable");
      expect(await t(approvedAt, "APPROVED", "DEPRECATED", "owner", evidenceOf("deprecation"), "ap.5")).toBe("approval_not_applicable");
    });
  });

  it("ENGANGSBRUK i databasen: samme approval_ref kan ikke brukes to ganger i en tenant (UNIQUE tenant_id+approval_ref), heller ikke for en annen skill, men er fri i en annen tenant", async () => {
    const shared = nextKey("approval");
    await rolledBack(TENANT_A, async (c) => {
      const a = (await scenario(c, TENANT_A, "VERIFIED", "E2", "discovered"))!;
      const b = (await scenario(c, TENANT_A, "VERIFIED", "E2", "discovered"))!;
      expect(await insertTransitionRaw(c, TENANT_A, { id: a.id, version: a.version, from: "VERIFIED", to: "APPROVED", actor: "owner", evidence: evidenceOf("owner_approval", { approval_ref: shared }), approval_ref: shared })).toBeNull();
      const replay = await insertTransitionRaw(c, TENANT_A, { id: b.id, version: b.version, from: "VERIFIED", to: "APPROVED", actor: "owner", evidence: evidenceOf("owner_approval", { approval_ref: shared }), approval_ref: shared });
      expect(replay?.code).toBe("23505");
      expect(replay?.message).toMatch(/capability_registry_transitions_approval_once/);
    });
    await rolledBack(TENANT_B, async (c) => {
      const other = (await scenario(c, TENANT_B, "VERIFIED", "E2", "discovered"))!;
      expect(await insertTransitionRaw(c, TENANT_B, { id: other.id, version: other.version, from: "VERIFIED", to: "APPROVED", actor: "owner", evidence: evidenceOf("owner_approval", { approval_ref: shared }), approval_ref: shared })).toBeNull();
    });
  });

  it("idempotensnøkkelen er unik per tenant (samme nøkkel to ganger gir 23505)", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const at = (await scenario(c, TENANT_A, "DISCOVERED", "E1", "discovered"))!;
      expect(await insertTransitionRaw(c, TENANT_A, { id: at.id, version: at.version, from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run"), idempotency_key: "idem.same" })).toBeNull();
      const dup = await insertTransitionRaw(c, TENANT_A, { id: at.id, version: at.version, from: "SANDBOX", to: "VERIFIED", actor: "release_pipeline", evidence: evidenceOf("eval_result"), idempotency_key: "idem.same" });
      expect(dup?.code).toBe("23505");
      expect(dup?.message).toMatch(/capability_registry_transitions_idempotency_key/);
    });
  });
});

describe("(3) maks én ACTIVE versjon, versjonsvakten og utsatte kontroller", () => {
  it("en andre versjon kan ikke bli ACTIVE mens den første er det (second_active_version); når den første er avviklet FØRST, lykkes aktiveringen", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const id = newId();
      await createRaw(c, TENANT_A, { id, slug: "one.active", target: "ACTIVE", activation_class: "E1", version: "1.0.0" });
      await createRaw(c, TENANT_A, { id, slug: "one.active", target: "APPROVED", activation_class: "E1", version: "2.0.0", spec: specOf({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }), create: false });
      const second = { id, version: "2.0.0" };
      expect(reason(await attempt(c, TENANT_A, second, "APPROVED", "ACTIVE", "release_pipeline"))).toBe("second_active_version");
      expect(await attempt(c, TENANT_A, { id, version: "1.0.0" }, "ACTIVE", "DEPRECATED", "owner")).toBeNull();
      expect(await attempt(c, TENANT_A, second, "APPROVED", "ACTIVE", "release_pipeline")).toBeNull();
      // og nå kan ingen av de to andre-ACTIVE-veiene åpnes igjen: en tredje versjon blokkeres
      await createRaw(c, TENANT_A, { id, slug: "one.active", target: "APPROVED", activation_class: "E1", version: "3.0.0", spec: specOf({ tool_refs: [{ tool_id: "notes", action: "get_note" }] }), create: false });
      expect(reason(await attempt(c, TENANT_A, { id, version: "3.0.0" }, "APPROVED", "ACTIVE", "release_pipeline"))).toBe("second_active_version");
    });
  });

  it("versjonsvakten: spec_hash må være SHA-256 over den lagrede teksten, eval-referansen i kolonnene må stemme med spesifikasjonen, og skillen må finnes", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const id = newId();
      expect(await insertSkillRaw(c, TENANT_A, id, "version.guard", "discovered")).toBeNull();
      const spec = specOf();
      expect(reason(await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" }, { spec_hash: SHA("9") }))).toBe("spec_hash_mismatch");
      expect(reason(await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" }, { eval_suite_digest: SHA("9") }))).toBe("spec_invalid");
      expect(reason(await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" }, { eval_suite_id: "other", eval_suite_digest: SUITE.digest }))).toBe("spec_invalid");
      expect(reason(await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" }, { spec: JSON.stringify({ x: 1 }), spec_hash: specHash(specOf({ tool_refs: [{ tool_id: "notes", action: "x_y" }] })) }))).toBe("spec_hash_mismatch");
      const stored = canonicalSpecText(spec);
      expect(reason(await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" }, { spec: `${stored} `, spec_hash: specHash(spec) }))).toBe("spec_hash_mismatch");
      expect(reason(await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" }, { spec: "[1]", spec_hash: "e".repeat(64) }))).toBe("spec_invalid");
      expect(reason(await insertVersionRaw(c, TENANT_A, "cap_ffffffffffffffffffffffff", "1.0.0", spec))).toBe("skill_unknown");
      expect(await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" })).toBeNull();
      expect((await insertVersionRaw(c, TENANT_A, id, "1.0.0", spec, { activation_class: "E1", risk_class: "A" }))?.code).toBe("23505");
    });
  });

  it("formatene låses av CHECK: id, slug, versjon, klasser og aktørreferanse", async () => {
    await rolledBack(TENANT_A, async (c) => {
      const bad = async (sql: string, params: unknown[]): Promise<string | undefined> => (await tryQuery(c, sql, params))?.code;
      expect(await bad("INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, 'cap_XYZ', 'ok.slug', 'discovered')", [TENANT_A])).toBe("23514");
      expect(await bad("INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, $2, 'Bad Slug', 'discovered')", [TENANT_A, newId()])).toBe("23514");
      expect(await bad("INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, $2, 'a..b', 'discovered')", [TENANT_A, newId()])).toBe("23514");
      expect(await bad("INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, $2, 'ok.slug2', 'invented')", [TENANT_A, newId()])).toBe("23514");
      const id = newId();
      expect(await insertSkillRaw(c, TENANT_A, id, "format.checks", "discovered")).toBeNull();
      expect((await insertVersionRaw(c, TENANT_A, id, "1.0", specOf(), { activation_class: "E1", risk_class: "A" }))?.code).toBe("23514");
      expect((await insertVersionRaw(c, TENANT_A, id, "01.0.0", specOf(), { activation_class: "E1", risk_class: "A" }))?.code).toBe("23514");
      expect((await insertVersionRaw(c, TENANT_A, id, "1.0.0", specOf(), { activation_class: "E0" as never, risk_class: "A" }))?.code).toBe("23514");
      expect((await insertVersionRaw(c, TENANT_A, id, "1.0.0", specOf(), { activation_class: "E1", risk_class: "E" as never }))?.code).toBe("23514");
      expect(await insertVersionRaw(c, TENANT_A, id, "1.0.0", specOf(), { activation_class: "E1", risk_class: "A" })).toBeNull();
      const first = legalStep(null, "DISCOVERED", "E1");
      expect((await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: null, to: "DISCOVERED", ...first, actor_ref: "free text value" }))?.code).toBe("23514");
      expect((await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: null, to: "DISCOVERED", ...first, source: "Has Spaces" }))?.code).toBe("23514");
      expect((await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: null, to: "DISCOVERED", ...first, idempotency_key: "has space" }))?.code).toBe("23514");
      expect(await insertTransitionRaw(c, TENANT_A, { id, version: "1.0.0", from: null, to: "DISCOVERED", ...first })).toBeNull();
    });
  });

  it("A-I2: overgangsraden har EGNE format-CHECK-er på skill-id og versjon (injektiviteten av hash-teksten hviler ikke på fremmednøkkelen alene): avvist selv uten triggere og fremmednøkler", async () => {
    const admin = await db.connect("admin");
    try {
      await admin.query("BEGIN");
      // replica-modus slår av triggerne OG fremmednøklene (en administrator kan det): kun CHECK-ene står igjen
      await admin.query("SET LOCAL session_replication_role = replica");
      let n = 0;
      const insert = async (id: string, version: string): Promise<DbFailure | null> => {
        n += 1;
        return tryQuery(
          admin,
          `INSERT INTO capability_registry_transitions (tenant_id, seq, ev_capability_id, version, from_state, to_state, actor_kind, actor_ref, source, spec_hash, idempotency_key, evidence, prev_hash, entry_hash)
           VALUES ($1, $2, $3, $4, NULL, 'DISCOVERED', 'discovery', 'service:radar-1', 'ev.test', $5, $6, $7, $5, $8)`,
          [TENANT_A, n, id, version, SHA("a"), `chk.${n}`, '{"kind":"registration","source_ref":"r.1"}', n.toString(16).padStart(64, "0")]
        );
      };
      const goodId = `cap_${"a".repeat(24)}`;
      expect(await insert(goodId, "1.0.0")).toBeNull();
      for (const version of ["0.0.0", "999999.999999.999999", "1.10.100"]) expect(await insert(goodId, version), version).toBeNull();
      const badIds = ["cap_XYZ", `cap_${"g".repeat(24)}`, `CAP_${"a".repeat(24)}`, `cap_${"a".repeat(23)}`, `cap_${"a".repeat(25)}`, `xcap_${"a".repeat(24)}`, `${goodId}x`, "", ` ${goodId}`];
      for (const id of badIds) {
        const failure = await insert(id, "1.0.0");
        expect(failure?.code, JSON.stringify(id)).toBe("23514");
        expect(failure?.message, JSON.stringify(id)).toContain("capability_registry_transitions_id_ck");
      }
      const badVersions = ["1.0", "01.0.0", "1.0.0.0", "1.0.0-rc1", "a.b.c", "1.0.1000000", "1000000.0.0", " 1.0.0", "1.0.0 ", "x1.0.0", "", "1.00.0", "-1.0.0"];
      for (const version of badVersions) {
        const failure = await insert(goodId, version);
        expect(failure?.code, JSON.stringify(version)).toBe("23514");
        expect(failure?.message, JSON.stringify(version)).toContain("capability_registry_transitions_version_ck");
      }
      await admin.query("ROLLBACK");
    } finally {
      await admin.end();
    }
  });

  it("utsatte kontroller ved COMMIT: en skill uten versjon og en versjon uten opprettelsesrad kan ikke committes, men en komplett skill kan", async () => {
    const tenant = "ev18-bs-c";
    const app = await db.connect("app");
    try {
      // skill uten versjon
      await app.query("BEGIN");
      await app.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      expect(await insertSkillRaw(app, tenant, newId(), "deferred.noversion", "discovered")).toBeNull();
      await expect(app.query("COMMIT")).rejects.toThrow(/capability_registry:database_constraint/);
      await app.query("ROLLBACK").catch(() => undefined);
      // versjon uten opprettelsesrad
      await app.query("BEGIN");
      await app.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      const id = newId();
      expect(await insertSkillRaw(app, tenant, id, "deferred.nocreation", "discovered")).toBeNull();
      expect(await insertVersionRaw(app, tenant, id, "1.0.0", specOf())).toBeNull();
      await expect(app.query("COMMIT")).rejects.toThrow(/capability_registry:database_constraint/);
      await app.query("ROLLBACK").catch(() => undefined);
      // ingenting ble igjen
      await app.query("BEGIN");
      await app.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      expect(((await app.query("SELECT count(*)::int AS n FROM capability_registry_skills")).rows[0] as { n: number }).n).toBe(0);
      await app.query("ROLLBACK");
      // komplett
      await inTenantTx(app, tenant, async () => {
        await createRaw(app, tenant, { id: newId(), slug: "deferred.complete", target: "DISCOVERED" });
      });
      await inTenantTx(app, tenant, async () => {
        expect(((await app.query("SELECT count(*)::int AS n FROM capability_registry_skills")).rows[0] as { n: number }).n).toBe(1);
      });
    } finally {
      await app.end();
    }
  });
});

describe("(4) kallere kan ikke velge rekkefølge, hash eller tid", () => {
  it("seq, prev_hash, entry_hash, at og spec_hash fra kalleren ignoreres: raden får neste seq, kjedens hode som prev_hash, databasens hash og tid, og versjonens egen spec_hash", async () => {
    await rolledBack("ev18-bs-d", async (c) => {
      const at = (await scenario(c, "ev18-bs-d", "DISCOVERED", "E1", "discovered"))!;
      const failure = await insertTransitionRaw(c, "ev18-bs-d", {
        id: at.id, version: at.version, from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run"),
        extra: { seq: 999, prev_hash: SHA("f"), entry_hash: SHA("e"), at: "2000-01-01T00:00:00Z", spec_hash: SHA("9") }
      });
      expect(failure).toBeNull();
      const rows = (await c.query("SELECT seq::text AS seq, prev_hash, entry_hash, at, spec_hash, from_state, to_state FROM capability_registry_transitions WHERE tenant_id = 'ev18-bs-d' ORDER BY seq")).rows as Array<Record<string, unknown>>;
      expect(rows.map((r) => r["seq"])).toEqual(["1", "2"]);
      expect(rows[0]!["prev_hash"]).toBe("0".repeat(64));
      expect(rows[1]!["prev_hash"]).toBe(rows[0]!["entry_hash"]);
      expect(rows[1]!["entry_hash"]).not.toBe(SHA("e"));
      expect(rows[1]!["spec_hash"]).toBe(specHash(specOf()));
      expect((rows[1]!["at"] as Date).getUTCFullYear()).toBeGreaterThan(2020);
    });
  });
});

/** Bygger en kjede med alle slags rader (opprettelse, sandkasse, verifisering, godkjenning, aktivering, ny versjon, avvikling, seeding) i en egen tenant, og committer. */
async function buildChain(tenant: string): Promise<void> {
  const app = await db.connect("app");
  try {
    await inTenantTx(app, tenant, async () => {
      const a = newId();
      await createRaw(app, tenant, { id: a, slug: `${tenant}.a`, target: "ACTIVE", activation_class: "E2" });
      const b = newId();
      await createRaw(app, tenant, { id: b, slug: `${tenant}.b`, target: "VERIFIED", activation_class: "E1" });
      // ny versjon av a som avvikler den aktive
      await createRaw(app, tenant, { id: a, slug: `${tenant}.a`, target: "APPROVED", activation_class: "E2", version: "2.0.0", spec: specOf({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }), create: false });
      expect(await attempt(app, tenant, { id: a, version: "1.0.0" }, "ACTIVE", "DEPRECATED", "owner")).toBeNull();
      expect(await attempt(app, tenant, { id: a, version: "2.0.0" }, "APPROVED", "ACTIVE", "owner")).toBeNull();
      const s = newId();
      expect(await insertSkillRaw(app, tenant, s, `${tenant}.seed`, "grandfathered")).toBeNull();
      expect(await insertVersionRaw(app, tenant, s, "1.0.0", specOf({ eval_suite_ref: null }), { activation_class: "E2", risk_class: "C" })).toBeNull();
      expect(await insertTransitionRaw(app, tenant, { id: s, version: "1.0.0", from: null, to: "ACTIVE", actor: "system_seed", evidence: evidenceOf("baseline"), extra: { task_id: "task.seed.1", session_id: "sess.seed.1" } })).toBeNull();
    });
  } finally {
    await app.end();
  }
}

type ChainRow = ChainExportRow;

describe("(5) hash-kjeden: TypeScript speiler SQL, og tukling oppdages", () => {
  const CHAIN_TENANT = "ev18-bs-e";
  let rows: ChainRow[] = [];

  beforeAll(async () => {
    await buildChain(CHAIN_TENANT);
    rows = await exportChainRaw(db.adminPool, CHAIN_TENANT);
  }, 120_000);

  it("kjeden er kontinuerlig (seq 1..n, første prev_hash er genesis), og capabilityChainHash gir NØYAKTIG databasens entry_hash for hver rad", () => {
    expect(rows.length).toBeGreaterThanOrEqual(15);
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => String(i + 1)));
    expect(rows[0]!.prev_hash).toBe("0".repeat(64));
    rows.forEach((r, i) => {
      if (i > 0) expect(r.prev_hash).toBe(rows[i - 1]!.entry_hash);
      const { entry_hash, ...rest } = r;
      expect(capabilityChainHash(rest), `rad ${r.seq}`).toBe(entry_hash);
    });
    // radene bærer valgfrie felt både satt og tomme (begge grenene av hash-formelen er med)
    expect(rows.some((r) => r.task_id !== null && r.session_id !== null)).toBe(true);
    expect(rows.some((r) => r.approval_ref !== null)).toBe(true);
    expect(rows.some((r) => r.from_state === null)).toBe(true);
    expect(rows.some((r) => r.approval_ref === null && r.task_id === null)).toBe(true);
  });

  it("SQL verify og TypeScript verifyCapabilityChain er enige om en hel kjede (NULL / ok)", async () => {
    expect((await db.adminPool.query("SELECT capability_registry_verify($1) AS broken", [CHAIN_TENANT])).rows[0]).toEqual({ broken: null });
    expect(verifyCapabilityChain(CHAIN_TENANT, rows)).toEqual({ ok: true, count: rows.length, broken_seq: null, head_hash: rows[rows.length - 1]!.entry_hash });
  });

  it("en side fra transitionsSince verifiseres mot hashen konsumenten holdt (og feil startpunkt avvises)", () => {
    const page = rows.slice(5, 9);
    expect(verifyCapabilityChain(CHAIN_TENANT, page, { prev_hash: rows[4]!.entry_hash, seq: 6n }).ok).toBe(true);
    expect(verifyCapabilityChain(CHAIN_TENANT, page, { prev_hash: rows[3]!.entry_hash, seq: 6n }).ok).toBe(false);
    expect(verifyCapabilityChain(CHAIN_TENANT, page, { prev_hash: rows[4]!.entry_hash, seq: 7n }).broken_seq).toBe("6");
    expect(verifyCapabilityChain("ev18-annen", page, { prev_hash: rows[4]!.entry_hash, seq: 6n }).ok).toBe(false);
  });

  it("kjedene er per tenant: en annen tenant med like rader starter på seq 1 med genesis, og hashene er ulike (tenant er med i hashen)", async () => {
    await buildChain("ev18-bs-f");
    const other = await exportChainRaw(db.adminPool, "ev18-bs-f");
    expect(other[0]!.seq).toBe("1");
    expect(other[0]!.prev_hash).toBe("0".repeat(64));
    expect(new Set([...rows, ...other].map((r) => r.entry_hash)).size).toBe(rows.length + other.length);
    expect(verifyCapabilityChain("ev18-bs-f", other).ok).toBe(true);
  });

  /** Tukler som superbruker uten triggere (innenfor en transaksjon som rulles tilbake) og returnerer SQL-verify og TypeScript-verify. */
  async function tamper(sql: string, params: unknown[] = [], tenant = CHAIN_TENANT): Promise<{ sql: string | null; ts: string | null }> {
    const admin = await db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      // uten parametre brukes den enkle protokollen (flere setninger tillatt)
      await (params.length > 0 ? admin.query(sql, params) : admin.query(sql));
      const sqlBroken = ((await admin.query("SELECT capability_registry_verify($1)::text AS broken", [tenant])).rows[0] as { broken: string | null }).broken;
      const exported = await exportChainRaw(admin, tenant);
      await admin.query("ROLLBACK");
      return { sql: sqlBroken, ts: verifyCapabilityChain(tenant, exported).broken_seq };
    } finally {
      await admin.end();
    }
  }

  const T = `WHERE tenant_id = '${CHAIN_TENANT}'`;
  const tampering: Array<[string, string, string]> = [
    ["endret bevis", `UPDATE capability_registry_transitions SET evidence = '{"kind":"registration","source_ref":"forged.1"}' ${T} AND seq = 1`, "1"],
    ["endret aktørtype", `UPDATE capability_registry_transitions SET actor_kind = CASE WHEN actor_kind = 'owner' THEN 'discovery' ELSE 'owner' END ${T} AND seq = 4`, "4"],
    ["endret måltilstand", `UPDATE capability_registry_transitions SET to_state = 'ACTIVE' ${T} AND seq = 2`, "2"],
    ["endret godkjenningsreferanse", `UPDATE capability_registry_transitions SET approval_ref = 'forged.ref' ${T} AND approval_ref IS NOT NULL AND seq = (SELECT min(seq) FROM capability_registry_transitions ${T} AND approval_ref IS NOT NULL)`, "?"],
    ["endret tidspunkt", `UPDATE capability_registry_transitions SET at = at + interval '1 second' ${T} AND seq = 3`, "3"],
    ["endret kilde", `UPDATE capability_registry_transitions SET source = 'ev.forged' ${T} AND seq = 5`, "5"],
    ["endret idempotensnøkkel", `UPDATE capability_registry_transitions SET idempotency_key = 'forged.key' ${T} AND seq = 6`, "6"],
    ["endret entry_hash", `UPDATE capability_registry_transitions SET entry_hash = '${"d".repeat(64)}' ${T} AND seq = 7`, "7"],
    ["endret prev_hash", `UPDATE capability_registry_transitions SET prev_hash = '${"d".repeat(64)}' ${T} AND seq = 8`, "8"],
    // hullet oppdages ved raden ETTER det (den første som ikke følger kjeden)
    ["slettet midtrad (hull)", `DELETE FROM capability_registry_transitions ${T} AND seq = 5`, "6"],
    [
      "byttet seq på to rader",
      `UPDATE capability_registry_transitions SET seq = seq + 1000 ${T} AND seq IN (3, 4); UPDATE capability_registry_transitions SET seq = CASE WHEN seq = 1003 THEN 4 ELSE 3 END ${T} AND seq IN (1003, 1004)`,
      "3"
    ],
    ["endret spec_hash på en overgang", `UPDATE capability_registry_transitions SET spec_hash = '${"c".repeat(64)}' ${T} AND seq = 2`, "2"],
    ["endret versjonens spesifikasjonstekst (hashen stemmer ikke lenger)", `UPDATE capability_registry_versions SET spec = spec || ' ' WHERE tenant_id = '${CHAIN_TENANT}'`, "?"]
  ];

  it.each(tampering)("tukling oppdages av SQL verify OG TypeScript verify (samme første brudd): %s", async (_name, sql, firstBroken) => {
    const result = await tamper(sql);
    expect(result.sql).not.toBeNull();
    if (firstBroken !== "?") expect(result.sql).toBe(firstBroken);
    if (!_name.startsWith("endret versjonens")) expect(result.ts).toBe(result.sql);
    else expect(result.ts).toBeNull(); // TypeScript ser kun overgangsradene; versjonens tekst sjekkes av SQL-verify og av `specFromStoredText`
  });

  it("KJENT BEGRENSNING (pinnet, ikke en feil): et kuttet HALE er en gyldig, kortere kjede, og en omskriving med riktig omregnede hasher oppdages ikke uten et eksternt sjekkpunkt", async () => {
    const tail = await tamper(`DELETE FROM capability_registry_transitions ${T} AND seq = (SELECT max(seq) FROM capability_registry_transitions ${T})`);
    expect(tail).toEqual({ sql: null, ts: null });
  });

  it("verify kjørt som runtime-rollen krever riktig tenant-kontekst (ingen vakuøs «intakt» fra en filtrert, tom mengde)", async () => {
    const app = await db.connect("app");
    try {
      await app.query("BEGIN");
      await app.query("SELECT set_config('jarvis.tenant_id', $1, true)", [CHAIN_TENANT]);
      expect((await app.query("SELECT capability_registry_verify($1) AS broken", [CHAIN_TENANT])).rows[0]).toEqual({ broken: null });
      const wrong = await tryQuery(app, "SELECT capability_registry_verify($1)", ["ev18-bs-f"]);
      expect(wrong?.message).toMatch(/capability_registry:tenant_context_mismatch/);
      await app.query("ROLLBACK");
      await app.query("BEGIN");
      const none = await tryQuery(app, "SELECT capability_registry_verify($1)", [CHAIN_TENANT]);
      expect(none?.message).toMatch(/capability_registry:tenant_context_mismatch/);
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
  });
});

describe("(6) samtidighet: advisory-lås per tenant gir en entydig kjede uten hull", () => {
  it("to samtidige innsettinger i samme tenant serialiseres (den andre venter), seq blir sammenhengende, og kjeden verifiseres", async () => {
    const tenant = "ev18-bs-g";
    const a = newId();
    const b = newId();
    const setup = await db.connect("app");
    try {
      await inTenantTx(setup, tenant, async () => {
        await createRaw(setup, tenant, { id: a, slug: "conc.a", target: "DISCOVERED" });
        await createRaw(setup, tenant, { id: b, slug: "conc.b", target: "DISCOVERED" });
      });
    } finally {
      await setup.end();
    }
    const c1 = await db.connect("app");
    const c2 = await db.connect("app");
    try {
      await c1.query("BEGIN");
      await c1.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      expect(await insertTransitionRaw(c1, tenant, { id: a, version: "1.0.0", from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run") })).toBeNull();
      await c2.query("BEGIN");
      await c2.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      let second: DbFailure | null | "pending" = "pending";
      const secondDone = insertTransitionRaw(c2, tenant, { id: b, version: "1.0.0", from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run") }).then((r) => {
        second = r;
        return r;
      });
      // den andre er blokkert på advisory-låsen så lenge den første ikke har committet
      for (let i = 0; i < 20 && second === "pending"; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(second).toBe("pending");
      const waiting = await db.adminPool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
      expect((waiting.rows[0] as { n: number }).n).toBe(1);
      await c1.query("COMMIT");
      expect(await secondDone).toBeNull();
      await c2.query("COMMIT");
    } finally {
      await c1.query("ROLLBACK").catch(() => undefined);
      await c2.query("ROLLBACK").catch(() => undefined);
      await c1.end();
      await c2.end();
    }
    const rows = await exportChainRaw(db.adminPool, tenant);
    expect(rows.map((r) => r.seq)).toEqual(["1", "2", "3", "4"]);
    expect(verifyCapabilityChain(tenant, rows).ok).toBe(true);
    expect((await db.adminPool.query("SELECT capability_registry_verify($1) AS broken", [tenant])).rows[0]).toEqual({ broken: null });
  });

  it("en tilbakerullet innsetting forbruker ikke et seq-nummer (ingen hull): neste rad får samme nummer", async () => {
    const tenant = "ev18-bs-g";
    const x = newId();
    const app = await db.connect("app");
    try {
      await inTenantTx(app, tenant, async () => {
        await createRaw(app, tenant, { id: x, slug: "conc.rollback", target: "DISCOVERED" });
      });
      const before = ((await db.adminPool.query("SELECT max(seq)::text AS m FROM capability_registry_transitions WHERE tenant_id = $1", [tenant])).rows[0] as { m: string }).m;
      await app.query("BEGIN");
      await app.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      expect(await insertTransitionRaw(app, tenant, { id: x, version: "1.0.0", from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run") })).toBeNull();
      await app.query("ROLLBACK");
      await inTenantTx(app, tenant, async () => {
        expect(await insertTransitionRaw(app, tenant, { id: x, version: "1.0.0", from: "DISCOVERED", to: "SANDBOX", actor: "discovery", evidence: evidenceOf("sandbox_run") })).toBeNull();
      });
      const after = ((await db.adminPool.query("SELECT max(seq)::text AS m FROM capability_registry_transitions WHERE tenant_id = $1", [tenant])).rows[0] as { m: string }).m;
      expect(Number(after)).toBe(Number(before) + 1);
    } finally {
      await app.end();
    }
  });
});
