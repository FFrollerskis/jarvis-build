import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { ORG_DIRECT_WRITE_AUDIT_TYPE, ORG_DIRECT_WRITE_SOURCES, OrgDirectWriteDeniedError, assertOrgDirectWrite, setOrgDirectWritePort } from "../src/index.ts";

/** WP-MC9 del d: skriveporten for direkte skrivere (ren enhet; flyt mot ekte Postgres og rutene: `apps/api/test/wpmc9d-direct-writers-flow.test.ts`). */
interface Call { sql: string; params: unknown[] }
function fakePool(options: { failInsert?: boolean } = {}): { pool: pg.Pool; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (options.failInsert === true && sql.includes("INSERT INTO audit_events")) throw new Error("insert_failed");
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, calls };
}

afterEach(() => {
  setOrgDirectWritePort(undefined);
  vi.restoreAllMocks();
});

describe("assertOrgDirectWrite", () => {
  it("uten installert port gjør ingenting (verken port, spørring eller revisjon)", async () => {
    for (const source of ORG_DIRECT_WRITE_SOURCES) await expect(assertOrgDirectWrite("tenant-x", source)).resolves.toBeUndefined();
    const gate = vi.fn(async () => ({ denied: true as const, reason: "org_write_denied:suspended" }));
    setOrgDirectWritePort({ pool: fakePool().pool, gate });
    setOrgDirectWritePort(undefined);
    await assertOrgDirectWrite("tenant-x", "memory");
    expect(gate).not.toHaveBeenCalled();
  });

  it("tillater når porten tillater, og skriver ingen revisjonsrad", async () => {
    const { pool, calls } = fakePool();
    const gate = vi.fn(async () => ({ denied: false as const }));
    setOrgDirectWritePort({ pool, gate });
    await assertOrgDirectWrite("tenant-x", "chat_message");
    expect(gate).toHaveBeenCalledWith("tenant-x");
    expect(calls).toEqual([]);
  });

  it("avslår med lukket kode og reviderer i organisasjonens egen tenant med KUN kilden", async () => {
    const { pool, calls } = fakePool();
    setOrgDirectWritePort({ pool, gate: async () => ({ denied: true, reason: "org_write_denied:offboarding" }) });
    const error = await assertOrgDirectWrite("tenant-x", "stripe_webhook").then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(OrgDirectWriteDeniedError);
    expect(error).toMatchObject({ code: "org_write_denied", message: "org_write_denied", reason: "org_write_denied:offboarding", source: "stripe_webhook", name: "OrgDirectWriteDeniedError" });
    expect(calls.map((c) => c.sql.split(" ")[0])).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
    expect(calls[1]?.params).toEqual(["tenant-x"]);
    const insert = calls.find((c) => c.sql.includes("INSERT INTO audit_events")) as Call;
    expect(insert.params.slice(0, 6)).toEqual(["tenant-x", "system", null, null, ORG_DIRECT_WRITE_AUDIT_TYPE, "DENY"]);
    expect(insert.params[6]).toBe("org_write_denied:offboarding");
    expect(JSON.parse(insert.params[10] as string)).toEqual({ source: "stripe_webhook" });
    expect(insert.params[13]).toBe("system");
  });

  it("en port som kaster stenger skrivingen (fail closed) med egen lukket årsak", async () => {
    const { pool, calls } = fakePool();
    setOrgDirectWritePort({ pool, gate: async () => { throw new Error("db_down postgres://u:p@h/db"); } });
    const error = await assertOrgDirectWrite("tenant-x", "comms_webhook").then(() => undefined, (e: unknown) => e) as OrgDirectWriteDeniedError;
    expect(error).toBeInstanceOf(OrgDirectWriteDeniedError);
    expect(error.reason).toBe("org_write_gate_unavailable");
    // feilteksten fra databasen når aldri feilen eller revisjonsraden
    expect(JSON.stringify({ reason: error.reason, message: error.message, calls })).not.toContain("db_down");
  });

  it("en revisjonsfeil gjør ikke avslaget til en tillatelse; det logges bare kode og kilde", async () => {
    const { pool } = fakePool({ failInsert: true });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setOrgDirectWritePort({ pool, gate: async () => ({ denied: true, reason: "org_write_denied:suspended" }) });
    await expect(assertOrgDirectWrite("tenant-x", "vipps_webhook")).rejects.toBeInstanceOf(OrgDirectWriteDeniedError);
    expect(logged.mock.calls).toEqual([[JSON.stringify({ msg: "org_direct_write_audit_failed", source: "vipps_webhook" })]]);
  });

  it("kildelisten er lukket og festet", () => {
    expect(ORG_DIRECT_WRITE_SOURCES).toEqual(["stripe_webhook", "vipps_webhook", "neonomics_webhook", "wallester_webhook", "product_usage_webhook", "comms_webhook", "telephony_webhook", "chat_message", "memory", "identity_profile"]);
  });
});
