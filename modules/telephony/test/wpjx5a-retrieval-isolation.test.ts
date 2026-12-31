import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RetrievalGuard, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import type { TelephonyContext } from "../src/context.ts";
import { ownerEvent } from "../src/context.ts";
import { TelephonyStore, type Client, type NumberRow, type SessionRow } from "../src/store.ts";
import { AdminService } from "../src/admin.ts";
import { seedTenants, startTelephonyDb, testNumber, type TelephonyDb } from "./support/db.ts";

/**
 * WP-JX5a (MC8b retrieval-registeret): hver lesing av telefonilageret er isolert to ganger.
 *  1. Med SUPERBRUKER-pool (RLS gjelder ikke) gir vakten fortsatt aldri fremmede tenanters eller roms rader til en kaller.
 *  2. Med en skriptet pool som gir fremmede rader tilbake uansett, fjerner vakten dem og melder hver lesing med registrert inngangs-id.
 */
const A = "jx5a-iso-a";
const B = "jx5a-iso-b";

let db: TelephonyDb;
const numbers: Record<string, NumberRow> = {};
const calls: Record<string, SessionRow> = {};

const owner = (tenantId: string, space: TelephonyContext["space"] = "business"): TelephonyContext => ({ tenantId, space, actor: { person_id: `p-${tenantId}`, session_id: `s-${tenantId}` } });

beforeAll(async () => {
  db = await startTelephonyDb("jx5a-iso");
  await seedTenants(db.adminPool, [{ tenant_id: A, person_id: `p-${A}` }, { tenant_id: B, person_id: `p-${B}` }]);
  const writer = new TelephonyStore(db.appPool, { retentionDays: 30 });
  const seed = async (name: string, tenant: string, space: TelephonyContext["space"], n: number): Promise<void> => {
    const context = ownerEvent(owner(tenant, space));
    await writer.tx(tenant, [space], async (client) => {
      const number = await writer.insertNumber(client, { tenant_id: tenant, space, e164: testNumber(n), transfer_e164: null, max_active_inbound: 3, actor: context.actor });
      numbers[name] = number;
      calls[name] = await writer.createSession(
        client,
        { tenant_id: tenant, space, direction: "inbound", number_id: number.number_id, idempotency_key: `iso-${name}`, provider: "fake", provider_call_id: `pc-${name}` },
        { event_type: "received", reason: "incoming", context }
      );
    });
  };
  await seed("aBusiness", A, "business", 8101);
  await seed("aPersonal", A, "personal", 8102);
  await seed("bBusiness", B, "business", 8103);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 60_000);

function collectingGuard(): { guard: RetrievalGuard; reports: Array<{ entry: string; count: number }> } {
  const reports: Array<{ entry: string; count: number }> = [];
  const sink: RetrievalViolationSink = { report: (scope, violations: readonly RetrievalViolation[]) => void reports.push({ entry: scope.entry, count: violations.length }) };
  return { guard: new RetrievalGuard({ sink, coalesceMs: 0 }), reports };
}

describe("superbruker-pool (RLS slått av): vakten holder alene", () => {
  it("lister, enkeltlesinger og endringer ser aldri andre tenanters eller roms rader", async () => {
    const { guard } = collectingGuard();
    const admin = new AdminService(new TelephonyStore(db.adminPool, { retentionDays: 30, guard }), { readIdentity: async () => null }, []);
    const caller = owner(A, "business");
    expect((await admin.listCalls(caller, {})).map((c) => c.call_id)).toEqual([calls["aBusiness"]!.call_id]);
    expect((await admin.listNumbers(caller)).map((n) => n.number_id)).toEqual([numbers["aBusiness"]!.number_id]);
    for (const foreign of ["aPersonal", "bBusiness"]) {
      const id = calls[foreign]!.call_id;
      await expect(admin.getCall(caller, id)).rejects.toThrow("telephony_call_not_found");
      await expect(admin.cancel(caller, id)).rejects.toThrow("telephony_call_not_found");
      await expect(admin.close(caller, id, "failed")).rejects.toThrow("telephony_call_not_found");
      await expect(admin.correctCallerMatch(caller, id, null)).rejects.toThrow("telephony_call_not_found");
    }
  });
});

type Handler = () => unknown[];

function scriptedPool(handler: Handler): pg.Pool {
  const client = {
    async query(sql: string) {
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || /set_config/.test(sql)) return { rows: [], rowCount: 0 };
      const rows = handler();
      return { rows, rowCount: rows.length };
    },
    release() {}
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

const row = (tenant: string | undefined, space = "business"): Record<string, unknown> => ({ tenant_id: tenant, memory_space_id: space, call_id: "tcl_x", number_id: "tnu_x" });
const foreign = (): Array<Record<string, unknown>> => [row(B), row(A, "personal"), row(undefined)];

/** Alle leserne i lageret, med inngangs-id-en hver melder under. */
const readers: ReadonlyArray<{ entry: string; read: (store: TelephonyStore, client: Client) => Promise<unknown> }> = [
  { entry: "telephony:TelephonyStore.findActiveNumberByE164", read: (s, c) => s.findActiveNumberByE164(c, A, testNumber(8101), ["business"]) },
  { entry: "telephony:TelephonyStore.findByIdempotencyKey", read: (s, c) => s.findByIdempotencyKey(c, A, "k", ["business"]) },
  { entry: "telephony:TelephonyStore.findByProviderCall", read: (s, c) => s.findByProviderCall(c, A, "fake", "pc", ["business"]) },
  { entry: "telephony:TelephonyStore.listNumbers", read: (s, c) => s.listNumbers(c, A, ["business"], 10) },
  { entry: "telephony:TelephonyStore.listSessions", read: (s, c) => s.listSessions(c, A, ["business"], { limit: 10 }) },
  { entry: "telephony:TelephonyStore.lockSession", read: (s, c) => s.lockSession(c, A, "tcl_x", ["business"]) },
  { entry: "telephony:TelephonyStore.readEvents", read: (s, c) => s.readEvents(c, A, "tcl_x", ["business"]) },
  { entry: "telephony:TelephonyStore.readNumber", read: (s, c) => s.readNumber(c, A, "tnu_x", ["business"]) },
  { entry: "telephony:TelephonyStore.readSession", read: (s, c) => s.readSession(c, A, "tcl_x", ["business"]) }
];

describe("vakten (skriptet pool som gir fremmede rader tilbake)", () => {
  it("hver lesing fjerner fremmed tenant, fremmed rom og rader uten tenant, og melder seg selv", async () => {
    for (const rows of foreign().map((r) => [r])) {
      const { guard, reports } = collectingGuard();
      const store = new TelephonyStore(scriptedPool(() => rows), { retentionDays: 30, guard });
      for (const reader of readers) {
        const got = await store.tx(A, ["business"], (client) => reader.read(store, client));
        expect(Array.isArray(got) ? got : got === null ? [] : [got], reader.entry).toEqual([]);
      }
      expect(reports.map((r) => r.entry).sort()).toEqual(readers.map((r) => r.entry).sort());
    }
  });

  it("egne rader går gjennom uendret, blandet med fremmede", async () => {
    const own = row(A);
    const { guard, reports } = collectingGuard();
    const store = new TelephonyStore(scriptedPool(() => [...foreign(), own]), { retentionDays: 30, guard });
    expect(await store.tx(A, ["business"], (client) => store.listSessions(client, A, ["business"], { limit: 10 }))).toEqual([own]);
    expect(await store.tx(A, ["business"], (client) => store.listNumbers(client, A, ["business"], 10))).toEqual([own]);
    expect(reports).toEqual([
      { entry: "telephony:TelephonyStore.listSessions", count: 3 },
      { entry: "telephony:TelephonyStore.listNumbers", count: 3 }
    ]);
  });
});
