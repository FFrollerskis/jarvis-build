import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { MemorySpace } from "@jarvis/contracts";
import type { EntityExtractor, KnownEntity } from "../src/entity-extractor.ts";
import { KnowledgeEntityIndexer } from "../src/entity-indexer.ts";

/**
 * WP-MC8b DA4: ordlisten (kjente navn) per (tenant, rom) som `KnowledgeEntityIndexer` mellomlagrer er nå nøklet med `tenantCacheKey` (org, dataklasse, versjon, miljø, rom).
 * Hermetisk bevis med en skriptet klient: samme nøkkelstreng (rommet `personal`) i to tenanter gir aldri den ANDRES liste, tidsvinduet er uendret (grensen er inklusiv, som før),
 * og en annen tenant eller et annet rom gir alltid en ny lesing.
 */
const NAMES: Record<string, KnownEntity[]> = {
  "tenant-a": [{ entity_id: "ent-a", kind: "person", name: "Alfa Unik" }],
  "tenant-b": [{ entity_id: "ent-b", kind: "person", name: "Beta Unik" }]
};

function setup(options: { known_cache_ms?: number; now?: () => number } = {}): {
  indexer: KnowledgeEntityIndexer;
  index: (tenant: string, space?: MemorySpace) => Promise<KnownEntity[]>;
  reads: Array<[string, string]>;
} {
  const reads: Array<[string, string]> = [];
  let seen: KnownEntity[] = [];
  const extractor: EntityExtractor = {
    name: "capture", version: "1", method: "deterministic",
    extract: async (input: { known?: KnownEntity[] }) => {
      seen = input.known ?? [];
      return [];
    }
  } as unknown as EntityExtractor;
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      if (/FROM entities WHERE tenant_id/.test(sql)) {
        const tenant = String(params[0]);
        const space = String(params[1]);
        reads.push([tenant, space]);
        return { rows: space === "personal" ? (NAMES[tenant] ?? []) : [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  } as unknown as pg.PoolClient;
  const indexer = new KnowledgeEntityIndexer({ extractor, known_cache_ms: options.known_cache_ms ?? 60_000, ...(options.now !== undefined ? { now: options.now } : {}) });
  const index = async (tenant: string, space: MemorySpace = "personal"): Promise<KnownEntity[]> => {
    await indexer.index(client, { tenant_id: tenant, memory_space_id: space, knowledge_document_id: `doc-${tenant}`, source_type: "filesystem", title: "t", content: "c", metadata: {} } as Parameters<KnowledgeEntityIndexer["index"]>[1]);
    return seen;
  };
  return { indexer, index, reads };
}

describe("KnowledgeEntityIndexer: ordliste-cachen er tenant-nøklet (WP-MC8b DA4)", () => {
  it("A og B med SAMME nøkkelstreng (rommet `personal`): hver ser kun sin egen liste, også når den andres er varm", async () => {
    const { index, reads } = setup();
    expect((await index("tenant-a")).map((k) => k.entity_id)).toEqual(["ent-a"]);
    expect((await index("tenant-b")).map((k) => k.entity_id)).toEqual(["ent-b"]);
    expect((await index("tenant-a")).map((k) => k.entity_id)).toEqual(["ent-a"]);
    expect((await index("tenant-b")).map((k) => k.entity_id)).toEqual(["ent-b"]);
    expect(reads).toEqual([["tenant-a", "personal"], ["tenant-b", "personal"]]); // to lesinger, resten fra cache - og aldri på tvers
  });

  it("et annet rom i samme tenant er en egen oppføring", async () => {
    const { index, reads } = setup();
    await index("tenant-a", "personal");
    expect(await index("tenant-a", "business")).toEqual([]);
    expect(reads).toEqual([["tenant-a", "personal"], ["tenant-a", "business"]]);
  });

  it("tidsvinduet er uendret: gjenbruk til og med grensen (inklusiv), ny lesing etter", async () => {
    let clock = 1_000;
    const { index, reads } = setup({ known_cache_ms: 500, now: () => clock });
    await index("tenant-a");
    clock += 500;
    await index("tenant-a");
    expect(reads.length).toBe(1);
    clock += 1;
    await index("tenant-a");
    expect(reads.length).toBe(2);
  });

  it("known_cache_ms = 0 gir lesing hver gang klokken har gått (cachen kan ikke serveres forbi vinduet)", async () => {
    let tick = 0;
    const { index, reads } = setup({ known_cache_ms: 0, now: () => (tick += 1) });
    await index("tenant-a");
    await index("tenant-a");
    await index("tenant-b");
    expect(reads.length).toBe(3);
  });

  it("en tom tenant-id kan ikke dele en oppføring (nøkkelen kan ikke lages)", async () => {
    const { index } = setup();
    await expect(index("")).rejects.toThrow(/cache_key_invalid:org_id_required/);
  });
});
