import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SWEEP_REGISTRY } from "@jarvis/core";
import { LocalHashEmbedding, OpenAiEmbedding, runMemoryReembedSweepForAllTenants, type EmbeddingProvider } from "@jarvis/memory";
import { runVisionMaintenanceSweepForAllTenants, type VisionMaintenanceDeps, type VisionMaintenanceSummary } from "@jarvis/vision";
import { buildVisionRuntime } from "../src/vision-runtime.ts";
import { readRepoFile } from "./support/org-runtime-ast.ts";
import { fakeTenantPool, untouchablePool } from "./support/wpmc9-tenant-pool.ts";

/**
 * WP-MC9 del a, fiksrunde 1 (F3): BEVISET bak omklassifiseringen av `memory-reembed-sweep` og `vision-maintenance-sweep` fra `uses_model: true` til `false`. En bevisst omklassifisering, IKKE en svekket vakt:
 * `uses_model` betyr MODELLEGRESS (innhold sendes til en modell/LLM). En embedding er ikke det så lenge den er LOKAL-KUN, og det er det koden håndhever på begge veiene som er lest (ikke kjørt mot en ekte leverandør):
 *  (a) `runMemoryReembedSweepForAllTenants` kaller `assertLocalEmbedding(provider)` som FØRSTE setning: en sky-leverandør stoppes før noen tenant er rørt og før noe leverandørkall;
 *  (b) den LETTE vision-kjøringen (`lightMaintenance`, hvert 15. minutt) rører aldri embedding, inventar eller bilde-retensjon (bare gravsteiner, pending-bilder og utløp av opptaksforespørsler), mens den FULLE gjør det;
 *  (c) kjøretiden (`apps/api/src/vision-runtime.ts`) velger riktig variant: lett = `{ light: true }`, full = ingen valg.
 * `VisionEmbeddingService` er lokal-kun i konstruktøren (`g3-pipeline`), og kjøretiden slår av vektorene ved et ikke-lokalt endepunkt eller en sky-leverandør (`wpg3-vision-runtime`): ikke gjentatt her.
 * NOT VERIFIED: lokalitet er leverandørens deklarerte egenskap pluss eierens oppsett; endepunktets privathet kontrolleres ved oppstart kun med `JARVIS_LOCAL_MODEL_URL_GUARD=on` (standard av).
 */
const fake = <T>(partial: object): T => partial as unknown as T;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("F3 (a): memory-reembed-sweep er lokal-kun, og assertLocalEmbedding er FØRSTE setning", () => {
  let providerCalls: string[] = [];
  const provider = (locality: unknown): EmbeddingProvider => ({
    model: "fixture-embed", dim: 3, locality: locality as EmbeddingProvider["locality"], minSimilarity: 0.5,
    embed: async () => {
      providerCalls.push("embed");
      return [0, 0, 0];
    },
    embedBatch: async (texts: string[]) => {
      providerCalls.push("embedBatch");
      return texts.map(() => [0, 0, 0]);
    }
  });

  beforeEach(() => {
    providerCalls = [];
  });

  it.each(["cloud", "remote", "LOCAL", "", undefined, null])("en leverandør med locality %j stoppes med memory_embedding_must_be_local, uten at poolen røres og uten leverandørkall", async (locality) => {
    const { pool, touched } = untouchablePool();
    await expect(runMemoryReembedSweepForAllTenants(pool, provider(locality))).rejects.toThrow("memory_embedding_must_be_local");
    expect(touched).toEqual([]);
    expect(providerCalls).toEqual([]);
  });

  it("den ekte sky-adapteren (OpenAiEmbedding) stoppes på samme måte: ingen tenant leses, ingen nettverkskall", async () => {
    const { pool, touched } = untouchablePool();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(runMemoryReembedSweepForAllTenants(pool, new OpenAiEmbedding("plassholder-aldri-brukt"))).rejects.toThrow(/^memory_embedding_must_be_local: .+ er cloud$/);
    expect(touched).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("kontroll (så avvisningen ikke er tom): en lokal leverandør slipper gjennom og sveipet leser tenantkatalogen og romlistingen", async () => {
    for (const local of [provider("local"), new LocalHashEmbedding()]) {
      const f = fakeTenantPool();
      const summary = await runMemoryReembedSweepForAllTenants(f.pool, local);
      expect(f.listed).toEqual(["t-a", "t-b"]);
      expect(summary).toEqual({ embeddedByTenant: {}, failed: [], truncated: false });
    }
    expect(providerCalls).toEqual([]);
  });
});

describe("F3 (b): vision-maintenance-sweep, lett kjøring mot full kjøring", () => {
  const SPACES = ["home", "personal"] as const;

  function spies(): { calls: string[]; deps: VisionMaintenanceDeps } {
    const calls: string[] = [];
    const note = (name: string) => (tenant: string, space: string): void => void calls.push(`${name}:${tenant}:${space}`);
    const deps: VisionMaintenanceDeps = {
      snapshots: fake({
        purgeExpiredSnapshots: async (t: string, s: string) => (note("purgeExpiredSnapshots")(t, s), 0),
        reapPending: async (t: string, s: string) => (note("reapPending")(t, s), 0),
        reapTombstones: async (t: string, s: string) => (note("reapTombstones")(t, s), { deleted: 0, failed: 0, stuck: 0 }),
        purgeStaleTempFiles: async () => (calls.push("purgeStaleTempFiles"), { removed: 0, failed: 0 })
      }),
      inventory: fake({ purgeExpired: async (t: string, s: string) => (note("purgeExpired")(t, s), 0) }),
      captures: fake({ maintain: async (t: string, s: string) => (note("maintain")(t, s), { expired: 0, deleted: 0 }) }),
      embeddings: fake({ backfillMissing: async (t: string, s: string) => (note("backfillMissing")(t, s), { embedded: 0 }) })
    };
    return { calls, deps };
  }

  const perSpace = (names: readonly string[]): string[] => names.flatMap((name) => ["t-a", "t-b"].flatMap((tenant) => SPACES.map((space) => `${name}:${tenant}:${space}`)));

  it("den LETTE kjøringen gjør kun gravsteiner, pending-bilder og utløp av opptaksforespørsler: ingen vektorfylling, ingen inventar- eller bilde-retensjon, ingen rydding av skriverester", async () => {
    const { calls, deps } = spies();
    const summary = await runVisionMaintenanceSweepForAllTenants(fakeTenantPool({ spaces: () => SPACES }).pool, deps, { light: true });
    expect([...calls].sort()).toEqual(perSpace(["maintain", "reapPending", "reapTombstones"]).sort());
    for (const forbidden of ["backfillMissing", "purgeExpired:", "purgeExpiredSnapshots", "purgeStaleTempFiles"]) expect(calls.filter((c) => c.startsWith(forbidden)), forbidden).toEqual([]);
    expect(summary).toMatchObject({ spaces: 4, vectors_backfilled: 0, inventory_purged: 0, snapshots_purged: 0, failed: [] });
  });

  it("kontroll: den FULLE kjøringen fyller vektorer for hvert (tenant, space), rydder inventar og utløpte bilder, og rydder skriverester ÉN gang etter løkka", async () => {
    const { calls, deps } = spies();
    const summary = await runVisionMaintenanceSweepForAllTenants(fakeTenantPool({ spaces: () => SPACES }).pool, deps);
    expect([...calls].sort()).toEqual([...perSpace(["backfillMissing", "maintain", "purgeExpired", "purgeExpiredSnapshots", "reapPending", "reapTombstones"]), "purgeStaleTempFiles"].sort());
    expect(summary).toMatchObject({ spaces: 4, failed: [] });
  });

  it("uten en embedding-tjeneste (sky-leverandør eller ikke-lokalt endepunkt gir `embeddings: undefined`) kjører full kjøring uten vektorfylling og uten feil", async () => {
    const { calls, deps } = spies();
    const summary = await runVisionMaintenanceSweepForAllTenants(fakeTenantPool({ spaces: () => SPACES }).pool, { ...deps, embeddings: undefined });
    expect(calls.filter((c) => c.startsWith("backfillMissing"))).toEqual([]);
    expect(calls.filter((c) => c.startsWith("purgeExpired:"))).toHaveLength(4);
    expect(summary).toMatchObject({ spaces: 4, vectors_backfilled: 0, failed: [] });
  });
});

describe("F3 (c): kjøretiden velger riktig variant", () => {
  const emptySummary = (): VisionMaintenanceSummary => ({
    spaces: 0, snapshots_purged: 0, pending_reaped: 0, tombstones_deleted: 0, tombstones_failed: 0, tombstones_stuck: 0, temp_files_purged: 0, temp_files_truncated: false,
    inventory_purged: 0, captures_expired: 0, captures_deleted: 0, vectors_backfilled: 0, failed: []
  });

  it("lightMaintenance() kjører sveipet med { light: true }, fullMaintenance() uten valg; begge med de samme tjenestene (inkludert embedding-tjenesten)", async () => {
    const seen: Array<{ options: { light?: boolean } | undefined; embeddings: boolean }> = [];
    const runtime = buildVisionRuntime({
      pool: fakeTenantPool().pool,
      env: { JARVIS_VISION_ENABLED: "on" } as NodeJS.ProcessEnv,
      vision: fake({}),
      gateway: fake({ complete: async () => { throw new Error("gateway_skal_ikke_brukes"); } }),
      memoryEmbedding: new LocalHashEmbedding(),
      devices: { approverFor: async () => undefined },
      ownerTenantId: "t-a",
      secrets: { get: async () => null },
      ownerControls: { killSwitch: { isActiveDurable: async () => false }, controls: { isFrozenDurable: async () => false, isRevokedDurable: async () => false } },
      maintenance: {
        sweep: async (_pool, deps, options) => {
          seen.push({ options, embeddings: deps.embeddings !== undefined });
          return emptySummary();
        }
      }
    });
    if (runtime === null) throw new Error("runtime_null");
    try {
      await runtime.lightMaintenance();
      await runtime.fullMaintenance();
    } finally {
      runtime.stop();
    }
    expect(seen).toEqual([{ options: { light: true }, embeddings: true }, { options: undefined, embeddings: true }]);
  });
});

describe("F3 (d): begrunnelsene i registeret peker på kodestedene de påstår", () => {
  it("de to omklassifiserte sveipene er `uses_model: false` og sier hvorfor; memory-retention (LLM-kall) og situation-sweep (modellassistanse) er fortsatt `uses_model: true`", () => {
    for (const name of ["memory-reembed-sweep", "vision-maintenance-sweep"] as const) {
      const row = SWEEP_REGISTRY.get(name);
      expect(row?.uses_model, name).toBe(false);
      expect(row?.reason, name).toContain("assertLocalEmbedding");
      expect(row?.reason, name).toContain("fiksrunde 1");
    }
    expect(SWEEP_REGISTRY.get("vision-maintenance-sweep")?.reason).toContain("vision_embeddings_disabled");
    expect(SWEEP_REGISTRY.get("memory-retention-sweep")?.uses_model).toBe(true);
    expect(SWEEP_REGISTRY.get("memory-retention-sweep")?.reason).toContain("generateDaily");
    expect(SWEEP_REGISTRY.get("situation-sweep")?.uses_model).toBe(true);
  });

  it("kodestedene finnes: assertLocalEmbedding avviser alt annet enn locality local, og kjøretiden logger vision_embeddings_disabled når vektorene slås av", () => {
    const embedding = readRepoFile("modules/memory/src/embedding.ts");
    expect(embedding).toContain("export function assertLocalEmbedding(");
    expect(embedding).toContain('provider.locality !== "local"');
    expect(readRepoFile("apps/api/src/vision-runtime.ts")).toContain("vision_embeddings_disabled");
    expect(readRepoFile("modules/vision/src/embeddings.ts")).toContain("assertLocalEmbedding(");
  });
});
