import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionReader } from "../src/connections/types.ts";
import {
  ORG_FACTS_TIMEOUT_BOUNDS, ORG_FACTS_TIMEOUT_MS, OrgFactsConfigError, OrgFactsTimeoutError, PgOrgFactsReader
} from "../src/index.ts";
import { assertOrgFactsTimeout, boundedFactsRead, orgFactsDbLimits, timeboxedPool } from "../src/org-runtime/timebox.ts";

/**
 * WP-MC9 del a, fiksrunde 1 (F1, reviewer B L1): TIDSGRENSER PÅ FAKTALESINGENE, rene tester (ingen database; falsk pool/klient). Mot ekte Postgres (lås holdt av en annen forbindelse, serveren som avbryter, forbindelsen som frigjøres) ligger det i `wpmc9-facts-timeout-db.test.ts`.
 * Her: den ytre grensen (leser/pool som aldri løser), timeren som alltid ryddes, grenseverdiene og validering, rekkefølgen (grensene er FØRSTE setning etter BEGIN), og at kun serverens egne tidsavbrudd (55P03/57014) gjøres om til den typede feilen.
 */
const TENANT_SET_CONFIG = "SELECT set_config('jarvis.tenant_id', $1, true)";
const LIMITS_SQL = "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)";
const KIND_SQL = "SELECT kind FROM tenants WHERE tenant_id = $1";
const PROFILE_SQL = "SELECT ownership_relation, lifecycle_state FROM organizations WHERE tenant_id = $1";
const OWNER_SQL = "SELECT ownership_relation FROM organizations WHERE tenant_id = $1";

interface Call {
  readonly text: string;
  readonly params: readonly unknown[] | undefined;
}

interface FakeOptions {
  /** Radene en spørring gir (standard: ingen). */
  readonly rows?: (text: string, params: readonly unknown[] | undefined) => unknown[];
  /** En feil en spørring kaster (standard: ingen). */
  readonly fail?: (text: string) => unknown;
  /** `pool.connect()` løser aldri (poolen er tom). */
  readonly connectNever?: boolean;
}

function fakePool(options: FakeOptions = {}): { pool: pg.Pool; calls: Call[]; released: () => number; connects: () => number } {
  const calls: Call[] = [];
  let released = 0;
  let connects = 0;
  const client = {
    query: async (text: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }> => {
      calls.push({ text, params });
      const failure = options.fail?.(text);
      if (failure !== undefined) throw failure;
      return { rows: options.rows?.(text, params) ?? [] };
    },
    release: (): void => {
      released += 1;
    }
  };
  const pool = {
    connect: (): Promise<unknown> => {
      connects += 1;
      return options.connectNever === true ? new Promise(() => undefined) : Promise.resolve(client);
    },
    totalCount: 7,
    idleCount: 3,
    end: async function (this: unknown): Promise<unknown> {
      return this;
    }
  };
  return { pool: pool as unknown as pg.Pool, calls, released: () => released, connects: () => connects };
}

const texts = (calls: readonly Call[]): string[] => calls.map((c) => c.text);
const dbError = (code: string | undefined, message = "databasetekst som aldri skal vises"): Error => Object.assign(new Error(message), code === undefined ? {} : { code });

afterEach(() => {
  vi.useRealTimers();
});

describe("WP-MC9 fiks 1 F1: konstanter, validering og serversidegrenser", () => {
  it("standarden er 5 s, grensene er heltall 1..60000, og lock_timeout er halve tidsgrensen (minst 1 ms) mens statement_timeout er hele", () => {
    expect(ORG_FACTS_TIMEOUT_MS).toBe(5_000);
    expect(ORG_FACTS_TIMEOUT_BOUNDS).toEqual({ min: 1, max: 60_000 });
    expect(Object.isFrozen(ORG_FACTS_TIMEOUT_BOUNDS)).toBe(true);
    expect(orgFactsDbLimits(ORG_FACTS_TIMEOUT_MS)).toEqual({ lockTimeoutMs: 2_500, statementTimeoutMs: 5_000 });
    expect(orgFactsDbLimits(1_000)).toEqual({ lockTimeoutMs: 500, statementTimeoutMs: 1_000 });
    expect(orgFactsDbLimits(250)).toEqual({ lockTimeoutMs: 125, statementTimeoutMs: 250 });
    expect(orgFactsDbLimits(3)).toEqual({ lockTimeoutMs: 1, statementTimeoutMs: 3 });
    expect(orgFactsDbLimits(1)).toEqual({ lockTimeoutMs: 1, statementTimeoutMs: 1 });
    expect(orgFactsDbLimits(60_000)).toEqual({ lockTimeoutMs: 30_000, statementTimeoutMs: 60_000 });
  });

  it("gyldige tidsgrenser (1, 250, 60000) godtas; alt annet kaster OrgFactsConfigError(timeout_invalid) med fast melding", () => {
    for (const ok of [1, 2, 250, 5_000, 59_999, 60_000]) expect(() => assertOrgFactsTimeout(ok), `ok ${ok}`).not.toThrow();
    for (const bad of [0, -1, -250, 0.5, 1.5, 250.001, 60_001, 1_000_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "250" as unknown as number, null as unknown as number]) {
      let thrown: unknown;
      try {
        assertOrgFactsTimeout(bad);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `bad ${String(bad)}`).toBeInstanceOf(OrgFactsConfigError);
      expect(thrown).toMatchObject({ code: "timeout_invalid", message: "org_facts_config_invalid: timeout_invalid", name: "OrgFactsConfigError" });
    }
  });

  it("PgOrgFactsReader validerer injisert tidsgrense i konstruktøren (ingen pool-bruk før), og usatt gir standarden", () => {
    const { pool, connects } = fakePool();
    for (const bad of [0, -5, 1.5, 60_001, Number.NaN]) expect(() => new PgOrgFactsReader(pool, undefined, { timeoutMs: bad }), `bad ${bad}`).toThrow(OrgFactsConfigError);
    expect(() => new PgOrgFactsReader(pool, undefined, { timeoutMs: 1 })).not.toThrow();
    expect(() => new PgOrgFactsReader(pool, undefined, { timeoutMs: 60_000 })).not.toThrow();
    expect(() => new PgOrgFactsReader(pool)).not.toThrow();
    expect(() => new PgOrgFactsReader(pool, undefined, {})).not.toThrow();
    expect(connects()).toBe(0);
  });

  it("OrgFactsTimeoutError har fast kode og fast melding (aldri tenant eller DB-tekst)", () => {
    const err = new OrgFactsTimeoutError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ code: "org_facts_timeout", message: "org_facts_timeout", name: "OrgFactsTimeoutError" });
  });
});

describe("WP-MC9 fiks 1 F1: grensene er FØRSTE setning etter BEGIN i hver transaksjon, for alle tre lesingene", () => {
  it("readOrg: BEGIN, grenser (lock = T/2, statement = T), SÅ tenant-konteksten, spørringene og COMMIT", async () => {
    const { pool, calls, released } = fakePool({ rows: (text) => (text === KIND_SQL ? [{ kind: "business" }] : []) });
    const facts = await new PgOrgFactsReader(pool, undefined, { timeoutMs: 1_000 }).readOrg("t-a");
    expect(facts).toEqual({ tenant_kind: "business", profile: null });
    expect(texts(calls)).toEqual(["BEGIN", LIMITS_SQL, TENANT_SET_CONFIG, KIND_SQL, PROFILE_SQL, "COMMIT"]);
    expect(calls[1]?.params).toEqual(["500ms", "1000ms"]);
    expect(calls[2]?.params).toEqual(["t-a"]);
    expect(released()).toBe(1);
  });

  it("standardgrensen gir 2500 ms og 5000 ms", async () => {
    const { pool, calls } = fakePool({ rows: (text) => (text === KIND_SQL ? [{ kind: "person" }] : []) });
    await new PgOrgFactsReader(pool).readOrg("t-a");
    expect(calls[1]?.text).toBe(LIMITS_SQL);
    expect(calls[1]?.params).toEqual(["2500ms", "5000ms"]);
  });

  it("readExternalOwnerTenants: HVER eier-tenant får sin egen transaksjon med grensene først", async () => {
    const { pool, calls, released } = fakePool({ rows: (text, params) => (text === OWNER_SQL && params?.[0] === "t-b" ? [{ ownership_relation: "external" }] : []) });
    const external = await new PgOrgFactsReader(pool, undefined, { timeoutMs: 400 }).readExternalOwnerTenants(["t-a", "t-b"]);
    expect(external).toEqual(["t-b"]);
    expect(texts(calls)).toEqual(["BEGIN", LIMITS_SQL, TENANT_SET_CONFIG, OWNER_SQL, "COMMIT", "BEGIN", LIMITS_SQL, TENANT_SET_CONFIG, OWNER_SQL, "COMMIT"]);
    expect(calls.filter((c) => c.text === LIMITS_SQL).map((c) => c.params)).toEqual([["200ms", "400ms"], ["200ms", "400ms"]]);
    expect(released()).toBe(2);
  });

  it("readConnections (standardleseren over den tidsboksede poolen): BEGIN, grenser, tenant-kontekst, kandidatspørringen, COMMIT", async () => {
    const { pool, calls, released } = fakePool();
    const read = await new PgOrgFactsReader(pool, undefined, { timeoutMs: 600 }).readConnections({ tenant_id: "t-a", environment: "prod", connector_ids: ["stripe"], now: new Date("2026-06-01T10:00:00Z") });
    expect(read).toEqual({ kind: "legacy" });
    expect(texts(calls).slice(0, 3)).toEqual(["BEGIN", LIMITS_SQL, TENANT_SET_CONFIG]);
    expect(calls[1]?.params).toEqual(["300ms", "600ms"]);
    expect(texts(calls).at(-1)).toBe("COMMIT");
    expect(released()).toBe(1);
  });

  it("feiler selve grensesetningen, ruller transaksjonen tilbake, frigjør forbindelsen og kjører ingen flere setninger (feilen passerer uendret)", async () => {
    const boom = new Error("grensene kunne ikke settes");
    const { pool, calls, released } = fakePool({ fail: (text) => (text === LIMITS_SQL ? boom : undefined) });
    await expect(new PgOrgFactsReader(pool, undefined, { timeoutMs: 1_000 }).readOrg("t-a")).rejects.toBe(boom);
    expect(texts(calls)).toEqual(["BEGIN", LIMITS_SQL, "ROLLBACK"]);
    expect(released()).toBe(1);
  });

  it("BEGIN-gjenkjenningen: kun en tekststreng som STARTER med BEGIN (store/små bokstaver, innledende blanke, tillegg som ISOLATION LEVEL) utløser grensene, og BEGIN-resultatet returneres uendret", async () => {
    const sentinel = { rows: [], marker: "begin-result" };
    const seen: string[] = [];
    const client = {
      query: async (text: unknown): Promise<unknown> => {
        seen.push(typeof text === "string" ? text : "<ikke-tekst>");
        return sentinel;
      },
      release: (): void => undefined
    };
    const pool = timeboxedPool({ connect: async () => client } as unknown as pg.Pool, { lockTimeoutMs: 11, statementTimeoutMs: 22 });
    const c = await pool.connect();
    for (const begin of ["BEGIN", "begin", "  BEGIN", "\nBEGIN ISOLATION LEVEL SERIALIZABLE", "Begin;"]) {
      seen.length = 0;
      expect(await c.query(begin), begin).toBe(sentinel);
      expect(seen, begin).toEqual([begin, LIMITS_SQL]);
    }
    for (const other of ["BEGINNING", "COMMIT", "ROLLBACK", "SAVEPOINT a", "SELECT 'BEGIN'", "xBEGIN", "SELECT 1; BEGIN"]) {
      seen.length = 0;
      await c.query(other);
      expect(seen, other).toEqual([other]);
    }
    seen.length = 0;
    await c.query({ text: "BEGIN" } as unknown as string);
    expect(seen).toEqual(["<ikke-tekst>"]);
  });

  it("timeboxedPool: connect() i callback-form og pool.query kaster TypeError(org_facts_pool_unsupported) (aldri en grenseløs vei); resten (tellere, metoder) går rett til den ekte poolen", async () => {
    const { pool: real, connects } = fakePool();
    const pool = timeboxedPool(real, { lockTimeoutMs: 1, statementTimeoutMs: 2 });
    expect(() => pool.query("SELECT 1")).toThrow(new TypeError("org_facts_pool_unsupported"));
    expect(() => (pool.connect as unknown as (cb: () => void) => void)(() => undefined)).toThrow(new TypeError("org_facts_pool_unsupported"));
    expect(connects()).toBe(0);
    expect(pool.totalCount).toBe(7);
    expect(pool.idleCount).toBe(3);
    // metoder bindes til den ekte poolen (this = den ekte poolen, ikke proxyen)
    const bound = pool.end as unknown as () => Promise<unknown>;
    expect(await bound()).toBe(real);
  });
});

describe("WP-MC9 fiks 1 F1: den ytre grensen (pool/leser som aldri løser) og timeren som alltid ryddes", () => {
  const settle = (promise: Promise<unknown>): { outcome: () => unknown; settled: () => boolean } => {
    let done = false;
    let outcome: unknown;
    promise.then((v) => { done = true; outcome = v; }, (e: unknown) => { done = true; outcome = e; });
    return { outcome: () => outcome, settled: () => done };
  };

  const READS: ReadonlyArray<readonly [string, (reader: PgOrgFactsReader) => Promise<unknown>]> = [
    ["readOrg", (r) => r.readOrg("t-a")],
    ["readExternalOwnerTenants", (r) => r.readExternalOwnerTenants(["t-a"])],
    ["readConnections", (r) => r.readConnections({ tenant_id: "t-a", environment: "prod", connector_ids: ["stripe"], now: new Date() })]
  ];

  it.each(READS)("%s: en pool som aldri gir en forbindelse avvises med OrgFactsTimeoutError nøyaktig ved tidsgrensen (ikke før), og timeren er ryddet", async (_name, read) => {
    vi.useFakeTimers();
    const { pool } = fakePool({ connectNever: true });
    const state = settle(read(new PgOrgFactsReader(pool, undefined, { timeoutMs: 1_000 })));
    await vi.advanceTimersByTimeAsync(999);
    expect(state.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled()).toBe(true);
    expect(state.outcome()).toBeInstanceOf(OrgFactsTimeoutError);
    expect(state.outcome()).toMatchObject({ code: "org_facts_timeout", message: "org_facts_timeout" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tidsgrensen som injiseres er den som gjelder (200 ms avviser ved 200 ms, ikke ved standarden 5000 ms)", async () => {
    vi.useFakeTimers();
    const { pool } = fakePool({ connectNever: true });
    const state = settle(new PgOrgFactsReader(pool, undefined, { timeoutMs: 200 }).readOrg("t-a"));
    await vi.advanceTimersByTimeAsync(199);
    expect(state.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled()).toBe(true);
    const standard = settle(new PgOrgFactsReader(pool).readOrg("t-a"));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(standard.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(standard.settled()).toBe(true);
    expect(standard.outcome()).toBeInstanceOf(OrgFactsTimeoutError);
  });

  it("en injisert connection-leser som aldri løser er også avgrenset av den ytre grensen (readConnections)", async () => {
    vi.useFakeTimers();
    const never: ConnectionReader = { candidates: () => new Promise(() => undefined), providerRows: () => new Promise(() => undefined) };
    const { pool } = fakePool();
    const state = settle(new PgOrgFactsReader(pool, never, { timeoutMs: 700 }).readConnections({ tenant_id: "t-a", environment: "prod", connector_ids: ["stripe"], now: new Date() }));
    await vi.advanceTimersByTimeAsync(699);
    expect(state.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.outcome()).toBeInstanceOf(OrgFactsTimeoutError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("en vellykket lesing rydder timeren (ingen hengende timer holder prosessen oppe) og gir resultatet", async () => {
    vi.useFakeTimers();
    const { pool } = fakePool({ rows: (text) => (text === KIND_SQL ? [{ kind: "business" }] : []) });
    const reader = new PgOrgFactsReader(pool, undefined, { timeoutMs: 1_000 });
    await expect(reader.readOrg("t-a")).resolves.toEqual({ tenant_kind: "business", profile: null });
    expect(vi.getTimerCount()).toBe(0);
    await expect(reader.readExternalOwnerTenants(["t-a"])).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await expect(reader.readConnections({ tenant_id: "t-a", environment: "prod", connector_ids: [], now: new Date() })).resolves.toEqual({ kind: "legacy" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("en feil som ikke er et serveravbrudd passerer UENDRET (samme objekt) og timeren er ryddet", async () => {
    vi.useFakeTimers();
    const boom = dbError("08006", "brudd mot vert 10.0.0.9 port 5432");
    const { pool } = fakePool({ fail: (text) => (text === KIND_SQL ? boom : undefined) });
    await expect(new PgOrgFactsReader(pool, undefined, { timeoutMs: 1_000 }).readOrg("t-a")).rejects.toBe(boom);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("serverens egne tidsavbrudd (55P03 lock_timeout, 57014 statement_timeout) blir den typede feilen uten DB-tekst; andre SQLSTATE, manglende kode og ikke-objekter røres ikke", async () => {
    for (const code of ["55P03", "57014"]) {
      const { pool } = fakePool({ fail: (text) => (text === KIND_SQL ? dbError(code, "canceling statement due to lock timeout på relasjon organizations") : undefined) });
      const err = await new PgOrgFactsReader(pool, undefined, { timeoutMs: 1_000 }).readOrg("t-a").then(() => undefined, (e: unknown) => e);
      expect(err, code).toBeInstanceOf(OrgFactsTimeoutError);
      expect(JSON.stringify(err), code).not.toContain("organizations");
      expect((err as Error).message, code).toBe("org_facts_timeout");
    }
    for (const other of ["57P01", "40001", "23505", "55000", "08006", "57015", "", "55P0", "55P033"]) {
      const boom = dbError(other);
      const { pool } = fakePool({ fail: (text) => (text === KIND_SQL ? boom : undefined) });
      await expect(new PgOrgFactsReader(pool, undefined, { timeoutMs: 1_000 }).readOrg("t-a"), other).rejects.toBe(boom);
    }
    const noCode = dbError(undefined, "canceling statement due to statement timeout");
    const { pool: p1 } = fakePool({ fail: (text) => (text === KIND_SQL ? noCode : undefined) });
    await expect(new PgOrgFactsReader(p1, undefined, { timeoutMs: 1_000 }).readOrg("t-a")).rejects.toBe(noCode);
    const { pool: p2 } = fakePool({ fail: (text) => (text === KIND_SQL ? "55P03" : undefined) });
    await expect(new PgOrgFactsReader(p2, undefined, { timeoutMs: 1_000 }).readOrg("t-a")).rejects.toBe("55P03");
    // en kastet `null` (ikke et objekt) har ingen kode og røres ikke
    await expect(boundedFactsRead(1_000, async () => { throw null; })).rejects.toBeNull();
  });

  it("boundedFactsRead direkte: en synkron feil fra read() blir en avvisning, et resultat gis uendret, og en sen avvisning etter tidsavbruddet gir ingen uhåndtert feil", async () => {
    vi.useFakeTimers();
    await expect(boundedFactsRead(500, () => { throw new Error("synkron"); })).rejects.toThrow("synkron");
    expect(vi.getTimerCount()).toBe(0);
    await expect(boundedFactsRead(500, async () => "verdi")).resolves.toBe("verdi");
    expect(vi.getTimerCount()).toBe(0);
    let rejectLate: (e: Error) => void = () => undefined;
    const late = new Promise<never>((_, reject) => { rejectLate = reject; });
    const state = settle(boundedFactsRead(500, () => late));
    await vi.advanceTimersByTimeAsync(500);
    expect(state.outcome()).toBeInstanceOf(OrgFactsTimeoutError);
    rejectLate(new Error("sen serverfeil"));
    await vi.advanceTimersByTimeAsync(10);
    expect(state.outcome()).toBeInstanceOf(OrgFactsTimeoutError);
  });
});
