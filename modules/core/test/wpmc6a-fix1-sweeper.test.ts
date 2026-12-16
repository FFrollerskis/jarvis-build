import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { ConnectionSweeper, DEFAULT_SWEEP_BATCH_SIZE, DEFAULT_SWEEP_LIMIT, type ConnectionInvalidReport, type SweepOutcome } from "../src/index.ts";
import { ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC6a fiks-runde 1 (A-L3): sveipet kommer forbi de første 200 levende radene. Før: `ORDER BY connection_id LIMIT 201`, ingen markør, så rad 201+ ble ALDRI gjennomgått (kun `truncated: true`). Nå: omganger (`batchSize`, standard 200) over en nøkkelmarkør
 * (`connection_id > siste`) innenfor ÉN kjøring, med `limit` som TOTALT tak (standard 5000), og `truncated` kun når taket nås mens flere rader finnes. Radene settes inn i bulk (pending, org-eid, verifisering utløpt: ÉN handling per rad, `verification_expired`) med de to hendelsene
 * registeret krever, så hver rad kan gjennomgås av det ekte sveipet og registeret.
 */
const ZERO: Omit<SweepOutcome, "tenant_id" | "scanned"> = { suspended: 0, revoked: 0, degraded: 0, recovered: 0, verification_expired: 0, provider_verifications_expired: 0, skipped: 0, failed: 0, unreadable: 0, truncated: false };
const outcomeOf = (o: SweepOutcome): Omit<SweepOutcome, "tenant_id"> => ({
  scanned: o.scanned, suspended: o.suspended, revoked: o.revoked, degraded: o.degraded, recovered: o.recovered, verification_expired: o.verification_expired,
  provider_verifications_expired: o.provider_verifications_expired, skipped: o.skipped, failed: o.failed, unreadable: o.unreadable, truncated: o.truncated
});

let kit: ConnectionsKit;
let tenantSeq = 0;
const invalid: ConnectionInvalidReport[] = [];

beforeAll(async () => {
  kit = await ConnectionsKit.start("fix1-sweep", []);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

async function freshTenant(): Promise<string> {
  const tenant = `tenant-fx${++tenantSeq}`;
  await kit.addTenant(tenant);
  return tenant;
}

/** Sveipets klokke: to timer frem, så fristene som ble satt en time frem er passert (en rad uten frist påvirkes ikke). */
const later = (): Date => new Date(Date.now() + 2 * 3_600_000);

const sweeperFor = (options: { limit?: number; batchSize?: number; pool?: pg.Pool } = {}): ConnectionSweeper =>
  new ConnectionSweeper(options.pool ?? kit.db.admin, kit.registry, kit.providers, {
    now: later, onInvalid: (r) => void invalid.push(r), ...(options.limit !== undefined ? { limit: options.limit } : {}), ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {})
  });

/** Teller `connect()`-kall mot sveipets EGEN pool: hver omgang er én kortlevd transaksjon, så antallet er antall omganger (+ én oppsummering når noe ble endret). */
function countingPool(pool: pg.Pool): { pool: pg.Pool; connects: () => number } {
  let n = 0;
  const wrapped = new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") return (...args: unknown[]) => { n += 1; return (target.connect as (...a: unknown[]) => unknown).apply(target, args); };
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
  return { pool: wrapped, connects: () => n };
}

/**
 * `n` levende rader (pending, org-eide) hvis verifisering har en frist en time frem i tid: registrert og verifisert gjennom de ekte databasevaktene (de to hendelsene registeret krever), satt inn i bulk. Sveipet kjøres med en klokke to timer frem (`later`),
 * så hver rad har ÉN handling (`verification_expired`). Rekkefølgen etter id er tilfeldig i forhold til opprettelsen (som i drift).
 */
async function bulkExpiring(tenant: string, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => `conn_${kit.srefId().slice(5)}`);
  const labels = ids.map(() => kit.label());
  await kit.txn(async (cl) => {
    await cl.query(
      `INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, status, data_class, created_by)
       SELECT t.id, $1, 'prod', 'organization_owned', 'slack', t.label, 'pending', 'BUSINESS_CONFIDENTIAL', 'system:test' FROM unnest($2::text[], $3::text[]) AS t(id, label)`,
      [tenant, ids, labels]
    );
    await cl.query(
      `INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor)
       SELECT 'ev-reg-' || t.id, $1, t.id, 'registered', NULL, 'pending', 'registered', 'system:test' FROM unnest($2::text[]) AS t(id)`,
      [tenant, ids]
    );
    await cl.query("UPDATE service_connections SET verification_status = 'verified', verification_expires_at = now() + interval '1 hour' WHERE tenant_id = $1 AND connection_id = ANY($2::text[])", [tenant, ids]);
    await cl.query(
      `INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor)
       SELECT 'ev-ver-' || t.id, $1, t.id, 'verified', 'pending', 'pending', 'verified', 'system:test' FROM unnest($2::text[]) AS t(id)`,
      [tenant, ids]
    );
  });
  return ids;
}

const idsInOrder = async (tenant: string): Promise<string[]> =>
  (await kit.db.admin.query("SELECT connection_id FROM service_connections WHERE tenant_id = $1 ORDER BY connection_id", [tenant])).rows.map((r: { connection_id: string }) => r.connection_id);
const expiredIds = async (tenant: string): Promise<string[]> =>
  (await kit.db.admin.query("SELECT connection_id FROM service_connections WHERE tenant_id = $1 AND verification_status = 'expired' ORDER BY connection_id", [tenant])).rows.map((r: { connection_id: string }) => r.connection_id);

describe("A: standardene", () => {
  it("omgangsstørrelsen er 200 og standardtaket er hevet over den (5000), så et standardsveip kommer forbi 200 rader", () => {
    expect(DEFAULT_SWEEP_BATCH_SIZE).toBe(200);
    expect(DEFAULT_SWEEP_LIMIT).toBe(5000);
    expect(DEFAULT_SWEEP_LIMIT).toBeGreaterThan(DEFAULT_SWEEP_BATCH_SIZE);
  });
});

describe("B: 205 og 450 rader", () => {
  it("205 levende rader: ALLE gjennomgås i ÉN kjøring (to omganger; rad 201-205 nås), truncated er false, og en ny kjøring er stille", async () => {
    const t = await freshTenant();
    await bulkExpiring(t, 205);
    const counted = countingPool(kit.db.admin);
    const out = await sweeperFor({ pool: counted.pool }).sweepTenant(t);
    expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 205, verification_expired: 205 });
    expect(counted.connects()).toBe(2 + 1); // to lese-omganger + oppsummeringen
    const all = await idsInOrder(t);
    expect(await expiredIds(t)).toEqual(all);
    expect(await kit.auditCount(t, "connection.swept")).toBe(1);

    const again = countingPool(kit.db.admin);
    expect(outcomeOf(await sweeperFor({ pool: again.pool }).sweepTenant(t))).toEqual({ ...ZERO, scanned: 205 });
    expect(again.connects()).toBe(2);
    expect(await kit.auditCount(t, "connection.swept")).toBe(1);
  }, 240_000);

  it("450 rader: tre omganger (200 + 200 + 50), ALLE gjennomgått; taket styrer truncated: 450 og 451 gir false, 449 og 200 og 1 gir true", async () => {
    const t = await freshTenant();
    await bulkExpiring(t, 450);
    const counted = countingPool(kit.db.admin);
    expect(outcomeOf(await sweeperFor({ pool: counted.pool }).sweepTenant(t))).toEqual({ ...ZERO, scanned: 450, verification_expired: 450 });
    expect(counted.connects()).toBe(3 + 1);
    expect(await expiredIds(t)).toEqual(await idsInOrder(t));
    for (const [limit, scanned, truncated] of [[451, 450, false], [450, 450, false], [449, 449, true], [200, 200, true], [1, 1, true]] as const) {
      expect(outcomeOf(await sweeperFor({ limit }).sweepTenant(t)), `limit ${limit}`).toEqual({ ...ZERO, scanned, truncated });
    }
  }, 240_000);

  it("taket nås: limit 300 av 450 sveiper de 300 FØRSTE etter id og lar de 150 siste stå urørt (truncated), og en kjøring med høyere tak tar resten", async () => {
    const t = await freshTenant();
    await bulkExpiring(t, 450);
    const all = await idsInOrder(t);
    expect(outcomeOf(await sweeperFor({ limit: 300 }).sweepTenant(t))).toEqual({ ...ZERO, scanned: 300, verification_expired: 300, truncated: true });
    expect(await expiredIds(t)).toEqual(all.slice(0, 300));
    expect(outcomeOf(await sweeperFor().sweepTenant(t))).toEqual({ ...ZERO, scanned: 450, verification_expired: 150 });
    expect(await expiredIds(t)).toEqual(all);
  }, 240_000);
});

describe("C: omganger, uleselige rader og grenser", () => {
  it("små omganger (batchSize 7) gir det samme som én stor; en uleselig rad teller mot taket og flytter markøren; de lesbare nås alle", async () => {
    const t = await freshTenant();
    await bulkExpiring(t, 23);
    const all = await idsInOrder(t);
    const bad = all[4]!; // blant de første ti etter id
    await kit.poison(bad, "created_at = 'infinity'");
    invalid.length = 0;
    const capped = countingPool(kit.db.admin);
    expect(outcomeOf(await sweeperFor({ limit: 10, batchSize: 7, pool: capped.pool }).sweepTenant(t))).toEqual({ ...ZERO, scanned: 9, unreadable: 1, verification_expired: 9, truncated: true });
    expect(capped.connects()).toBe(2 + 1);
    expect(invalid.some((r) => r.connection_id === bad)).toBe(true);
    expect(await expiredIds(t)).toEqual(all.slice(0, 10).filter((id) => id !== bad));

    invalid.length = 0;
    const full = countingPool(kit.db.admin);
    expect(outcomeOf(await sweeperFor({ batchSize: 7, pool: full.pool }).sweepTenant(t))).toEqual({ ...ZERO, scanned: 22, unreadable: 1, verification_expired: 13, truncated: false });
    expect(full.connects()).toBe(4 + 1); // 7 + 7 + 7 + 2 rader (23 i alt)
    expect(await expiredIds(t)).toEqual(all.filter((id) => id !== bad));
  }, 240_000);

  it("en omgang som treffer akkurat grensen (200 og 201 rader) gir riktig antall omganger: 200 rader er ÉN omgang, 201 rader er to", async () => {
    const t200 = await freshTenant();
    await bulkExpiring(t200, 200);
    const a = countingPool(kit.db.admin);
    expect(outcomeOf(await sweeperFor({ pool: a.pool }).sweepTenant(t200))).toEqual({ ...ZERO, scanned: 200, verification_expired: 200 });
    expect(a.connects()).toBe(1 + 1);
    const t201 = await freshTenant();
    await bulkExpiring(t201, 201);
    const b = countingPool(kit.db.admin);
    expect(outcomeOf(await sweeperFor({ pool: b.pool }).sweepTenant(t201))).toEqual({ ...ZERO, scanned: 201, verification_expired: 201 });
    expect(b.connects()).toBe(2 + 1);
  }, 240_000);

  it("ugyldig batchSize (0, negativ, brøk, NaN) faller tilbake på standard (200): ingen uendelig løkke, ingen tom omgang", async () => {
    const t = await freshTenant();
    await bulkExpiring(t, 205);
    await sweeperFor().sweepTenant(t);
    for (const batchSize of [0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const counted = countingPool(kit.db.admin);
      expect(outcomeOf(await sweeperFor({ batchSize, pool: counted.pool }).sweepTenant(t)), String(batchSize)).toEqual({ ...ZERO, scanned: 205 });
      expect(counted.connects(), String(batchSize)).toBe(2);
    }
  }, 240_000);

  it("limit 0: ingen rader leses, truncated er true når det finnes levende rader og false når tenanten er tom", async () => {
    const empty = await freshTenant();
    expect(outcomeOf(await sweeperFor({ limit: 0 }).sweepTenant(empty))).toEqual({ ...ZERO, scanned: 0 });
    const t = await freshTenant();
    await bulkExpiring(t, 3);
    expect(outcomeOf(await sweeperFor({ limit: 0 }).sweepTenant(t))).toEqual({ ...ZERO, scanned: 0, truncated: true });
    expect((await expiredIds(t)).length).toBe(0);
  });

  it("kun egen tenant leses: to tenanter med 30 rader hver gir 30 gjennomgåtte per sveip (og markøren krysser aldri tenanten)", async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    await bulkExpiring(a, 30);
    await bulkExpiring(b, 30);
    expect(outcomeOf(await sweeperFor({ batchSize: 4 }).sweepTenant(a))).toEqual({ ...ZERO, scanned: 30, verification_expired: 30 });
    expect((await expiredIds(b)).length).toBe(0);
  }, 120_000);

  it("en markør som ikke kan flyttes (rader uten connection_id) stopper omgangene med truncated=true i stedet for å gå i løkke", async () => {
    const queries: string[] = [];
    const client = {
      query: async (sql: string): Promise<{ rows: Array<Record<string, unknown>> }> => {
        queries.push(sql);
        return { rows: /FROM service_connections c/.test(sql) ? [{}, {}, {}, {}] : [] };
      },
      release: (): void => undefined
    };
    const stub = { connect: async () => client } as unknown as pg.Pool;
    invalid.length = 0;
    const out = await sweeperFor({ pool: stub, limit: 10, batchSize: 3 }).sweepTenant("tenant-stub");
    expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 0, unreadable: 3, truncated: true });
    expect(queries.filter((q) => /FROM service_connections c/.test(q))).toHaveLength(1);
  });
});

/**
 * Et `Date` hvis FØRSTE `getTime()` er ugyldig (NaN) og som deretter er en vanlig dato. Sveipet leser klokken i rekkefølgen: rotasjonsmålingen per rad (`rotationOf`, i leseomgangen) og SÅ planen (`planConnectionSweep`). Rotasjonsmålingen får altså et `now` den ikke kan lese
 * (`rotation_now_invalid`), mens planen ser en gyldig klokke: den eneste måten `rotationOf`s feilgren kan nås uten å gjøre hele sveipet ugyldig (en ugyldig klokke gjennom hele kjøringen får `planConnectionSweep` til å kaste for alle rader som ikke stoppes tidligere).
 */
class FirstReadInvalidDate extends Date {
  reads = 0;
  override getTime(): number {
    this.reads += 1;
    return this.reads === 1 ? Number.NaN : super.getTime();
  }
}

describe("C: en rotasjonsmåling som ikke lar seg lese er `stale` (degraded), aldri `ok` (B113 / A-SW-10)", () => {
  it("rotasjonsmålingen kaster (ugyldig klokke): raden får rotation_overdue (en MÅLING: degraded tillater fortsatt kall), og en ny kjøring med gyldig måling gir tilbake active", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t, connector_id: "slack" });
    const clock = new FirstReadInvalidDate();
    const sweeper = new ConnectionSweeper(kit.db.admin, kit.registry, kit.providers, { now: () => clock, onInvalid: (r) => void invalid.push(r) });
    const out = await sweeper.sweepTenant(t);
    expect(clock.reads, "klokken ble lest av både målingen og planen").toBeGreaterThanOrEqual(2);
    expect(outcomeOf(out)).toEqual({ ...ZERO, scanned: 1, degraded: 1 });
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("degraded");
    const degradeEvents = (await kit.registry.events(t, row.connection_id)).filter((e) => e.event_type === "degraded");
    expect(degradeEvents.map((e) => e.reason_code)).toEqual(["rotation_overdue"]);
    // måling, aldri sperre: med en gyldig måling er det ingen grunn lenger, og sveipet går tilbake til active
    expect(outcomeOf(await sweeperFor().sweepTenant(t))).toEqual({ ...ZERO, scanned: 1, recovered: 1 });
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("active");
  });

  it("kontrollen: en lesbar klokke gir en frisk rad ingen handling (så degraderingen over skyldes kun den uleselige målingen)", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t, connector_id: "slack" });
    const sweeper = new ConnectionSweeper(kit.db.admin, kit.registry, kit.providers, { now: () => new Date(), onInvalid: (r) => void invalid.push(r) });
    expect(outcomeOf(await sweeper.sweepTenant(t))).toEqual({ ...ZERO, scanned: 1 });
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("active");
  });
});
