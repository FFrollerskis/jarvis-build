import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { MembershipCandidateCache } from "@jarvis/core";
import { mc3Fixtures, startMc3Db, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC3 fiks-runde 2: tre robusthetsegenskaper ved `OrgSessionService` som ingen test låste (EKTE Postgres som runtime-rolle, RLS).
 *  A. en logger som kaster velter ALDRI medlemskapslisten (avkorting ved svartaket på 100 og ved full katalog på 1000); loggeren får kun kode og tall.
 *  B. en ukjent `channelBindingMode` er `observe` (aldri `enforce`), og den rå verdien skrives aldri i revisjonsnyttelasten.
 *  C. `MembershipCandidateCache`: en levetid som ikke er et endelig tall >= 1 gir standarden (5 s), så cachen aldri blir uten utløp; en størrelse som ikke er et positivt heltall gir standarden (256).
 */
let db: Mc3Db;
let admin: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("wpmc3fix2o");
  admin = db.admin;
  fx = mc3Fixtures(db, "fix2o");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

type Line = Record<string, unknown>;

/** Flere medlemskap uten enhet og sesjon (kun det listen leser: tenant og aktivt medlemskap), i ÉN setning hver i stedet for en rad-for-rad-oppbygging. */
async function addBulkMembers(person: string, prefix: string, count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, (_unused, index) => `${prefix}${String(index).padStart(3, "0")}`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT t, 'Fyll', 'business' FROM unnest($1::text[]) AS t", [ids]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) SELECT $1, t, 'member', 'active' FROM unnest($2::text[]) AS t", [person, ids]);
  return ids;
}

/** En pool som svarer katalogkallet med en fast liste (alt annet går til den ekte poolen). */
function poolWithCatalog(tenantIds: readonly string[]): pg.Pool {
  return {
    connect: () => db.app.connect(),
    query: async (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("jarvis_list_all_tenant_ids")) return { rows: tenantIds.map((tenant_id) => ({ tenant_id })) };
      return (db.app.query as (...x: unknown[]) => unknown)(...args);
    }
  } as unknown as pg.Pool;
}

describe("A: en logger som kaster velter aldri medlemskapslisten", () => {
  it("avkorting ved svartaket (101 brukbare): listen er den samme som med en stille logger (100, nåværende først), og loggeren er kalt nøyaktig én gang med kun kode og tall", async () => {
    const lines: Line[] = [];
    const throwing = fx.services({ orgOpts: { log: (line) => { lines.push(line); throw new Error("logger nede"); } } });
    const quiet = fx.services({ orgOpts: { log: () => undefined } });
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix2o-a-current", profile: { relation: "owner_controlled" } });
    const fillers = await addBulkMembers(cast.person, "t-fix2o-a-", 100);
    const src = await fx.sourceGrant(throwing, cast, current, "signed");

    const list = await throwing.orgs.listMemberships(src.identity);
    expect(list).toHaveLength(100);
    expect(list[0]).toMatchObject({ tenant_id: current.tenant, current: true });
    expect(list.slice(1).map((m) => m.tenant_id)).toEqual(fillers.slice(0, 99));
    expect(lines).toEqual([{ msg: "mc_memberships_truncated", reason: "list_capped", limit: 100 }]);
    expect(await quiet.orgs.listMemberships(src.identity)).toEqual(list);
  });

  it("avkorting ved full katalog (1000 id-er): listen returneres med den nåværende organisasjonen først, og loggeren er kalt med catalog_full", async () => {
    const lines: Line[] = [];
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix2o-b-current", profile: { relation: "owner_controlled" } });
    const other = await fx.addOrg(cast, { tenantId: "t-fix2o-b-other" });
    const ghosts = Array.from({ length: 998 }, (_unused, index) => `t-fix2o-b-ghost-${String(index).padStart(4, "0")}`);
    const catalog = [other.tenant, current.tenant, ...ghosts];
    expect(catalog).toHaveLength(1000);
    const svc = fx.services({ orgPool: poolWithCatalog(catalog), orgOpts: { log: (line) => { lines.push(line); throw new Error("logger nede"); } } });
    const src = await fx.sourceGrant(svc, cast, current, "signed");

    const list = await svc.orgs.listMemberships(src.identity);
    expect(list.map((m) => m.tenant_id)).toEqual([current.tenant, other.tenant]);
    expect(list.map((m) => m.current)).toEqual([true, false]);
    expect(lines).toEqual([{ msg: "mc_memberships_truncated", reason: "catalog_full", limit: 1000 }]);
  }, 120_000);

  it("en logger som kaster noe som ikke er en Error (streng, null, undefined) velter heller ikke listen, og standardloggeren (console.warn) brukes ikke når en logger er injisert", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const cast = await fx.newCast();
      const current = await fx.addOrg(cast, { tenantId: "t-fix2o-c-current", profile: { relation: "owner_controlled" } });
      await addBulkMembers(cast.person, "t-fix2o-c-", 100);
      const throwers: Array<[string, () => never]> = [
        ["streng", () => { throw "feil som tekst"; }],
        ["null", () => { throw null; }],
        ["undefined", () => { throw undefined; }]
      ];
      for (const [name, thrower] of throwers) {
        let calls = 0;
        const svc = fx.services({ orgOpts: { log: () => { calls += 1; thrower(); } } });
        const src = await fx.sourceGrant(svc, cast, current, "signed");
        const list = await svc.orgs.listMemberships(src.identity);
        expect(list, name).toHaveLength(100);
        expect(list[0]?.tenant_id, name).toBe(current.tenant);
        expect(calls, name).toBe(1);
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("B: ukjent channelBindingMode er observe og skrives aldri rått i revisjonen", () => {
  const UNKNOWN_MODES: Array<[string, unknown]> = [
    ["bogus", "bogus"],
    ["feil store bokstaver", "ENFORCE"],
    ["med etterhengt mellomrom", "enforce "],
    ["tom streng", ""],
    ["tall", 7],
    ["null", null],
    ["utelatt", undefined]
  ];

  it("hver ukjent verdi gir en vellykket switch (observe, ikke enforce) og nøyaktig én channel_binding_would_deny-rad i MÅLET med mode observe og kun de tre faste feltene", async () => {
    const cast = await fx.newCast();
    const source = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const sourceGrant = await fx.sourceGrant(fx.services(), cast, source, "signed");
    for (const [name, mode] of UNKNOWN_MODES) {
      const svc = fx.services({ orgOpts: { channelBindingMode: mode as never } });
      const watch = await fx.addOrg(cast, { deviceKind: "watch" });
      const outcome = await svc.orgs.switchOrg({ identity: sourceGrant.identity, grant: sourceGrant.grant, target_tenant_id: watch.tenant });
      expect(outcome.ok, name).toBe(true);
      const rows = await fx.auditRows(watch.tenant, "identity.channel_binding_would_deny");
      expect(rows, name).toHaveLength(1);
      expect(rows[0], name).toMatchObject({ decision: "ALLOW", reason: "channel_not_allowed_for_device_kind", person_id: cast.person });
      expect(rows[0]?.payload, name).toEqual({ mode: "observe", device_kind: expect.any(String), channel: "web" });
      expect(Object.keys(rows[0]?.payload ?? {}).sort(), name).toEqual(["channel", "device_kind", "mode"]);
      // ingen revisjonsrad i de to organisasjonene bærer en annen modus enn de to faste, og den rå ukjente teksten står ingen steder
      const everything = (await admin.query("SELECT type, reason, payload FROM audit_events WHERE tenant_id = ANY($1)", [[watch.tenant, source.tenant]])).rows as Array<{ payload: Record<string, unknown> | null }>;
      const modes = everything.map((row) => row.payload?.["mode"]).filter((value) => value !== undefined);
      expect(modes.length, name).toBeGreaterThan(0);
      expect(modes.every((value) => value === "observe" || value === "enforce"), name).toBe(true);
      if (mode === "bogus") expect(JSON.stringify(everything).includes("bogus")).toBe(false);
    }
  });

  it("kontroll: eksakt «enforce» nekter kanalen (ingen would_deny-rad, ingen grant i målet), og eksakt «observe» slipper den gjennom med en rad", async () => {
    const cast = await fx.newCast();
    const source = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const sourceGrant = await fx.sourceGrant(fx.services(), cast, source, "signed");

    const enforceTarget = await fx.addOrg(cast, { deviceKind: "watch" });
    const enforcing = fx.services({ binding: "enforce" });
    expect(await enforcing.orgs.switchOrg({ identity: sourceGrant.identity, grant: sourceGrant.grant, target_tenant_id: enforceTarget.tenant })).toEqual({ ok: false, code: "target_authorization_failed" });
    expect(await fx.auditRows(enforceTarget.tenant, "identity.channel_binding_would_deny")).toHaveLength(0);
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [enforceTarget.tenant])).toBe(0);

    const observeTarget = await fx.addOrg(cast, { deviceKind: "watch" });
    const observing = fx.services({ binding: "observe" });
    expect((await observing.orgs.switchOrg({ identity: sourceGrant.identity, grant: sourceGrant.grant, target_tenant_id: observeTarget.tenant })).ok).toBe(true);
    const rows = await fx.auditRows(observeTarget.tenant, "identity.channel_binding_would_deny");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ mode: "observe" });
  });
});

describe("C: MembershipCandidateCache: ugyldige alternativer gir standardene (levetid 5 s, 256 oppføringer)", () => {
  const BAD_TTL: Array<[string, unknown]> = [
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["NaN", Number.NaN],
    ["0", 0],
    ["0,5", 0.5],
    ["-1", -1],
    ["streng", "1000"],
    ["null", null],
    ["objekt", {}],
    ["utelatt", undefined]
  ];

  it("en levetid som ikke er et endelig tall >= 1 gir 5000 ms: oppføringen gjelder ved 4999 ms og er borte ved 5000 ms (Infinity gir aldri en cache uten utløp)", () => {
    for (const [name, ttlMs] of BAD_TTL) {
      const cache = new MembershipCandidateCache({ ttlMs: ttlMs as number });
      cache.set("p", ["t"], 1_000);
      expect(cache.get("p", 5_999), name).toEqual(["t"]);
      expect(cache.get("p", 6_000), name).toBeUndefined();
      expect(cache.size, name).toBe(0);
    }
  });

  it("en gyldig levetid brukes (også den minste, 1 ms), og en oppføring utløper nøyaktig ved levetiden", () => {
    const short = new MembershipCandidateCache({ ttlMs: 1 });
    short.set("p", ["t"], 100);
    expect(short.get("p", 100)).toEqual(["t"]);
    expect(short.get("p", 101)).toBeUndefined();
    const custom = new MembershipCandidateCache({ ttlMs: 20_000 });
    custom.set("p", ["t"], 0);
    expect(custom.get("p", 19_999)).toEqual(["t"]);
    expect(custom.get("p", 20_000)).toBeUndefined();
  });

  it("en størrelse som ikke er et positivt heltall gir 256: cachen vokser aldri uten grense, og de eldste byttes ut", () => {
    const BAD_SIZES: Array<[string, unknown]> = [
      ["Infinity", Number.POSITIVE_INFINITY],
      ["NaN", Number.NaN],
      ["0", 0],
      ["-1", -1],
      ["1,5", 1.5],
      ["streng", "3"],
      ["null", null],
      ["utelatt", undefined]
    ];
    for (const [name, maxEntries] of BAD_SIZES) {
      const cache = new MembershipCandidateCache({ maxEntries: maxEntries as number });
      for (let index = 0; index < 300; index += 1) cache.set(`p${index}`, ["t"], 10);
      expect(cache.size, name).toBe(256);
      expect(cache.get("p0", 11), name).toBeUndefined();
      expect(cache.get("p299", 11), name).toEqual(["t"]);
    }
  });

  it("en gyldig størrelse brukes (også den minste, 1)", () => {
    const one = new MembershipCandidateCache({ maxEntries: 1 });
    one.set("a", ["1"], 0);
    one.set("b", ["2"], 1);
    expect(one.size).toBe(1);
    expect(one.get("a", 2)).toBeUndefined();
    expect(one.get("b", 2)).toEqual(["2"]);
  });
});
