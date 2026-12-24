import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOrgRuntimeInstalled } from "@jarvis/core";
import { runLocationRetentionSweepForAllTenants } from "@jarvis/location";
import { runVisionMaintenanceSweepForAllTenants, runVisionRetentionSweepForAllTenants } from "@jarvis/vision";
import {
  runMemoryProfileSweepForAllTenants, runMemoryReembedSweepForAllTenants, runMemoryResensitizeSweepForAllTenants, runMemoryRetentionSweepForAllTenants, type EmbeddingProvider
} from "@jarvis/memory";
import { fakeTenantPool } from "./support/wpmc9-tenant-pool.ts";

/**
 * WP-MC9 del a, fiksrunde 1 (F5b, review A LOW-2): de SYV hoppene `continue;` -> `return;`. Da sveipkroppen ble flyttet inn i `inOrgRuntime(name, tenantId, async () => { ... })` ble en `continue;` i per-tenant-løkka til en `return;` i lukkingen: «hopp til neste tenant»
 * er nå «forlat lukkingen». Det gjelder sju steder: location-retention, memory-profile, memory-reembed, memory-resensitize, memory-retention, vision-retention og vision-maintenance, alle på stedet der romlistingen (`listTenantMemorySpaces`) feiler for én tenant.
 * Uten `return;` faller flyten inn i den indre løkka med `spaces` ikke tilordnet (TypeError), og det som skulle vært ÉN bokført feil for den tenanten blir noe annet.
 *
 * Kontrakten (byte-identisk med oppførselen før MC9, og uavhengig av runtime): en romlistingsfeil for tenant A kaster ikke ut av sveipet, bokføres i sveipets EGEN feilkanal med `memory_space_id: "*"` og feilteksten (kappet til 200 tegn), og tenant B blir likevel behandlet
 * (romlistingen for B kjører). Ingen database: en ren pool-fake (`support/wpmc9-tenant-pool.ts`) som svarer på tenantkatalogen, `BEGIN`/`set_config`/`COMMIT` og romlistingen. Premisset (ingen installert runtime, så kroken er et rent gjennomløp) er selv sjekket.
 * Mutantene (`return;` fjernet i hver av de sju) er kjørt mot denne filen og alle drept (se fiksrunde-rapporten); `wpmc9-fanout` rører ikke denne banen (der lykkes alltid romlistingen).
 */
const fake = <T>(partial: object): T => partial as unknown as T;

const LISTING_ERROR = "simulert romlistingsfeil";
/** Romlistingen feiler for `t-a`; `t-b` har ingen rom (sveipet behandler da `t-b` uten flere tjenestekall). */
const listing = (): ReturnType<typeof fakeTenantPool> => fakeTenantPool({ tenants: ["t-a", "t-b"], spaces: (tenant) => (tenant === "t-a" ? new Error(LISTING_ERROR) : []) });
const FAILED_A = [{ tenant_id: "t-a", memory_space_id: "*", error: LISTING_ERROR }];

const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(String(args[0])));
});
afterEach(() => vi.restoreAllMocks());

describe("WP-MC9 hopp: romlistingen feiler for én tenant, sveipet fortsetter med neste (continue -> return er byte-identisk, fiksrunde 1 F5b)", () => {
  it("premisset: ingen runtime er installert, så de sju sveipene kjører gjennom rene gjennomløpskroker", () => {
    expect(isOrgRuntimeInstalled()).toBe(false);
  });

  it("location-retention-sweep", async () => {
    const f = listing();
    const result = await runLocationRetentionSweepForAllTenants(f.pool, fake({ purgeExpiredObservations: async () => 0 }));
    expect(f.listed).toEqual(["t-a", "t-b"]);
    expect(result).toEqual({ succeeded: 0, failed: FAILED_A });
  });

  it("memory-profile-sweep", async () => {
    const f = listing();
    const result = await runMemoryProfileSweepForAllTenants(f.pool);
    expect(f.listed).toEqual(["t-a", "t-b"]);
    expect(result.failed).toEqual(FAILED_A);
  });

  it("memory-reembed-sweep", async () => {
    const f = listing();
    const provider = fake<EmbeddingProvider>({ model: "probe-model", locality: "local", dim: 4, minSimilarity: 0.5, embed: async () => [0, 0, 0, 0] });
    const result = await runMemoryReembedSweepForAllTenants(f.pool, provider);
    expect(f.listed).toEqual(["t-a", "t-b"]);
    expect(result.failed).toEqual(FAILED_A);
  });

  it("memory-resensitize-sweep", async () => {
    const f = listing();
    const result = await runMemoryResensitizeSweepForAllTenants(f.pool, { mode: "report" });
    expect(f.listed).toEqual(["t-a", "t-b"]);
    expect(result.failed).toEqual(FAILED_A);
  });

  it("memory-retention-sweep", async () => {
    const f = listing();
    const result = await runMemoryRetentionSweepForAllTenants(f.pool, fake({}), fake({ generateDaily: async () => { throw new Error("skal ikke kalles"); } }), 60);
    expect(f.listed).toEqual(["t-a", "t-b"]);
    expect(result.failed).toEqual(FAILED_A);
  });

  it("vision-retention-sweep", async () => {
    const f = listing();
    const result = await runVisionRetentionSweepForAllTenants(f.pool, fake({ purgeExpiredObservations: async () => 0 }));
    expect(f.listed).toEqual(["t-a", "t-b"]);
    expect(result).toEqual({ succeeded: 0, failed: FAILED_A });
  });

  it("vision-maintenance-sweep", async () => {
    const f = listing();
    const result = await runVisionMaintenanceSweepForAllTenants(f.pool, {});
    expect(f.listed).toEqual(["t-a", "t-b"]);
    expect(result.failed).toEqual(FAILED_A);
  });

  it("feilen bokføres også i loggen med tenant og kappet tekst (ikke bare i resultatet) for de fire sveipene som logger, og ingen av dem kaster", async () => {
    const f = listing();
    await runLocationRetentionSweepForAllTenants(f.pool, fake({ purgeExpiredObservations: async () => 0 }));
    await runVisionRetentionSweepForAllTenants(f.pool, fake({ purgeExpiredObservations: async () => 0 }));
    await runVisionMaintenanceSweepForAllTenants(f.pool, {});
    await runMemoryRetentionSweepForAllTenants(f.pool, fake({}), fake({ generateDaily: async () => { throw new Error("skal ikke kalles"); } }), 60);
    // Katalogoppslaget (`all_tenants_enumerated`) logger også; feillinjene er de som bærer et rom.
    const failures = logs.map((line) => JSON.parse(line) as { msg?: string; tenant_id?: string; memory_space_id?: string; error?: string }).filter((m) => m.memory_space_id !== undefined);
    expect(failures.map((m) => m.msg).sort()).toEqual(["location_retention_purge_failed", "memory_retention_sweep_failed", "vision_maintenance_failed", "vision_retention_purge_failed"]);
    for (const m of failures) expect(m).toMatchObject({ tenant_id: "t-a", memory_space_id: "*", error: LISTING_ERROR });
  });

  it("en lang feiltekst kappes til 200 tegn i feilkanalen (som før MC9), også etter flyttingen inn i lukkingen", async () => {
    const long = "x".repeat(500);
    const f = fakeTenantPool({ tenants: ["t-a"], spaces: () => new Error(long) });
    const result = await runMemoryProfileSweepForAllTenants(f.pool);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.error).toBe("x".repeat(200));
  });

  it("kontroll: uten romlistingsfeil bokføres ingenting (begge tenantene behandles), og en tom katalog leser ingen rom", async () => {
    const ok = fakeTenantPool({ tenants: ["t-a", "t-b"], spaces: () => [] });
    expect((await runMemoryProfileSweepForAllTenants(ok.pool)).failed).toEqual([]);
    expect(ok.listed).toEqual(["t-a", "t-b"]);
    const none = fakeTenantPool({ tenants: [] });
    expect((await runMemoryProfileSweepForAllTenants(none.pool)).failed).toEqual([]);
    expect(none.listed).toEqual([]);
  });
});
