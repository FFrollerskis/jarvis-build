import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inRegistryTx } from "../src/store.ts";
import { draftPack, companyScope, privateScope, sha } from "./support/fixtures.ts";
import { P_A, P_B, T_A, T_B, registerOk, startHarness, type Harness } from "./support/harness.ts";
import { asApp, insertDossier, insertRecall, insertUsage, uid, type Space, type VersionRef } from "./support/seed.ts";

/**
 * WP-EX0b: NEGATIV ORGANISASJONSMATRISE (org A mot org B) for ALLE åtte tabeller, som `jarvis_app` mot ekte Postgres, i begge retninger og langs TO akser: tenant (A/B) og minnerom (`business`/`personal` i riktig tenant). Hver tenant har en forretningspakke
 * (selskapsscope) og en privat pakke, og hver versjon har rader i alle åtte tabeller. Uten kontekst skal ingenting synes, og et angrep (insert, delete) mot den andre tenanten eller det andre rommet skal verken lykkes eller etterlate rader.
 * MC8a-matrisen (modules/core) beviser den samme tenant-isolasjonen på en fixture-DB uten constraints; denne testen beviser den mot de ekte constraintene og triggerne, og legger til romaksen som matrisen ikke har.
 */
const TABLES = ["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_recall_events", "expert_usage_events", "expert_version_transitions"] as const;
type Table = (typeof TABLES)[number];
const PER_VERSION: Readonly<Record<Table, number>> = { experts: 1, expert_versions: 1, expert_claims: 3, expert_sources: 2, expert_evals: 1, expert_recall_events: 1, expert_usage_events: 1, expert_version_transitions: 1 };
const GUARDED: ReadonlySet<Table> = new Set<Table>(["expert_versions", "expert_version_transitions"]);

let h: Harness;
const seeded: Record<string, { business: VersionRef; personal: VersionRef }> = {};

beforeAll(async () => {
  h = await startHarness("ex0b-isolation");
  for (const [tenant, person] of [[T_A, P_A], [T_B, P_B]] as const) {
    const business = await registerOk(h, tenant, draftPack({ expert_id: uid("iso-biz"), scope: companyScope(tenant), variant: tenant }), { person_id: person });
    const personal = await registerOk(h, tenant, draftPack({ expert_id: uid("iso-prv"), scope: privateScope(person, tenant), variant: tenant }), { person_id: person });
    const refs = {
      business: { tenant, expert_id: business.plan.expert_id, version_id: business.plan.version_id, space: "business" as Space },
      personal: { tenant, expert_id: personal.plan.expert_id, version_id: personal.plan.version_id, space: "personal" as Space }
    };
    for (const ref of [refs.business, refs.personal]) {
      await asApp(h.db, tenant, async (c) => {
        await insertDossier(c, ref);
        await insertRecall(c, ref);
        await insertUsage(c, ref);
      });
    }
    seeded[tenant] = refs;
  }
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

interface Group {
  readonly tenant_id: string;
  readonly memory_space_id: string;
  readonly n: number;
}

async function groups(table: Table, tenant: string | null, spaces: readonly string[] | null): Promise<Group[]> {
  return asApp(h.db, tenant, async (c) => (await c.query<Group>(`SELECT tenant_id, memory_space_id, count(*)::int AS n FROM ${table} GROUP BY 1, 2 ORDER BY 1, 2`)).rows, spaces);
}

const expectedFor = (table: Table, tenant: string, spaces: readonly Space[] = ["business", "personal"]): Group[] => spaces.map((s) => ({ tenant_id: tenant, memory_space_id: s, n: PER_VERSION[table] })).sort((a, b) => (a.memory_space_id < b.memory_space_id ? -1 : 1));

describe("fixturen er ikke vakuøs: alle åtte tabeller har rader i begge tenanter og begge rom (sett som administrator)", () => {
  it.each(TABLES)("%s", async (table) => {
    const r = await h.db.adminPool.query<Group>(`SELECT tenant_id, memory_space_id, count(*)::int AS n FROM ${table} WHERE tenant_id IN ($1, $2) GROUP BY 1, 2 ORDER BY 1, 2`, [T_A, T_B]);
    expect(r.rows).toEqual([...expectedFor(table, T_A), ...expectedFor(table, T_B)]);
  });
});

describe("lesing: hver tenant ser kun sine egne rader (begge retninger), også ufiltrert", () => {
  it.each(TABLES)("%s", async (table) => {
    expect(await groups(table, T_A, ["personal", "business"])).toEqual(expectedFor(table, T_A));
    expect(await groups(table, T_B, ["personal", "business"])).toEqual(expectedFor(table, T_B));
  });
});

describe("minnerom-aksen: riktig tenant, feil rom", () => {
  it.each(TABLES)("%s: med kun `business` i konteksten ses ingen privat rad, med kun `personal` ingen forretningsrad", async (table) => {
    for (const tenant of [T_A, T_B]) {
      expect(await groups(table, tenant, ["business"]), `${tenant} business`).toEqual(expectedFor(table, tenant, ["business"]));
      expect(await groups(table, tenant, ["personal"]), `${tenant} personal`).toEqual(expectedFor(table, tenant, ["personal"]));
    }
  });

  it.each(TABLES)("%s: et rom som ikke er `business`/`personal` (eller et ikke-satt rom) gir ingen rader (fail closed)", async (table) => {
    expect(await groups(table, T_A, ["health"])).toEqual([]);
    expect(await groups(table, T_A, null)).toEqual([]);
    const empty = await asApp(h.db, T_A, async (c) => {
      await c.query("SELECT set_config('jarvis.memory_spaces', '', true)");
      return (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0] as { n: number };
    }, null);
    expect(empty.n).toBe(0);
  });
});

describe("romkonteksten som tjenestens transaksjon setter er nøyaktig de rommene som er bedt om (minste privilegium)", () => {
  const contextOf = (tenant: string, requested: readonly Space[]): Promise<{ tenant: string | undefined; spaces: string | undefined }> =>
    inRegistryTx(h.db.appPool, tenant, requested, async (c) => {
      const r = await c.query<{ tenant: string | null; spaces: string | null }>("SELECT current_setting('jarvis.tenant_id', true) AS tenant, current_setting('jarvis.memory_spaces', true) AS spaces");
      return { tenant: r.rows[0]?.tenant ?? undefined, spaces: r.rows[0]?.spaces ?? undefined };
    });

  it("ett rom i konteksten gir bare det rommet, begge gir begge, og tenanten er den som ble bedt om", async () => {
    expect(await contextOf(T_A, ["business"])).toEqual({ tenant: T_A, spaces: "business" });
    expect(await contextOf(T_B, ["personal"])).toEqual({ tenant: T_B, spaces: "personal" });
    const both = await contextOf(T_A, ["personal", "business"]);
    expect(both.tenant).toBe(T_A);
    expect(both.spaces?.split(",").sort()).toEqual(["business", "personal"]);
  });
});

describe("uten tenant-kontekst ses ingenting", () => {
  it.each(TABLES)("%s", async (table) => {
    expect(await groups(table, null, ["personal", "business"])).toEqual([]);
    const blank = await asApp(h.db, null, async (c) => {
      await c.query("SELECT set_config('jarvis.tenant_id', '', true)");
      await c.query("SELECT set_config('jarvis.memory_spaces', 'personal,business', true)");
      return (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0] as { n: number };
    }, null);
    expect(blank.n).toBe(0);
  });
});

/** Rå INSERT mot hver tabell for en gitt (tenant, rom, versjon): kun nok til at raden er gyldig bortsett fra eierskapet. */
async function attackInsert(table: Table, c: import("pg").ClientBase, attackTenant: string, attackSpace: Space, victim: VersionRef): Promise<void> {
  const ref: VersionRef = { tenant: attackTenant, expert_id: victim.expert_id, version_id: victim.version_id, space: attackSpace };
  switch (table) {
    case "experts":
      await c.query(
        `INSERT INTO experts (tenant_id, expert_id, memory_space_id, domain, jurisdictions, scope_kind, acquisition_mode, actor_ref, source) VALUES ($1, $2, $3, 'saas_pricing', '{GLOBAL}', 'global', 'manual_curated', 'user:person-a', 'test')`,
        [attackTenant, uid("atk-expert"), attackSpace]
      );
      return;
    case "expert_versions":
      await c.query(
        `INSERT INTO expert_versions (tenant_id, version_id, expert_id, memory_space_id, canonical_json, pack_schema_version, risk_class, freshness_window_days, claim_count, source_count, compile_report_digest, actor_ref, source)
         VALUES ($1, $2, $3, $4, '{}', 'expert-pack/1', 'low', 180, 1, 0, $5, 'user:person-a', 'test')`,
        [attackTenant, `exv1_${sha(uid("atk-version"))}`, victim.expert_id, attackSpace, sha("report")]
      );
      return;
    case "expert_claims":
      await c.query(
        `INSERT INTO expert_claims (tenant_id, version_id, claim_id, expert_id, memory_space_id, claim_kind, statement_sha256, as_of, evidence_scope, evidence_refs, derived_from, actor_ref, source)
         VALUES ($1, $2, $3, $4, $5, 'fact', $6, '2026-01-01', 'global', '{}', '{}', 'user:person-a', 'test')`,
        [attackTenant, victim.version_id, uid("atk-claim"), victim.expert_id, attackSpace, sha("claim")]
      );
      return;
    case "expert_sources":
      await c.query(
        `INSERT INTO expert_sources (tenant_id, version_id, source_id, expert_id, memory_space_id, source_kind, primacy, evidence_class, checksum_sha256, rights_export, rights_redistribution, actor_ref, source)
         VALUES ($1, $2, $3, $4, $5, 'official_primary', 'primary', 'public_shareable', $6, 'granted', 'unrestricted', 'user:person-a', 'test')`,
        [attackTenant, victim.version_id, uid("atk-source"), victim.expert_id, attackSpace, sha("source")]
      );
      return;
    case "expert_evals":
      await insertDossier(c, ref);
      return;
    case "expert_recall_events":
      await insertRecall(c, ref);
      return;
    case "expert_usage_events":
      await insertUsage(c, ref);
      return;
    case "expert_version_transitions":
      await c.query(
        `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, freshness_outcome, actor_ref, source, idempotency_key) VALUES ($1, $2, $3, $4, 'freshness_checked', 'verified', 'user:person-a', 'test', $5)`,
        [attackTenant, victim.expert_id, victim.version_id, attackSpace, uid("atk-key")]
      );
      return;
  }
}

async function attempt(tenant: string, spaces: readonly string[], table: Table, attackTenant: string, attackSpace: Space, victim: VersionRef): Promise<{ code: string | undefined; message: string } | null> {
  return asApp(h.db, tenant, async (c) => {
    await c.query("SAVEPOINT atk");
    try {
      await attackInsert(table, c, attackTenant, attackSpace, victim);
      await c.query("RELEASE SAVEPOINT atk");
      return null;
    } catch (e) {
      await c.query("ROLLBACK TO SAVEPOINT atk");
      const err = e as { code?: string; message: string };
      return { code: err.code, message: err.message };
    }
  }, spaces);
}

const total = async (table: Table): Promise<number> => Number((await h.db.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n);

describe("angrep: insert i en annen tenant eller et annet rom avvises og etterlater ingen rad", () => {
  it.each(TABLES)("%s: A skriver som B, og A skriver i et rom utenfor konteksten", async (table) => {
    const before = await total(table);
    const asOtherTenant = await attempt(T_A, ["personal", "business"], table, T_B, "business", seeded[T_A]!.business);
    expect(asOtherTenant, "tenant-angrep").not.toBeNull();
    const asOtherSpace = await attempt(T_A, ["business"], table, T_A, "personal", seeded[T_A]!.personal);
    expect(asOtherSpace, "rom-angrep").not.toBeNull();
    if (!GUARDED.has(table)) {
      // tabeller uten BEFORE INSERT-trigger når RLS WITH CHECK først: avvisningen er RLS, ikke en tilfeldig feil
      expect(asOtherTenant?.code).toBe("42501");
      expect(asOtherTenant?.message).toMatch(/row-level security/);
      expect(asOtherSpace?.code).toBe("42501");
      expect(asOtherSpace?.message).toMatch(/row-level security/);
    }
    expect(await total(table)).toBe(before);
  });

  it.each(TABLES)("%s: B skriver som A (andre retning)", async (table) => {
    const before = await total(table);
    const r = await attempt(T_B, ["personal", "business"], table, T_A, "business", seeded[T_B]!.business);
    expect(r).not.toBeNull();
    if (!GUARDED.has(table)) expect(r?.code).toBe("42501");
    expect(await total(table)).toBe(before);
  });

  it("kontroll: en gyldig innsetting i egen tenant og eget rom lykkes (angrepene feiler ikke fordi malen er ugyldig)", async () => {
    const before = await total("expert_usage_events");
    expect(await attempt(T_A, ["personal", "business"], "expert_usage_events", T_A, "business", seeded[T_A]!.business)).toBeNull();
    expect(await total("expert_usage_events")).toBe(before + 1);
  });

  it("andre rom enn `business`/`personal` kan ikke lagres selv om de står i konteksten (CHECK)", async () => {
    const r = await asApp(h.db, T_A, async (c) => {
      await c.query("SAVEPOINT s");
      try {
        await c.query(
          `INSERT INTO experts (tenant_id, expert_id, memory_space_id, domain, jurisdictions, scope_kind, acquisition_mode, actor_ref, source) VALUES ($1, $2, 'health', 'saas_pricing', '{GLOBAL}', 'global', 'manual_curated', 'user:person-a', 'test')`,
          [T_A, uid("health")]
        );
        return null;
      } catch (e) {
        await c.query("ROLLBACK TO SAVEPOINT s");
        return (e as { code?: string }).code;
      }
    }, ["health"]);
    expect(r).toBe("23514");
  });

  it("fremmednøklene er sammensatte med tenanten: en rad i tenant A kan ikke peke på tenant Bs versjon (som administrator, uten RLS)", async () => {
    const admin = await h.db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SAVEPOINT s");
      const victim = seeded[T_B]!.business;
      let code: string | undefined;
      try {
        await admin.query(
          `INSERT INTO expert_usage_events (tenant_id, event_id, expert_id, version_id, memory_space_id, kind, action_class, binding, risk_class, occurred_at, audit_ref, actor_ref, source)
           VALUES ($1, $2, $3, $4, 'business', 'output', NULL, false, 'low', '2026-11-26T12:00:00.000Z', 'audit-x', 'service:system', 'test')`,
          [T_A, uid("cross-fk"), victim.expert_id, victim.version_id]
        );
        await admin.query("SET CONSTRAINTS ALL IMMEDIATE");
      } catch (e) {
        code = (e as { code?: string }).code;
      }
      await admin.query("ROLLBACK");
      expect(code).toBe("23503");
    } finally {
      await admin.end();
    }
  });
});

describe("angrep: DELETE mot den andre tenanten eller det andre rommet rammer ingen rader (selv med erasure-flagget)", () => {
  it.each(TABLES)("%s", async (table) => {
    const before = await total(table);
    const other = await asApp(h.db, T_A, async (c) => {
      await c.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      return (await c.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T_B])).rowCount;
    });
    expect(other).toBe(0);
    const otherSpace = await asApp(h.db, T_A, async (c) => {
      await c.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      return (await c.query(`DELETE FROM ${table} WHERE memory_space_id = 'personal'`)).rowCount;
    }, ["business"]);
    expect(otherSpace).toBe(0);
    expect(await total(table)).toBe(before);
  });
});
