import type { ServerResponse } from "node:http";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { KillSwitch } from "@jarvis/policy";
import { brakeExpandingAction, registerBrakeRoute, routeBrake } from "../src/kill-switch-brake.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX4b (F-LOW-1) mot EKTE Postgres (app-rolle, RLS) og en EKTE pg.Pool: revisjonsraden til et avslag ligger i en pool der den ENESTE tilkoblingen er opptatt, så `pool.connect()` venter. Før fristen holdt dette avslaget
 * (503 `effect_blocked`) helt til poolens tilkoblingsfrist; nå kommer avslaget etter revisjonsfristen, og raden skrives i bakgrunnen når tilkoblingen frigjøres. Bremsen leses fra en frisk pool (avslaget skal skyldes revisjonen, ikke lesingen).
 */
let db: H0Db;
const TENANT = "tenant-sfx4a";
const OWNER = "person-sfx4a";
const IDENTITY: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "s-sfx4a", device_id: "dev-sfx4a", channel: "web", auth_strength: "signed" };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const within = <T>(ms: number, p: Promise<T>): Promise<T | "HUNG"> => Promise.race([p, sleep(ms).then(() => "HUNG" as const)]);
const REFUSED = (requestId: string) => ({ status: 503, body: { error: "effect_blocked", reason: "kill_switch_active", request_id: requestId } });
let killSwitch: KillSwitch;
const extraPools: pg.Pool[] = [];
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

/** En ny pool mot samme database og rolle som appPool, med bare `max` tilkoblinger (og valgfri tilkoblingsfrist). */
function smallPool(max: number, connectionTimeoutMillis?: number): pg.Pool {
  const o = db.appPool.options as { host: string; port: number; database: string; user: string; password: string };
  const pool = new pg.Pool({ host: o.host, port: o.port, database: o.database, user: o.user, password: o.password, max, ...(connectionTimeoutMillis === undefined ? {} : { connectionTimeoutMillis }) });
  pool.on("error", () => undefined);
  extraPools.push(pool);
  return pool;
}
const res = (requestId: string): ServerResponse => ({ getHeader: (name: string) => (name === "x-request-id" ? requestId : undefined) }) as unknown as ServerResponse;
async function refuse(pool: pg.Pool, route: string, requestId: string, auditDeadlineMs: number) {
  const r = res(requestId);
  registerBrakeRoute(r, "POST", route);
  return routeBrake({ killSwitch, pool, auditDeadlineMs }, r, IDENTITY);
}
const auditRows = async (action: string): Promise<number> =>
  Number(((await db.adminPool.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied' AND action = $2", [TENANT, action])).rows[0] as { n: string }).n);
const entries = (spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> => spy.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, unknown>);

beforeAll(async () => {
  db = await startH0Db("sfx4a");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  killSwitch = new KillSwitch(db.appPool, { owner_person_id: OWNER });
}, 240_000);
afterAll(async () => {
  await Promise.all(extraPools.map((p) => p.end().catch(() => undefined)));
  await db?.stop();
}, 120_000);
beforeEach(async () => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await db.adminPool.query(
    `INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4b-test', $1, now())
     ON CONFLICT (control_kind, control_target) DO UPDATE SET reason = EXCLUDED.reason, changed_at = now()`, [OWNER]);
});
afterEach(async () => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  await db.adminPool.query(`DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'`);
});

describe("SECFIX4b F-LOW-1: revisjonsraden i en mettet pool (ekte Postgres, ekte pg.Pool)", () => {
  it("kontroll: en ledig pool skriver raden (tool.denied/DENY) FØR avslaget kommer, og ingen logglinje om tapt frist", async () => {
    const pool = smallPool(1);
    expect(await refuse(pool, "/vision/capture/request", "req-ok", 2000)).toEqual(REFUSED("req-ok"));
    expect(await auditRows("POST /vision/capture/request")).toBe(1);
    expect(entries(errSpy)).toEqual([]);
  });

  it("en pool der den eneste tilkoblingen er opptatt: avslaget kommer etter revisjonsfristen (ikke etter poolens tilkoblingsfrist), uten rad, med én logglinje; raden skrives når tilkoblingen frigjøres, uten feil", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const pool = smallPool(1); // ingen tilkoblingsfrist: connect() venter til tilkoblingen frigjøres
    const held = await pool.connect();
    try {
      const started = Date.now();
      expect(await within(5000, refuse(pool, "/vision/capture/pending", "req-sat", 150))).toEqual(REFUSED("req-sat"));
      expect(Date.now() - started, "avslaget følger fristen, ikke poolen").toBeLessThan(2500);
      expect(await auditRows("POST /vision/capture/pending"), "raden er ikke skrevet ennå").toBe(0);
      expect(entries(errSpy).filter((e) => e["msg"] === "effect_route_audit_deadline_missed")).toEqual([{ msg: "effect_route_audit_deadline_missed", reason: "kill_switch_active", deadline_ms: 150 }]);
    } finally {
      held.release();
    }
    const t0 = Date.now();
    while ((await auditRows("POST /vision/capture/pending")) === 0 && Date.now() - t0 < 5000) await sleep(20);
    try {
      expect(await auditRows("POST /vision/capture/pending"), "raden kom sent, men kom").toBe(1);
      expect(entries(errSpy).filter((e) => e["msg"] === "effect_route_audit_write_failed")).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("håndterer-bremsen (multipleksert rute) har samme frist mot en mettet pool", async () => {
    const pool = smallPool(1);
    const held = await pool.connect();
    try {
      const r = res("req-act");
      registerBrakeRoute(r, "POST", "/owner/identity-links");
      expect(await within(5000, brakeExpandingAction({ killSwitch, pool, auditDeadlineMs: 150 }, r, IDENTITY, "link"))).toEqual(REFUSED("req-act"));
      expect(entries(errSpy).filter((e) => e["msg"] === "effect_route_audit_deadline_missed")).toHaveLength(1);
    } finally {
      held.release();
    }
    const t0 = Date.now();
    while ((await auditRows("POST /owner/identity-links#link")) === 0 && Date.now() - t0 < 5000) await sleep(20);
    expect(await auditRows("POST /owner/identity-links#link")).toBe(1);
  });

  it("når poolen selv gir opp å vente (tilkoblingsfrist) ETTER revisjonsfristen: avslaget er sendt, og den sene feilen gir den vanlige feillinjen, ikke en ubehandlet avvisning", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const pool = smallPool(1, 400);
    const held = await pool.connect();
    try {
      expect(await within(5000, refuse(pool, "/vision/capture/upload", "req-late", 100))).toEqual(REFUSED("req-late"));
      expect(entries(errSpy).filter((e) => e["msg"] === "effect_route_audit_write_failed")).toEqual([]); // poolen har ikke gitt opp ennå
      const t0 = Date.now();
      while (!entries(errSpy).some((e) => e["msg"] === "effect_route_audit_write_failed") && Date.now() - t0 < 5000) await sleep(20);
      const failures = entries(errSpy).filter((e) => e["msg"] === "effect_route_audit_write_failed");
      expect(failures).toHaveLength(1);
      expect(String(failures[0]?.["error"])).toMatch(/timeout/i);
      expect(await auditRows("POST /vision/capture/upload")).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      held.release();
    }
  });
});
