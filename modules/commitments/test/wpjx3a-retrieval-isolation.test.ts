import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RetrievalGuard, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { CommitmentService, CommitmentStore, SYSTEM_COMMITMENT_IDS, type CommitmentContext } from "@jarvis/commitments";
import { seedTenants, startCommitmentsDb, type CommitmentsDb } from "./support/db.ts";

/**
 * WP-JX3a (MC8b retrieval register): every read of the commitment store is isolated twice over.
 *  1. With a SUPERUSER pool (RLS does not apply) the explicit tenant and space filters alone keep foreign rows out.
 *  2. With a scripted pool that returns foreign rows anyway, the retrieval guard drops them and reports each read by its registered entry id.
 */
const A = "jx3a-iso-a";
const B = "jx3a-iso-b";

let db: CommitmentsDb;
const ids: Record<string, string> = {};

const context = (tenant: string, spaces: Array<"business" | "personal">, person: string): CommitmentContext => ({ tenant_id: tenant, memory_spaces: spaces, actor_kind: "owner", actor_person_id: person });

beforeAll(async () => {
  db = await startCommitmentsDb("jx3a-iso");
  await seedTenants(db.adminPool, [
    { tenant_id: A, person_id: "p-a" },
    { tenant_id: B, person_id: "p-b" }
  ]);
  const writer = new CommitmentService({ pool: db.appPool });
  const make = async (name: string, ctx: CommitmentContext, space: string): Promise<void> => {
    const result = await writer.create(ctx, { idempotency_key: `iso-${name}`, channel: "web", memory_space_id: space, kind: "commitment", title: `Tittel ${name}` });
    if (!result.ok) throw new Error(result.code);
    ids[name] = result.commitment_id;
  };
  await make("aBusiness", context(A, ["business"], "p-a"), "business");
  await make("aPersonal", context(A, ["personal"], "p-a"), "personal");
  await make("bBusiness", context(B, ["business"], "p-b"), "business");
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 60_000);

describe("de eksplisitte filtrene alene (superbruker, RLS slått av)", () => {
  it("get, listOpen og kommandoer ser aldri andre tenanters eller roms rader", async () => {
    const reports: unknown[] = [];
    const sink: RetrievalViolationSink = { report: (...args: unknown[]) => void reports.push(args) };
    const service = new CommitmentService({ pool: db.adminPool, guard: new RetrievalGuard({ sink, coalesceMs: 0 }) });
    const caller = context(A, ["business"], "p-a");
    const listed = await service.listOpen(caller);
    expect(listed.ok && listed.items.map((i) => i.commitment_id)).toEqual([ids["aBusiness"]]);
    for (const foreign of ["aPersonal", "bBusiness"]) {
      expect(await service.get(caller, ids[foreign]!)).toEqual({ ok: false, code: "not_found" });
      expect(await service.complete(caller, { idempotency_key: `x-${foreign}`, channel: "web", commitment_id: ids[foreign] })).toEqual({ ok: false, code: "not_found" });
    }
    // The replay lookup is filtered the same way: a key that only another space holds is invisible to it (the tenant-wide unique key still refuses the reuse), and another tenant's key is simply free here.
    expect(await service.complete(caller, { idempotency_key: "iso-aPersonal", channel: "web", commitment_id: ids["aBusiness"] })).toEqual({ ok: false, code: "idempotency_key_reused" });
    expect(await service.complete(caller, { idempotency_key: "iso-bBusiness", channel: "web", commitment_id: ids["aBusiness"] })).toMatchObject({ ok: true, outcome: "applied" });
    // The guard never had to act: the SQL filters are sufficient by themselves.
    expect(reports).toEqual([]);
  });
});

type Handler = (sql: string) => unknown[] | undefined;

function scriptedPool(handler: Handler): pg.Pool {
  const client = {
    async query(sql: string) {
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || /set_config/.test(sql)) return { rows: [], rowCount: 0 };
      const rows = handler(sql) ?? [];
      return { rows, rowCount: rows.length };
    },
    release() {}
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

function collectingGuard(): { guard: RetrievalGuard; reports: Array<{ entry: string; count: number }> } {
  const reports: Array<{ entry: string; count: number }> = [];
  const sink: RetrievalViolationSink = { report: (scope, violations: readonly RetrievalViolation[]) => void reports.push({ entry: scope.entry, count: violations.length }) };
  return { guard: new RetrievalGuard({ sink, coalesceMs: 0 }), reports };
}

const row = (tenant: string | undefined, space = "business"): Record<string, unknown> => ({ tenant_id: tenant, memory_space_id: space, commitment_id: SYSTEM_COMMITMENT_IDS.commitmentId() });
const foreign = (): Array<Record<string, unknown>> => [row(B), row(A, "personal"), row(undefined)];

describe("vakten (skriptet pool som gir fremmede rader tilbake)", () => {
  it("readItem, readEventByKey og readOpenItems slipper bare gjennom egne rader og rapporterer hver lesing", async () => {
    for (const rows of foreign().map((r) => [r])) {
      const { guard, reports } = collectingGuard();
      const store = new CommitmentStore(scriptedPool(() => rows), { guard });
      await store.transaction(A, ["business"], async (client) => {
        expect(await store.readItem(client, A, ["business"], "cmt_x", true)).toBeNull();
        expect(await store.readEventByKey(client, A, ["business"], "k")).toBeNull();
        expect(await store.readOpenItems(client, A, ["business"], 10)).toEqual([]);
      });
      expect(reports.map((r) => r.entry).sort()).toEqual(["commitments:CommitmentStore.readEventByKey", "commitments:CommitmentStore.readItem", "commitments:CommitmentStore.readOpenItems"]);
    }
  });

  it("egne rader går gjennom uendret, blandet med fremmede", async () => {
    const own = row(A);
    const { guard, reports } = collectingGuard();
    const store = new CommitmentStore(scriptedPool(() => [...foreign(), own]), { guard });
    await store.transaction(A, ["business"], async (client) => {
      expect(await store.readOpenItems(client, A, ["business"], 10)).toEqual([own]);
    });
    expect(reports).toEqual([{ entry: "commitments:CommitmentStore.readOpenItems", count: 3 }]);
  });
});
