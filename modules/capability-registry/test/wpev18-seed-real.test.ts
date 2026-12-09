import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CAPABILITY_E_CLASSES, CAPABILITY_MEMORY_SPACES, CAPABILITY_MODEL_FLAGS, CAPABILITY_SLUG_FORMAT, CAPABILITY_TOOL_ACTION_FORMAT, CAPABILITY_TOOL_EFFECTS, CAPABILITY_TOOL_ID_FORMAT, CAPABILITY_TOOL_NETWORKS,
  CAPABILITY_TOOL_SENSITIVITIES, CatalogEntrySchema, MemorySpaceSchema
} from "@jarvis/contracts";
import { DEFAULT_PROFILES } from "@jarvis/model-gateway";
import { EvChangeClassSchema } from "@jarvis/self-modification";
import { MIN_RISK_BY_EFFECT, OWNER_ONLY_NAMESPACES } from "@jarvis/tool-gateway";
import { detectDrift } from "../src/drift.ts";
import { computeRiskClass, E3_TOOL_NAMESPACES, EFFECT_MIN_RISK, minimumActivationClass, resolveRegistrationClasses, riskRank, type ToolFacts } from "../src/risk.ts";
import { grandfatheredCapabilityId, parseSkillSpec } from "../src/skill.ts";
import { seedTenants, startRegistryDb } from "./support/db.ts";
import { DISCOVERY, expectReason, key, makeCtx, specInput, type Ctx } from "./support/harness.ts";
import { RealCatalog, realCatalogEntries, realCatalogGaps, realToolManifest } from "./support/real-catalog.ts";

/**
 * WP-EV18 K8: fixturen leser de EKTE registrene (verktøymanifestet bygd av `productionConnectorDefinitions()`, `CONNECTOR_REGISTRY` og de håndskrevne SDK-manifestene) og beviser at antallet stemmer, at ordforrådet er i
 * paritet med registerets, at hver ekte oppføring er en gyldig skill, og at en seeding av hele katalogen gir nøyaktig én grandfathered skill per handling med klassen utledet av faktaene. Modulen (`src/`) importerer
 * ingen av registrene: adapteren ligger i `test/support/real-catalog.ts`.
 */
const entries = realCatalogEntries();
const key2 = (e: { tool_id: string; action: string }): string => `${e.tool_id}.${e.action}`;
const facts = (e: (typeof entries)[number]): ToolFacts => ({ tool_id: e.tool_id, action: e.action, risk: e.risk, effect: e.effect, network: e.network, sensitivity: e.sensitivity, step_up_required: e.step_up_required });

describe("ordforrådet er i paritet med de ekte registrene", () => {
  it("effekt -> minste risiko er identisk med verktøymanifestets MIN_RISK_BY_EFFECT", () => {
    expect(EFFECT_MIN_RISK).toEqual(MIN_RISK_BY_EFFECT);
    expect(Object.keys(EFFECT_MIN_RISK).sort()).toEqual([...CAPABILITY_TOOL_EFFECTS].sort());
  });

  it("E-klassene er identiske med EV-0-konstitusjonens (`EvChangeClassSchema`)", () => {
    expect([...CAPABILITY_E_CLASSES]).toEqual(EvChangeClassSchema.options);
  });

  it("minnerommene er identiske med `MemorySpaceSchema`", () => {
    expect([...CAPABILITY_MEMORY_SPACES].sort()).toEqual([...MemorySpaceSchema.options].sort());
  });

  it("modellkravene dekker alle capability-flaggene i modellprofilene (og hvert flagg brukes av en profil)", () => {
    const used = new Set(DEFAULT_PROFILES.flatMap((p) => p.capabilities));
    for (const flag of used) expect(CAPABILITY_MODEL_FLAGS).toContain(flag);
    for (const flag of CAPABILITY_MODEL_FLAGS) expect(used.has(flag)).toBe(true);
  });

  it("effekt, nettverksmål og sensitivitet i hver ekte oppføring ligger i registerets ordforråd", () => {
    for (const e of realToolManifest().values()) {
      expect(CAPABILITY_TOOL_EFFECTS).toContain(e.effect);
      expect(CAPABILITY_TOOL_NETWORKS).toContain(e.network);
      expect(CAPABILITY_TOOL_SENSITIVITIES).toContain(e.sensitivity);
    }
  });
});

describe("hver ekte oppføring er en gyldig skill-referanse", () => {
  it("antallet i katalogen er antallet i verktøymanifestet, og det er mer enn et titalls", () => {
    expect(entries.length).toBe(realToolManifest().size);
    expect(entries.length).toBeGreaterThan(50);
  });

  it("alle oppføringer er gyldige, med gyldig tool_id, handling og slug, og slug er unik", () => {
    const slugs = new Set<string>();
    for (const e of entries) {
      expect(CatalogEntrySchema.safeParse(e).success).toBe(true);
      expect(e.tool_id).toMatch(CAPABILITY_TOOL_ID_FORMAT);
      expect(e.action).toMatch(CAPABILITY_TOOL_ACTION_FORMAT);
      expect(key2(e)).toMatch(CAPABILITY_SLUG_FORMAT);
      expect(slugs.has(key2(e))).toBe(false);
      slugs.add(key2(e));
    }
    expect(slugs.size).toBe(entries.length);
  });

  it("registeret senker aldri manifestets deklarerte risiko (monotont), og klassen for hver oppføring er stabil", () => {
    for (const e of entries) {
      const computed = computeRiskClass([facts(e)]);
      expect(riskRank(computed)).toBeGreaterThanOrEqual(riskRank(e.risk));
      expect(computeRiskClass([facts(e)])).toBe(computed);
    }
  });

  it("hvert E3-navnerom er et EIER-ENE navnerom i verktøymanifestet (aldri på en modellflate)", () => {
    for (const ns of E3_TOOL_NAMESPACES) expect(OWNER_ONLY_NAMESPACES.has(ns)).toBe(true);
  });

  it("E3 gjelder nøyaktig verktøyene i de lukkede authority-navnerommene (og ingen andre)", () => {
    const e3 = entries.filter((e) => minimumActivationClass([facts(e)]) === "E3").map(key2).sort();
    const byNamespace = entries.filter((e) => E3_TOOL_NAMESPACES.has(e.tool_id)).map(key2).sort();
    expect(e3).toEqual(byNamespace);
  });

  it("D-41-gap fra SDK-manifestene har en gyldig form og er DEFERRED/PARTIAL (aldri stille utelatt)", () => {
    const gaps = realCatalogGaps();
    for (const g of gaps) expect(["DEFERRED", "PARTIAL"]).toContain(g.status);
    expect(new Set(gaps.map((g) => g.connector_id)).size).toBeGreaterThan(0);
  });
});

describe("seeding av hele den ekte katalogen", () => {
  let ctx: Ctx;
  const TENANT = "real-tenant";
  beforeAll(async () => {
    const db = await startRegistryDb("ev18-real");
    ctx = makeCtx(db, entries, new RealCatalog());
    await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: "owner-1" }]);
  }, 120_000);
  afterAll(async () => {
    await ctx.db.stop();
  });

  it("gir nøyaktig én grandfathered, ACTIVE skill per handling, og gapene rapporteres", async () => {
    const report = await ctx.service.seedBaseline({ tenant_id: TENANT, source: "ev.test" });
    expect(report.entries).toBe(entries.length);
    expect(report.seeded_active).toBe(entries.length);
    expect(report).toMatchObject({ sealed_before: false, registered_discovered: 0, already_present: 0, rejected: [] });
    expect(report.capability_gaps).toEqual(realCatalogGaps());
    const rows = await ctx.db.adminPool.query<{ slug: string; origin: string; state: string; activation_class: string; risk_class: string }>(
      `SELECT s.slug, s.origin, h.to_state AS state, v.activation_class, v.risk_class
         FROM capability_registry_skills s
         JOIN capability_registry_versions v ON v.tenant_id = s.tenant_id AND v.ev_capability_id = s.ev_capability_id
         JOIN LATERAL (SELECT t.to_state FROM capability_registry_transitions t WHERE t.tenant_id = v.tenant_id AND t.ev_capability_id = v.ev_capability_id AND t.version = v.version ORDER BY t.seq DESC LIMIT 1) h ON true
        WHERE s.tenant_id = $1`,
      [TENANT]
    );
    expect(rows.rowCount).toBe(entries.length);
    expect(new Set(rows.rows.map((r) => r.slug))).toEqual(new Set(entries.map(key2)));
    expect(rows.rows.every((r) => r.origin === "grandfathered" && r.state === "ACTIVE")).toBe(true);
    // klassen i databasen er nøyaktig den som utledes av faktaene (ingen kopi av en klassetabell)
    const bySlug = new Map(rows.rows.map((r) => [r.slug, r]));
    for (const e of entries) {
      const expected = resolveRegistrationClasses(parseSkillSpec({ tool_refs: [{ tool_id: e.tool_id, action: e.action }] }), [facts(e)], { allowE3: true });
      expect(bySlug.get(key2(e))).toMatchObject({ activation_class: expected.activation_class, risk_class: expected.risk_class });
    }
    const e3 = rows.rows.filter((r) => r.activation_class === "E3").map((r) => r.slug).sort();
    expect(e3).toEqual(entries.filter((e) => E3_TOOL_NAMESPACES.has(e.tool_id)).map(key2).sort());
    expect((await ctx.service.verifyChain(TENANT)).ok).toBe(true);
  }, 180_000);

  it("er idempotent: samme katalog en gang til gir ingen nye rader, og drift mot den samme katalogen er tom", async () => {
    const before = await ctx.reader.head(TENANT);
    const again = await ctx.service.seedBaseline({ tenant_id: TENANT, source: "ev.test" });
    expect(again).toMatchObject({ sealed_before: true, seeded_active: 0, registered_discovered: 0, already_present: entries.length });
    expect(await ctx.reader.head(TENANT)).toEqual(before);
    const drift = await detectDrift(ctx.reader, TENANT, new RealCatalog());
    expect(drift.findings).toEqual([]);
    expect(drift.checked_skills).toBe(entries.length);
  }, 180_000);

  it("hver E3-handling kan IKKE registreres på nytt som en ny skill (kun seedet baseline er E3)", async () => {
    const e3 = entries.filter((e) => E3_TOOL_NAMESPACES.has(e.tool_id));
    for (const e of e3.slice(0, 10)) {
      await expectReason(
        ctx.service.registerSkill({ tenant_id: TENANT, actor: DISCOVERY, source: "ev.test", idempotency_key: key("e3"), slug: `again.${e.tool_id}.${e.action}`.slice(0, 120), spec: specInput({ tool_refs: [{ tool_id: e.tool_id, action: e.action }] }), source_ref: "radar.e3" }),
        "e3_rejected"
      );
    }
  });

  it("en seedet E3-skill er frosset: kun eieren kan avvikle den", async () => {
    const e3 = entries.find((e) => E3_TOOL_NAMESPACES.has(e.tool_id));
    expect(e3).toBeDefined();
    const id = grandfatheredCapabilityId(key2(e3!));
    const view = await ctx.reader.get(TENANT, id);
    expect(view?.versions[0]?.activation_class).toBe("E3");
    const hash = view!.versions[0]!.head_hash;
    await expectReason(
      ctx.service.transition({ tenant_id: TENANT, actor: { kind: "release_pipeline", ref: "service:release-1" }, source: "ev.test", idempotency_key: key("f"), ev_capability_id: id, version: "1.0.0", to_state: "DEPRECATED", expected_prev_hash: hash, evidence: { kind: "deprecation", reason_code: "recalled" } }),
      "e3_frozen"
    );
  });
});
