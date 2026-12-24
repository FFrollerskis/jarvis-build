import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  OrgFactsTimeoutError, OrgRuntimeError, PgOrgFactsReader, createOrgRuntime, inOrgRuntime, installOrgRuntime, sweepTargets, withTenantTransaction,
  type OrgFactsReader, type OrgRuntime
} from "../src/index.ts";
import { timeboxedPool } from "../src/org-runtime/timebox.ts";
import { ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC9 del a, fiksrunde 1 (F1, reviewer B L1; repro D7 snudd): TIDSGRENSER PÅ FAKTALESINGENE mot ekte Postgres som RUNTIME-ROLLEN. En `ACCESS EXCLUSIVE`-lås holdt av en ANNEN forbindelse får hver av de tre lesingene til å feile typet (`org_facts_timeout`) i stedet for å henge,
 * SERVEREN avbryter setningen (ingen backend står igjen og venter mens låsen FORTSATT holdes: det skiller serversidegrensen fra den ytre timeren), forbindelsen frigjøres, og lesingene fungerer igjen når låsen slippes. Planleggeren er uendret: feilen er `unavailable` (`enforce` = feil i iterasjonen, kroppen
 * kjører ikke; `observe` = kroppen kjører én gang, ingen feil). Ingen stram tidtaking: tidsgrensen injiseres (250 ms) og tidsvilkåret er «langt under» 4 s.
 */
const PREFIX = "mc9fto";
const ROLE = `jarvis_${PREFIX}_rt`;
const SMALL_MS = 250;
const CAP_MS = 4_000;
const TENANT = "t-lock-a";
const OWNER_TENANT = "t-lock-owner";
const EXT_TENANT = "t-lock-ext";
const SWEEP = "memory-profile-sweep" as const;

let kit: ConnectionsKit;
let admin: pg.Pool;
let app: pg.Pool;

beforeAll(async () => {
  kit = await ConnectionsKit.start(PREFIX, []);
  admin = kit.db.admin;
  app = kit.db.app;
  for (const tenant of [TENANT, OWNER_TENANT]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ($1, $2, $2, 'owner_controlled')", [`org-${tenant}`, tenant]);
  }
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [EXT_TENANT]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ($1, $2, $2, 'external')", [`org-${EXT_TENANT}`, EXT_TENANT]);
}, 240_000);

let releaseRuntime: (() => void) | undefined;
afterEach(() => {
  releaseRuntime?.();
  releaseRuntime = undefined;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await kit?.stop();
});

/** Holder en `ACCESS EXCLUSIVE`-lås på `table` i en egen forbindelse mens `body` kjører (slippes alltid etterpå). */
async function withLock<T>(table: "organizations" | "tenants" | "service_connections", body: () => Promise<T>): Promise<T> {
  const locker = await admin.connect();
  try {
    await locker.query("BEGIN");
    await locker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    return await body();
  } finally {
    await locker.query("ROLLBACK").catch(() => undefined);
    locker.release();
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => Promise<boolean> | boolean, what: string, limitMs = 5_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(25);
  }
  throw new Error(`ventet forgjeves på: ${what}`);
}

/** Antall runtime-backender som VENTER på en lås akkurat nå (sett fra admin). */
const waitingOnLock = async (): Promise<number> =>
  Number((await admin.query("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = $1 AND wait_event_type = 'Lock'", [ROLE])).rows[0].n);

/** Ingen forbindelse er utlånt fra poolen (alle er tilbake som ledige) og ingen venter på en. */
const poolIsQuiet = (pool: pg.Pool): boolean => pool.totalCount === pool.idleCount && pool.waitingCount === 0;

const readerOf = (pool: pg.Pool): PgOrgFactsReader => new PgOrgFactsReader(pool, undefined, { timeoutMs: SMALL_MS });

const READS: ReadonlyArray<{ name: string; table: "organizations" | "tenants" | "service_connections"; read: (reader: PgOrgFactsReader) => Promise<unknown> }> = [
  { name: "readOrg (andre setning: organizations)", table: "organizations", read: (r) => r.readOrg(TENANT) },
  { name: "readOrg (første setning: tenants)", table: "tenants", read: (r) => r.readOrg(TENANT) },
  { name: "readExternalOwnerTenants (A6)", table: "organizations", read: (r) => r.readExternalOwnerTenants([TENANT, OWNER_TENANT]) },
  { name: "readConnections (MC6a-leseren)", table: "service_connections", read: (r) => r.readConnections({ tenant_id: TENANT, environment: "prod", connector_ids: ["stripe"], now: new Date() }) }
];

describe("WP-MC9 fiks 1 F1: en lås holdt av en annen forbindelse gir en typet feil, serveren avbryter, og forbindelsen frigjøres", () => {
  it.each(READS)("$name: feiler typet langt under grensen, ingen backend venter mens låsen FORTSATT holdes, poolen er stille, og lesingen fungerer når låsen slippes", async ({ table, read }) => {
    const reader = readerOf(app);
    await withLock(table, async () => {
      const started = Date.now();
      const err = await read(reader).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(OrgFactsTimeoutError);
      expect(err).toMatchObject({ code: "org_facts_timeout", message: "org_facts_timeout" });
      expect(Date.now() - started).toBeLessThan(CAP_MS);
      // SERVEREN har avbrutt setningen mens låsen FORTSATT holdes (ellers ville backenden stått og ventet til låsen slapp), og forbindelsen er frigjort
      await waitFor(async () => (await waitingOnLock()) === 0, "ingen runtime-backend venter på en lås");
      await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
    });
    await expect(read(reader)).resolves.toBeDefined();
    expect(poolIsQuiet(app)).toBe(true);
  }, 60_000);

  it("gjentatte feil (fem etter hverandre mot samme lås) lekker ingen forbindelse: poolen er stille og ingen backend står i en åpen transaksjon", async () => {
    const reader = readerOf(app);
    await withLock("organizations", async () => {
      for (let i = 0; i < 5; i += 1) await expect(reader.readOrg(TENANT)).rejects.toBeInstanceOf(OrgFactsTimeoutError);
      await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
      expect(await waitingOnLock()).toBe(0);
      const open = Number((await admin.query("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = $1 AND state LIKE 'idle in transaction%'", [ROLE])).rows[0].n);
      expect(open).toBe(0);
    });
  }, 60_000);

  it("en pool uten ledig forbindelse (ingen server involvert): alle tre lesingene avvises typet ved den ytre grensen, og de forlatte forsøkene tømmes uten feil når forbindelsen kommer tilbake", async () => {
    const small = new pg.Pool({ host: "127.0.0.1", port: kit.db.port, database: "jarvis_test", user: ROLE, password: "pw2", max: 1 });
    small.on("error", () => undefined);
    const held = await small.connect();
    try {
      const reader = readerOf(small);
      for (const { name, read } of READS.filter((r) => r.table !== "tenants")) {
        const started = Date.now();
        const err = await read(reader).then(() => undefined, (e: unknown) => e);
        expect(err, name).toBeInstanceOf(OrgFactsTimeoutError);
        expect(Date.now() - started, name).toBeLessThan(CAP_MS);
      }
    } finally {
      held.release();
      // de tre forlatte forsøkene kjører nå ferdig (kort, vellykket) og frigjør forbindelsen
      await waitFor(() => small.totalCount === small.idleCount && small.waitingCount === 0, "forlatte forsøk er tømt");
      await small.end();
    }
  }, 60_000);
});

describe("WP-MC9 fiks 1 F1: planleggeren er uendret: en hengende lesing er unavailable (enforce: feil i iterasjonen, observe: kroppen kjører én gang)", () => {
  const build = (mode: "observe" | "enforce", facts: OrgFactsReader, ownerTenants: string[] = [], connectionsMode: "off" | "enforce" = "off"): OrgRuntime =>
    createOrgRuntime({ pool: app, mode, environment: "prod", ownerTenants, connectionsMode, facts, signals: { emit: () => undefined }, log: () => undefined });
  const hangingFacts = (): PgOrgFactsReader => readerOf(app);

  it("enforce: plan() gir unavailable (tenanten blir i listen, ingen ekskludering), admit() gir unavailable, og en iterasjon kaster org_facts_unavailable UTEN at kroppen kjører; etter at låsen slippes kjører alt", async () => {
    const runtime = build("enforce", hangingFacts());
    releaseRuntime = installOrgRuntime(runtime);
    const body = vi.fn(async () => "kropp");
    await withLock("organizations", async () => {
      const started = Date.now();
      const plan = await runtime.plan(SWEEP, [TENANT]);
      expect(plan).toMatchObject({ targets: [TENANT], excluded: [], unavailable: [TENANT] });
      expect(await runtime.admit(SWEEP, TENANT)).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
      expect(await sweepTargets(SWEEP, async () => [TENANT])).toEqual([TENANT]);
      const failure = await inOrgRuntime(SWEEP, TENANT, body).then(() => undefined, (e: unknown) => e);
      expect(failure).toBeInstanceOf(OrgRuntimeError);
      expect(failure).toMatchObject({ code: "org_facts_unavailable", message: "org_runtime_error: org_facts_unavailable" });
      expect(body).not.toHaveBeenCalled();
      expect(Date.now() - started).toBeLessThan(CAP_MS * 2);
      await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
    });
    // låsen er sluppet: feilen ble ikke cachet, så neste iterasjon kjører kroppen
    expect(await runtime.plan(SWEEP, [TENANT])).toMatchObject({ targets: [TENANT], excluded: [], unavailable: [] });
    expect(await inOrgRuntime(SWEEP, TENANT, body)).toEqual({ ran: true, value: "kropp" });
    expect(body).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("observe: samme lås gir ingen feil og ingen endring: sweepTargets gir hele den gamle listen, og kroppen kjører NØYAKTIG én gang", async () => {
    const runtime = build("observe", hangingFacts());
    releaseRuntime = installOrgRuntime(runtime);
    const body = vi.fn(async () => "kropp");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await withLock("organizations", async () => {
      const started = Date.now();
      expect(await sweepTargets(SWEEP, async () => [TENANT, OWNER_TENANT])).toEqual([TENANT, OWNER_TENANT]);
      expect(await inOrgRuntime(SWEEP, TENANT, body)).toEqual({ ran: true, value: "kropp" });
      expect(body).toHaveBeenCalledTimes(1);
      expect(Date.now() - started).toBeLessThan(CAP_MS * 3);
      await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
    });
    expect(errors).not.toHaveBeenCalled();
  }, 60_000);

  /** Org-faktaene er kjent uten databaselesing (eierkontrollert): en lås på `organizations` ville ellers også stanset `readOrg`, og testen skal vise at det er A6-lesingen alene som er avgrenset. */
  const knownOrg = { tenant_kind: "business", profile: { ownership_relation: "owner_controlled", lifecycle_state: "active" } } as const;
  const onlyA6Real = (real: PgOrgFactsReader): OrgFactsReader => ({
    readOrg: async () => knownOrg,
    readExternalOwnerTenants: (owners) => real.readExternalOwnerTenants(owners),
    readConnections: async () => ({ kind: "legacy" })
  });

  it("A6: en hengende lesing av owner_tenants gir unavailable for owner-tenanten, mens en tenant utenfor owner_tenants er uberørt (A6 leses ikke for den)", async () => {
    const runtime = build("enforce", onlyA6Real(hangingFacts()), [OWNER_TENANT]);
    await withLock("organizations", async () => {
      const started = Date.now();
      expect(await runtime.admit(SWEEP, OWNER_TENANT)).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
      expect((await runtime.admit(SWEEP, TENANT)).kind).toBe("include");
      expect(Date.now() - started).toBeLessThan(CAP_MS);
      await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
    });
    // låsen er sluppet (feilen ble ikke cachet): A6-lesingen fungerer og tenanten tas med
    expect((await runtime.admit(SWEEP, OWNER_TENANT)).kind).toBe("include");
  }, 60_000);

  it("V3: en hengende lesing av MC6a-tilkoblingene (eierkontrollert org med sveipets connector, MC6a enforce) gir unavailable KUN for den tenanten; en ekstern org i samme liste ekskluderes uavhengig av det, og alt tas med når låsen er sluppet", async () => {
    const runtime = build("enforce", hangingFacts(), [], "enforce");
    releaseRuntime = installOrgRuntime(runtime);
    await withLock("service_connections", async () => {
      const started = Date.now();
      expect(await runtime.admit("stripe-payment-sync", TENANT)).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
      expect(await runtime.admit("stripe-payment-sync", EXT_TENANT)).toEqual({ kind: "exclude", code: "external_org_shared_credential" });
      expect(await runtime.plan("stripe-payment-sync", [TENANT, EXT_TENANT])).toMatchObject({
        targets: [TENANT], excluded: [{ tenant_id: EXT_TENANT, code: "external_org_shared_credential" }], unavailable: [TENANT]
      });
      // enforce innsnevrer listen: den utilgjengelige blir stående (feiler per iterasjon), den ekskluderte fjernes
      expect(await sweepTargets("stripe-payment-sync", async () => [TENANT, EXT_TENANT])).toEqual([TENANT]);
      expect(Date.now() - started).toBeLessThan(CAP_MS * 2);
      await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
    });
    expect((await runtime.admit("stripe-payment-sync", TENANT)).kind).toBe("include");
  }, 60_000);

  it("V3 i observe: samme hengende lesing endrer ingenting: sweepTargets gir HELE den gamle listen (også den eksterne orgen som ville blitt ekskludert), og ingenting feiler", async () => {
    const runtime = build("observe", hangingFacts(), [], "enforce");
    releaseRuntime = installOrgRuntime(runtime);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await withLock("service_connections", async () => {
      expect(await sweepTargets("stripe-payment-sync", async () => [TENANT, EXT_TENANT])).toEqual([TENANT, EXT_TENANT]);
      expect(await inOrgRuntime("stripe-payment-sync", TENANT, async () => "kropp")).toEqual({ ran: true, value: "kropp" });
      await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
    });
    expect(errors).not.toHaveBeenCalled();
  }, 60_000);
});

describe("WP-MC9 fiks 1 F1: serversidegrensene (timeboxedPool) mot ekte Postgres, med atskilte verdier slik at hver av dem er observerbar", () => {
  const LIMITS = { lockTimeoutMs: 250, statementTimeoutMs: 1_500 } as const;

  it("lock_timeout alene avbryter en låsventing (SQLSTATE 55P03, ikke 57014), og statement_timeout alene avbryter en treg setning uten låsventing (57014)", async () => {
    const pool = timeboxedPool(app, LIMITS);
    await withLock("organizations", async () => {
      const err = await withTenantTransaction(pool, TENANT, (c) => c.query("SELECT 1 FROM organizations")).then(() => undefined, (e: unknown) => e);
      expect(err).toMatchObject({ code: "55P03" });
    });
    const slow = await withTenantTransaction(pool, TENANT, (c) => c.query("SELECT pg_sleep(8)")).then(() => undefined, (e: unknown) => e);
    expect(slow).toMatchObject({ code: "57014" });
    await waitFor(() => poolIsQuiet(app), "ingen utlånt forbindelse i poolen");
  }, 60_000);

  it("grensene gjelder transaksjonen (current_setting viser dem) og lekker ikke: etterpå står begge på 0 i samme forbindelse", async () => {
    const single = new pg.Pool({ host: "127.0.0.1", port: kit.db.port, database: "jarvis_test", user: ROLE, password: "pw2", max: 1 });
    single.on("error", () => undefined);
    try {
      const inside = await withTenantTransaction(timeboxedPool(single, LIMITS), TENANT, async (c) =>
        (await c.query("SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout")).rows[0]);
      expect(inside).toEqual({ lock_timeout: "250ms", statement_timeout: "1500ms" });
      const after = (await single.query("SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout")).rows[0];
      expect(after).toEqual({ lock_timeout: "0", statement_timeout: "0" });
      expect(single.totalCount).toBe(1);
      // og samme forbindelse uten den innpakkede poolen har ingen grenser (innpakningen er ikke global)
      const plain = await withTenantTransaction(single, TENANT, async (c) => (await c.query("SELECT current_setting('statement_timeout') AS statement_timeout")).rows[0]);
      expect(plain).toEqual({ statement_timeout: "0" });
    } finally {
      await single.end();
    }
  }, 60_000);

});
