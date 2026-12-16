import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { DENY_ALL_CROSS_SPACE, MemorySpaceSchema, OUTCOME_LEARNABLE_SPACES, OUTCOME_RETENTION_DEFAULT_DAYS, type CrossSpaceLearningPolicyPort, type OutcomeCrossSpaceRequest } from "@jarvis/contracts";
import { CrossSpaceGuard, LEARNABLE_SPACES, NON_LEARNABLE_SPACES, OUTCOME_RETENTION_ENV, assertLearnableSpace, retentionDaysFromEnv } from "../src/index.ts";
import { seedTenants, startLedgerDb, type LedgerDb } from "./support/db.ts";
import { PERSON_A, TENANT_A } from "./support/fixtures.ts";

/**
 * WP-EV11 punkt 6 (d) og (c): privacy-arv i lageret. Tverr-rom er DENY-ALL (hvert par av rom, også med en injisert «tillatende» policy), avslaget revideres uten verdier, health/guest er aldri lærbare, og oppbevaringsdøgn leses strengt.
 */

let db: LedgerDb;
const ALL_SPACES = MemorySpaceSchema.options;
const request = (source: string, target: string, purpose: OutcomeCrossSpaceRequest["purpose"] = "read"): OutcomeCrossSpaceRequest => ({ tenant_id: TENANT_A, source_space: source as never, target_space: target as never, purpose });

async function deniedAudits(): Promise<Array<{ decision: string | null; reason: string | null; action: string | null; person_id: string; payload: Record<string, unknown> }>> {
  const r = await db.adminPool.query("SELECT decision, reason, action, person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'outcome_ledger.cross_space_denied' ORDER BY audit_id", [TENANT_A]);
  return r.rows;
}

beforeAll(async () => {
  db = await startLedgerDb("ev11-privacy");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }]);
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe("lærbare rom", () => {
  it("fem rom er lærbare, health og guest er det aldri, og de to listene dekker alle syv rom uten overlapp", () => {
    expect([...LEARNABLE_SPACES].sort()).toEqual(["business", "home", "personal", "project", "shared"]);
    expect([...NON_LEARNABLE_SPACES].sort()).toEqual(["guest", "health"]);
    expect([...LEARNABLE_SPACES, ...NON_LEARNABLE_SPACES].sort()).toEqual([...ALL_SPACES].sort());
    expect(new Set([...LEARNABLE_SPACES, ...NON_LEARNABLE_SPACES]).size).toBe(ALL_SPACES.length);
    expect([...OUTCOME_LEARNABLE_SPACES]).toEqual([...LEARNABLE_SPACES]);
  });

  it("assertLearnableSpace kaster space_not_learnable for health, guest, ukjente verdier og ikke-strenger", () => {
    for (const ok of LEARNABLE_SPACES) expect(() => assertLearnableSpace(ok)).not.toThrow();
    for (const bad of ["health", "guest", "unknown", "", "Business", 7, null, undefined, {}]) expect(() => assertLearnableSpace(bad), String(bad)).toThrowError(expect.objectContaining({ reason: "space_not_learnable" }));
  });
});

describe("tverr-rom er deny-all", () => {
  it("den ene policyen avslår ALLE par av rom og alle formål", () => {
    for (const source of ALL_SPACES) for (const target of ALL_SPACES) for (const purpose of ["read", "aggregate", "learn"] as const) {
      expect(DENY_ALL_CROSS_SPACE.evaluate(request(source, target, purpose))).toEqual({ allowed: false, reason: "cross_space_denied" });
    }
    expect(Object.isFrozen(DENY_ALL_CROSS_SPACE)).toBe(true);
  });

  it("vakten: samme rom er ok; hvert av de 20 ordnede parene av ulike lærbare rom avslås og revideres én gang", async () => {
    const guard = new CrossSpaceGuard({ pool: db.appPool });
    const before = (await deniedAudits()).length;
    let denied = 0;
    for (const source of LEARNABLE_SPACES) for (const target of LEARNABLE_SPACES) {
      const verdict = await guard.check(request(source, target), { person_id: PERSON_A, session_id: "session-privacy-1" });
      if (source === target) expect(verdict).toEqual({ ok: true });
      else {
        expect(verdict).toEqual({ ok: false, reason: "cross_space_denied" });
        denied += 1;
      }
    }
    expect(denied).toBe(20);
    const rows = await deniedAudits();
    expect(rows.length - before).toBe(20);
    const last = rows[rows.length - 1];
    expect(last).toMatchObject({ decision: "denied", reason: "cross_space_denied", person_id: PERSON_A });
    expect(Object.keys(last?.payload ?? {}).sort()).toEqual(["purpose", "source_space", "target_space"]);
  });

  it("health og guest på en av sidene gir space_not_learnable, også mot seg selv, og revideres ikke som tverr-rom", async () => {
    const guard = new CrossSpaceGuard({ pool: db.appPool });
    const before = (await deniedAudits()).length;
    for (const space of NON_LEARNABLE_SPACES) {
      expect(await guard.check(request(space, space), { person_id: PERSON_A })).toEqual({ ok: false, reason: "space_not_learnable" });
      expect(await guard.check(request(space, "business"), { person_id: PERSON_A })).toEqual({ ok: false, reason: "space_not_learnable" });
      expect(await guard.check(request("business", space), { person_id: PERSON_A })).toEqual({ ok: false, reason: "space_not_learnable" });
    }
    expect((await deniedAudits()).length).toBe(before);
  });

  it("en injisert «tillatende» policy åpner aldri for ulike rom (vakten avslår uansett svar)", async () => {
    const permissive = { evaluate: () => ({ allowed: true, reason: "ok" }) } as unknown as CrossSpaceLearningPolicyPort;
    const guard = new CrossSpaceGuard({ pool: db.appPool, policy: permissive });
    for (const target of ["project", "home", "shared", "personal"] as const) {
      expect(await guard.check(request("business", target, "learn"), { person_id: PERSON_A })).toEqual({ ok: false, reason: "cross_space_denied" });
    }
    // en policy som kaster endrer heller ikke svaret
    const throwing = { evaluate: () => { throw new Error("policy utilgjengelig"); } } as unknown as CrossSpaceLearningPolicyPort;
    expect(await new CrossSpaceGuard({ pool: db.appPool, policy: throwing }).check(request("business", "project"), { person_id: PERSON_A })).toEqual({ ok: false, reason: "cross_space_denied" });
  });

  it("revisjonen skanner kallerens person og økt: en token-formet verdi lagres aldri", async () => {
    const guard = new CrossSpaceGuard({ pool: db.appPool });
    const token = ["gh", "p", "_"].join("") + "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx".slice(0, 36);
    await guard.check(request("business", "project", "aggregate"), { person_id: token, session_id: token });
    const rows = await deniedAudits();
    expect(rows[rows.length - 1]).toMatchObject({ person_id: "redacted" });
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("en revisjonsfeil endrer aldri avslaget (best effort), og feilen logges uten verdier", async () => {
    const broken = { connect: () => Promise.reject(new Error("database nede (hemmelig-verdi-123)")) } as unknown as pg.Pool;
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    try {
      const verdict = await new CrossSpaceGuard({ pool: broken }).check(request("business", "project"), { person_id: PERSON_A });
      expect(verdict).toEqual({ ok: false, reason: "cross_space_denied" });
    } finally {
      spy.mockRestore();
    }
    expect(errors.join("\n")).toContain("outcome_ledger_cross_space_audit_failed");
    expect(errors.join("\n")).not.toContain("hemmelig-verdi-123");
  });
});

describe("oppbevaringsdøgn (JARVIS_EV_OUTCOME_RETENTION_DAYS)", () => {
  const days = (value: string | undefined) => retentionDaysFromEnv(value === undefined ? {} : { [OUTCOME_RETENTION_ENV]: value });

  it("usatt eller tom gir standarden 365", () => {
    expect(days(undefined)).toEqual({ ok: true, days: OUTCOME_RETENTION_DEFAULT_DAYS });
    expect(days("")).toEqual({ ok: true, days: 365 });
    expect(days("   ")).toEqual({ ok: true, days: 365 });
    expect(OUTCOME_RETENTION_DEFAULT_DAYS).toBe(365);
  });

  it("heltall 30-3650 godtas, og grensene er inkluderende", () => {
    expect(days("30")).toEqual({ ok: true, days: 30 });
    expect(days("365")).toEqual({ ok: true, days: 365 });
    expect(days("3650")).toEqual({ ok: true, days: 3650 });
    expect(days("0365")).toEqual({ ok: true, days: 365 });
  });

  it("alt annet gir koden retention_days_invalid og gjengir aldri verdien", () => {
    for (const bad of ["29", "3651", "0", "-1", "+365", "1e3", "0x20", "365.0", "365 dager", "abc", "NaN", "Infinity", "100000", "١٢٣", "36 5", "365\n365"]) {
      const result = days(bad);
      expect(result, bad).toEqual({ ok: false, code: "retention_days_invalid" });
      expect(JSON.stringify(result)).not.toContain(bad.trim() === "" ? "§" : bad);
    }
  });
});
