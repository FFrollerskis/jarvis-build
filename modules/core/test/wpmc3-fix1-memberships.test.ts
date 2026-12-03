import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { MembershipCandidateCache } from "@jarvis/core";
import { mc3Fixtures, startMc3Db, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC3 fiks-runde 1: `GET /me/memberships` (service-nivå, EKTE Postgres som runtime-rolle, RLS).
 *  A. den nåværende organisasjonen står ALLTID først og avkortes aldri bort (også når den sorterer sist, og når katalogen er full).
 *  B. stille avkorting er synlig: en kode-only advarsel (`mc_memberships_truncated`, uten id-er) ved full katalog (1000) og ved svartaket (100).
 *  C. kostnaden: det finnes INGEN eksisterende person -> tenants-oppløsning (alle oppslag er tenant-skopet), så en liten per-person TTL-cache (5 s, begrenset størrelse) avgrenser kandidatene til personens EGNE tenants mellom skanninger.
 *     Cachen er ALDRI autorisasjon: hver kandidat revalideres ferskt ved hvert kall, og `switch-org` bruker den aldri.
 */
let db: Mc3Db;
let admin: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("wpmc3fix1m");
  admin = db.admin;
  fx = mc3Fixtures(db, "fix1m");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

type Line = Record<string, unknown>;
const capture = (): { lines: Line[]; log: (line: Line) => void } => {
  const lines: Line[] = [];
  return { lines, log: (line) => { lines.push(line); } };
};
const truncated = (lines: Line[]): Line[] => lines.filter((l) => l["msg"] === "mc_memberships_truncated");

/** En pool som teller katalogoppslag og hvor mange transaksjoner (forbindelser) som tas. */
function countingPool(): { pool: pg.Pool; catalogCalls: () => number; connects: () => number; reset: () => void } {
  let catalog = 0;
  let connects = 0;
  const pool = {
    connect: async () => { connects += 1; return db.app.connect(); },
    query: (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("jarvis_list_all_tenant_ids")) catalog += 1;
      return (db.app.query as (...x: unknown[]) => unknown)(...args);
    }
  } as unknown as pg.Pool;
  return { pool, catalogCalls: () => catalog, connects: () => connects, reset: () => { catalog = 0; connects = 0; } };
}

describe("A: den nåværende organisasjonen er alltid først og aldri avkortet bort", () => {
  it("current står først selv om den sorterer sist; resten sortert på tenant-id", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix1m-a-zzz-current", profile: { relation: "owner_controlled" } });
    const others = [await fx.addOrg(cast, { tenantId: "t-fix1m-a-bbb" }), await fx.addOrg(cast, { tenantId: "t-fix1m-a-aaa" })];
    const src = await fx.sourceGrant(svc, cast, current, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    expect(list.map((m) => m.tenant_id)).toEqual([current.tenant, others[1]?.tenant, others[0]?.tenant]);
    expect(list.map((m) => m.current)).toEqual([true, false, false]);
  });

  it("over svartaket (100): current er med og først selv når den sorterer sist, resten er de første 99 etter tenant-id", async () => {
    const cap = capture();
    const svc = fx.services({ orgOpts: { log: cap.log } });
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix1m-b-zzz-current", profile: { relation: "owner_controlled" } });
    for (let i = 0; i < 104; i += 1) await fx.addOrg(cast, { tenantId: `t-fix1m-b-${String(i).padStart(3, "0")}` });
    const src = await fx.sourceGrant(svc, cast, current, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    expect(list).toHaveLength(100);
    expect(list[0]).toMatchObject({ tenant_id: current.tenant, current: true });
    expect(list.filter((m) => m.current)).toHaveLength(1);
    expect(list.slice(1).map((m) => m.tenant_id)).toEqual(Array.from({ length: 99 }, (_v, i) => `t-fix1m-b-${String(i).padStart(3, "0")}`));
    expect(new Set(list.map((m) => m.tenant_id)).size).toBe(100);
  });

  it("nøyaktig 100 organisasjoner: ingen avkorting, ingen advarsel", async () => {
    const cap = capture();
    const svc = fx.services({ orgOpts: { log: cap.log } });
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix1m-c-current", profile: { relation: "owner_controlled" } });
    for (let i = 0; i < 99; i += 1) await fx.addOrg(cast, { tenantId: `t-fix1m-c-${String(i).padStart(3, "0")}` });
    const src = await fx.sourceGrant(svc, cast, current, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    expect(list).toHaveLength(100);
    expect(truncated(cap.lines)).toEqual([]);
  });
});

describe("B: stille avkorting er synlig (kode-only advarsel uten id-er)", () => {
  it("svartaket: 101 brukbare organisasjoner gir 100 ut og én advarsel (reason list_capped, limit 100); ingen id-er i linjen", async () => {
    const cap = capture();
    const svc = fx.services({ orgOpts: { log: cap.log } });
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix1m-d-current", profile: { relation: "owner_controlled" } });
    for (let i = 0; i < 100; i += 1) await fx.addOrg(cast, { tenantId: `t-fix1m-d-${String(i).padStart(3, "0")}` });
    const src = await fx.sourceGrant(svc, cast, current, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    expect(list).toHaveLength(100);
    const warned = truncated(cap.lines);
    expect(warned).toEqual([{ msg: "mc_memberships_truncated", reason: "list_capped", limit: 100 }]);
    expect(JSON.stringify(cap.lines)).not.toContain("t-fix1m-d");
    expect(JSON.stringify(cap.lines)).not.toContain(cast.person);
  });

  it("standardloggeren er en JSON-linje på console.warn (ingen id-er) når ingen logger er injisert", async () => {
    const cast = await fx.newCast();
    const svc = fx.services();
    const current = await fx.addOrg(cast, { tenantId: "t-fix1m-e-current", profile: { relation: "owner_controlled" } });
    for (let i = 0; i < 100; i += 1) await fx.addOrg(cast, { tenantId: `t-fix1m-e-${String(i).padStart(3, "0")}` });
    const src = await fx.sourceGrant(svc, cast, current, "signed");
    const original = console.warn;
    const seen: string[] = [];
    console.warn = (...args: unknown[]) => { seen.push(args.map(String).join(" ")); };
    try {
      await svc.orgs.listMemberships(src.identity);
    } finally {
      console.warn = original;
    }
    expect(seen.map((s) => JSON.parse(s) as Line)).toEqual([{ msg: "mc_memberships_truncated", reason: "list_capped", limit: 100 }]);
  });
});

describe("C: kostnaden (per-person TTL-cache over kandidat-tenantene; aldri autorisasjon)", () => {
  async function member(cast: Cast, tenantId: string): Promise<Org> {
    return fx.addOrg(cast, { tenantId, profile: { relation: "owner_controlled" } });
  }

  it("innenfor 5 s skannes katalogen ikke på nytt: kun personens egne kandidat-tenants revalideres (få transaksjoner)", async () => {
    const counter = countingPool();
    const svc = fx.services({ orgPool: counter.pool });
    const cast = await fx.newCast();
    const a = await member(cast, "t-fix1m-f-a");
    await member(cast, "t-fix1m-f-b");
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT 't-fix1m-f-fyll-' || g, 'Fyll', 'business' FROM generate_series(1, 40) g");
    const src = await fx.sourceGrant(svc, cast, a, "signed");
    counter.reset();
    const t0 = 1_800_000_000_000;
    const first = await svc.orgs.listMemberships(src.identity, t0);
    expect(first.map((m) => m.tenant_id)).toEqual(["t-fix1m-f-a", "t-fix1m-f-b"]);
    expect(counter.catalogCalls()).toBe(1);
    expect(counter.connects()).toBeGreaterThanOrEqual(40);
    counter.reset();
    const second = await svc.orgs.listMemberships(src.identity, t0 + 4_999);
    expect(second).toEqual(first);
    expect(counter.catalogCalls()).toBe(0);
    expect(counter.connects()).toBe(2);
    // etter 5 s skannes katalogen på nytt
    counter.reset();
    await svc.orgs.listMemberships(src.identity, t0 + 5_000);
    expect(counter.catalogCalls()).toBe(1);
  });

  it("cachen gir aldri tilgang: et medlemskap som revokeres innenfor TTL er borte ved neste kall (fersk revalidering), mens et NYTT medlemskap først vises etter TTL", async () => {
    const counter = countingPool();
    const svc = fx.services({ orgPool: counter.pool });
    const cast = await fx.newCast();
    const a = await member(cast, "t-fix1m-g-a");
    await member(cast, "t-fix1m-g-b");
    const src = await fx.sourceGrant(svc, cast, a, "signed");
    const t0 = 1_800_000_100_000;
    expect((await svc.orgs.listMemberships(src.identity, t0)).map((m) => m.tenant_id)).toEqual(["t-fix1m-g-a", "t-fix1m-g-b"]);
    // b revokeres og en ny c opprettes, begge innenfor TTL
    await admin.query("UPDATE person_tenants SET status = 'revoked', status_reason = 'test' WHERE person_id = $1 AND tenant_id = 't-fix1m-g-b'", [cast.person]);
    await member(cast, "t-fix1m-g-c");
    counter.reset();
    expect((await svc.orgs.listMemberships(src.identity, t0 + 1_000)).map((m) => m.tenant_id)).toEqual(["t-fix1m-g-a"]);
    expect(counter.catalogCalls()).toBe(0);
    // etter TTL: katalogen skannes på nytt og den nye organisasjonen kommer med (b er fortsatt skjult)
    expect((await svc.orgs.listMemberships(src.identity, t0 + 6_000)).map((m) => m.tenant_id)).toEqual(["t-fix1m-g-a", "t-fix1m-g-c"]);
    expect(counter.catalogCalls()).toBe(1);
  });

  it("en treff fornyer ALDRI levetiden: levetiden regnes fra skanningen, så et nytt medlemskap vises senest 5 s etter den (selv med jevnlige kall i mellomtiden)", async () => {
    const counter = countingPool();
    const svc = fx.services({ orgPool: counter.pool });
    const cast = await fx.newCast();
    const a = await member(cast, "t-fix1m-g2-a");
    const src = await fx.sourceGrant(svc, cast, a, "signed");
    const t0 = 1_800_000_150_000;
    await svc.orgs.listMemberships(src.identity, t0);
    await member(cast, "t-fix1m-g2-b");
    expect((await svc.orgs.listMemberships(src.identity, t0 + 4_000)).map((m) => m.tenant_id)).toEqual(["t-fix1m-g2-a"]);
    counter.reset();
    // 5,5 s etter skanningen (1,5 s etter forrige treff): oppføringen er utløpt og katalogen skannes på nytt
    expect((await svc.orgs.listMemberships(src.identity, t0 + 5_500)).map((m) => m.tenant_id)).toEqual(["t-fix1m-g2-a", "t-fix1m-g2-b"]);
    expect(counter.catalogCalls()).toBe(1);
  });

  it("organisasjoner som slutter å ta imot sesjoner, og utløpte vinduer, skjules umiddelbart selv med varm cache", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await member(cast, "t-fix1m-h-a");
    await member(cast, "t-fix1m-h-b");
    await member(cast, "t-fix1m-h-c");
    const src = await fx.sourceGrant(svc, cast, a, "signed");
    const t0 = 1_800_000_200_000;
    expect((await svc.orgs.listMemberships(src.identity, t0)).map((m) => m.tenant_id)).toEqual(["t-fix1m-h-a", "t-fix1m-h-b", "t-fix1m-h-c"]);
    await admin.query("DELETE FROM organizations WHERE tenant_id = 't-fix1m-h-b'");
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ('org-h-b2', 't-fix1m-h-b', 'b', 'archived')");
    await admin.query("UPDATE person_tenants SET valid_to = now() - interval '1 minute' WHERE person_id = $1 AND tenant_id = 't-fix1m-h-c'", [cast.person]);
    expect((await svc.orgs.listMemberships(src.identity, t0 + 100)).map((m) => m.tenant_id)).toEqual(["t-fix1m-h-a"]);
  });

  it("cachen er pr person: en annen person ser aldri den første personens kandidater, og begge ser kun sine egne organisasjoner", async () => {
    const svc = fx.services();
    const p = await fx.newCast();
    const q = await fx.newCast();
    const a = await member(p, "t-fix1m-i-a");
    await member(p, "t-fix1m-i-b");
    const c = await member(q, "t-fix1m-i-c");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, 't-fix1m-i-b')", [q.person]);
    const srcP = await fx.sourceGrant(svc, p, a, "signed");
    const srcQ = await fx.sourceGrant(svc, q, c, "signed");
    const t0 = 1_800_000_300_000;
    expect((await svc.orgs.listMemberships(srcP.identity, t0)).map((m) => m.tenant_id)).toEqual(["t-fix1m-i-a", "t-fix1m-i-b"]);
    expect((await svc.orgs.listMemberships(srcQ.identity, t0 + 10)).map((m) => m.tenant_id)).toEqual(["t-fix1m-i-c", "t-fix1m-i-b"]);
    expect((await svc.orgs.listMemberships(srcP.identity, t0 + 20)).map((m) => m.tenant_id)).toEqual(["t-fix1m-i-a", "t-fix1m-i-b"]);
    expect((await svc.orgs.listMemberships(srcQ.identity, t0 + 30)).map((m) => m.tenant_id)).toEqual(["t-fix1m-i-c", "t-fix1m-i-b"]);
  });

  it("switch-org bruker aldri cachen: et medlemskap revokert innenfor TTL nektes av switchen, og en NY organisasjon kan byttes til umiddelbart", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await member(cast, "t-fix1m-j-a");
    const b = await member(cast, "t-fix1m-j-b");
    const src = await fx.sourceGrant(svc, cast, a, "signed");
    const t0 = 1_800_000_400_000;
    await svc.orgs.listMemberships(src.identity, t0);
    await admin.query("UPDATE person_tenants SET status = 'revoked', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [cast.person, b.tenant]);
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "target_membership_unusable" });
    const c = await member(cast, "t-fix1m-j-c");
    expect((await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: c.tenant })).ok).toBe(true);
  });

  it("den nåværende organisasjonen er alltid kandidat, også med en varm cache som ikke kjenner den", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await member(cast, "t-fix1m-k-a");
    const src = await fx.sourceGrant(svc, cast, a, "signed");
    const t0 = 1_800_000_500_000;
    await svc.orgs.listMemberships(src.identity, t0);
    // personen bytter til en ny organisasjon (opprettet etter at cachen ble varm) og ber om listen derfra
    const b = await member(cast, "t-fix1m-k-b");
    const srcB = await fx.sourceGrant(svc, cast, b, "signed");
    const list = await svc.orgs.listMemberships(srcB.identity, t0 + 1_000);
    expect(list[0]).toMatchObject({ tenant_id: "t-fix1m-k-b", current: true });
    expect(list.map((m) => m.tenant_id)).toEqual(["t-fix1m-k-b", "t-fix1m-k-a"]);
  });
});

describe("C1: en ukjent eierskapsrelasjon behandles som ekstern (fail closed)", () => {
  it("med CHECK-en midlertidig fjernet av admin: en organisasjon med en ukjent relasjon vises som external og krever step-up", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix1m-rel-current", profile: { relation: "owner_controlled" } });
    await fx.addOrg(cast, { tenantId: "t-fix1m-rel-odd" });
    await admin.query("ALTER TABLE organizations DROP CONSTRAINT organizations_relation_ck");
    try {
      await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('org-fix1m-rel-odd', 't-fix1m-rel-odd', 'odd', 'noe_annet')");
      const src = await fx.sourceGrant(svc, cast, current, "signed");
      const list = await svc.orgs.listMemberships(src.identity);
      expect(list.find((m) => m.tenant_id === "t-fix1m-rel-odd")).toMatchObject({ relation: "external", requires_step_up: true });
      expect(list.find((m) => m.tenant_id === current.tenant)).toMatchObject({ relation: "owner_controlled", requires_step_up: false });
    } finally {
      await admin.query("DELETE FROM organizations WHERE tenant_id = 't-fix1m-rel-odd'");
      await admin.query("ALTER TABLE organizations ADD CONSTRAINT organizations_relation_ck CHECK (ownership_relation IN ('owner_controlled', 'external'))");
    }
  });
});

describe("C2: MembershipCandidateCache (enhet)", () => {
  it("TTL: en oppføring gjelder til (og ikke med) ttl; utløpte oppføringer fjernes", () => {
    const cache = new MembershipCandidateCache({ ttlMs: 5000, maxEntries: 10 });
    cache.set("p1", ["t1", "t2"], 1000);
    expect(cache.get("p1", 1000)).toEqual(["t1", "t2"]);
    expect(cache.get("p1", 5999)).toEqual(["t1", "t2"]);
    expect(cache.get("p1", 6000)).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.get("ukjent", 0)).toBeUndefined();
  });

  it("begrenset størrelse: eldste oppføring byttes ut ved overskridelse, og en ny verdi for samme nøkkel erstatter den gamle", () => {
    const cache = new MembershipCandidateCache({ ttlMs: 5000, maxEntries: 3 });
    for (const [i, key] of ["p1", "p2", "p3", "p4", "p5"].entries()) cache.set(key, [`t${i}`], 100 + i);
    expect(cache.size).toBe(3);
    expect(cache.get("p1", 200)).toBeUndefined();
    expect(cache.get("p2", 200)).toBeUndefined();
    expect(cache.get("p3", 200)).toEqual(["t2"]);
    expect(cache.get("p5", 200)).toEqual(["t4"]);
    cache.set("p3", ["ny"], 300);
    expect(cache.size).toBe(3);
    expect(cache.get("p3", 300)).toEqual(["ny"]);
    // p3 er nå den nyeste: neste innsetting kaster ut p4
    cache.set("p6", ["t6"], 301);
    expect(cache.get("p4", 301)).toBeUndefined();
    expect(cache.get("p3", 301)).toEqual(["ny"]);
  });

  it("utløpte oppføringer fjernes ved innsetting før størrelsen telles; ugyldig konfigurasjon gir de trygge standardene (5 s, 256)", () => {
    const cache = new MembershipCandidateCache({ ttlMs: 1000, maxEntries: 2 });
    cache.set("p1", ["a"], 0);
    cache.set("p2", ["b"], 10);
    cache.set("p3", ["c"], 5000);
    expect(cache.size).toBe(1);
    expect(cache.get("p3", 5000)).toEqual(["c"]);
    const dflt = new MembershipCandidateCache({ ttlMs: Number.NaN, maxEntries: -1 });
    dflt.set("p", ["t"], 0);
    expect(dflt.get("p", 4999)).toEqual(["t"]);
    expect(dflt.get("p", 5000)).toBeUndefined();
    for (let i = 0; i < 300; i += 1) dflt.set(`p${i}`, ["t"], 10);
    expect(dflt.size).toBe(256);
  });

  it("kandidatlisten som gis ut er en kopi: å endre den ødelegger ikke cachen", () => {
    const cache = new MembershipCandidateCache({ ttlMs: 5000, maxEntries: 5 });
    cache.set("p", ["a", "b"], 0);
    const got = cache.get("p", 1) as string[];
    got.push("endret");
    expect(cache.get("p", 2)).toEqual(["a", "b"]);
  });
});

describe("D: full katalog (1000 inn): advarsel, og current er likevel med (denne blokken er sist: den fyller databasen med 1100 tenants)", () => {
  it("katalogen kappes ved 1000 (sortert på id): organisasjoner bak taket mangler, advarselen (catalog_full, limit 1000) står i loggen, og den nåværende organisasjonen er likevel først i svaret", async () => {
    const cap = capture();
    const svc = fx.services({ orgOpts: { log: cap.log } });
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "zzzz-fix1m-sist-i-rekken", profile: { relation: "owner_controlled" } });
    const beyond = await fx.addOrg(cast, { tenantId: "zzzy-fix1m-ogsa-bak-taket" });
    const early = await fx.addOrg(cast, { tenantId: "0000-fix1m-tidlig" });
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT 'aaa-fix1m-fyll-' || lpad(g::text, 5, '0'), 'Fyll', 'business' FROM generate_series(1, 1100) g");
    const src = await fx.sourceGrant(svc, cast, current, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    const ids = list.map((m) => m.tenant_id);
    expect(ids[0]).toBe(current.tenant);
    expect(ids).toContain(early.tenant);
    expect(ids).not.toContain(beyond.tenant); // bak katalogtaket: kjent begrensning (PARTIAL), synlig i loggen
    expect(truncated(cap.lines)).toEqual([{ msg: "mc_memberships_truncated", reason: "catalog_full", limit: 1000 }]);
    expect(JSON.stringify(cap.lines)).not.toContain("fix1m");
  }, 120_000);

  it("en katalog under taket gir ingen advarsel (kontroll)", async () => {
    // (tenants fra blokken over er fortsatt i databasen: bruk en egen tjeneste med en liten ekstern katalog via en pool som kun viser få tenants)
    const cap = capture();
    const cast = await fx.newCast();
    const svc = fx.services({
      orgOpts: { log: cap.log },
      orgPool: {
        connect: () => db.app.connect(),
        query: async (...args: unknown[]) => {
          if (typeof args[0] === "string" && args[0].includes("jarvis_list_all_tenant_ids")) return { rows: [{ tenant_id: "t-fix1m-liten" }] };
          return (db.app.query as (...x: unknown[]) => unknown)(...args);
        }
      } as unknown as pg.Pool
    });
    const current = await fx.addOrg(cast, { tenantId: "t-fix1m-liten", profile: { relation: "owner_controlled" } });
    const src = await fx.sourceGrant(fx.services(), cast, current, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    expect(list.map((m) => m.tenant_id)).toEqual(["t-fix1m-liten"]);
    expect(truncated(cap.lines)).toEqual([]);
  });
});
