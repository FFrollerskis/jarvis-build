import { inspect } from "node:util";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { OrgRuntimeContextSchema, type ConnectionsMode, type SweepFanoutSpec } from "@jarvis/contracts";
import {
  OrgRuntimeConfigError, SWEEP_REGISTRY, createOrgRuntime,
  type ConnectionFactsQuery, type OrgBaseFacts, type OrgFactsReader, type OrgRuntime, type OrgRuntimeAuditEntry, type OrgRuntimeAuditSink, type OrgRuntimeDeps, type OrgRuntimeSignal, type SweepConnectionFacts
} from "../src/index.ts";
import { TtlCache } from "../src/org-runtime/facts.ts";

/**
 * WP-MC9 del a (A2, A6, A7): PLANLEGGEREN mot falske faktakilder (ingen database): plan/admit i begge moduser, utilgjengelige fakta, cache (TTL, tak, ikke-bufring av feil), A6-revalideringen av owner_tenants, tilkoblingsfakta, dedupe av revisjon og
 * prosessloggen. Mot ekte Postgres og runtime-rollen: `wpmc9-planner-db.test.ts`.
 */
const BUSINESS_OWNED: OrgBaseFacts = { tenant_kind: "business", profile: { ownership_relation: "owner_controlled", lifecycle_state: "active" } };
const BUSINESS_EXTERNAL: OrgBaseFacts = { tenant_kind: "business", profile: { ownership_relation: "external", lifecycle_state: "active" } };
const BUSINESS_NO_PROFILE: OrgBaseFacts = { tenant_kind: "business", profile: null };
const PERSONAL: OrgBaseFacts = { tenant_kind: "other", profile: null };

class FakeFacts implements OrgFactsReader {
  orgs = new Map<string, OrgBaseFacts | Error>();
  external: string[] | Error = [];
  conns = new Map<string, SweepConnectionFacts | Error>();
  calls = { org: [] as string[], external: [] as Array<readonly string[]>, conn: [] as ConnectionFactsQuery[] };

  async readOrg(tenantId: string): Promise<OrgBaseFacts> {
    this.calls.org.push(tenantId);
    const found = this.orgs.get(tenantId);
    if (found === undefined) throw new Error("org_facts_tenant_unreadable");
    if (found instanceof Error) throw found;
    return found;
  }

  async readExternalOwnerTenants(ownerTenants: readonly string[]): Promise<readonly string[]> {
    this.calls.external.push([...ownerTenants]);
    if (this.external instanceof Error) throw this.external;
    return this.external;
  }

  async readConnections(query: ConnectionFactsQuery): Promise<SweepConnectionFacts> {
    this.calls.conn.push(query);
    const found = this.conns.get(query.tenant_id) ?? { kind: "legacy" as const };
    if (found instanceof Error) throw found;
    return found;
  }
}

class RecordingAudit implements OrgRuntimeAuditSink {
  entries: OrgRuntimeAuditEntry[] = [];
  failNext = 0;

  async record(entry: OrgRuntimeAuditEntry): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("revisjon nede");
    }
    this.entries.push(entry);
  }
}

interface Rig {
  facts: FakeFacts;
  audit: RecordingAudit;
  signals: OrgRuntimeSignal[];
  logs: Array<Record<string, unknown>>;
  clock: { ms: number };
  runtime: OrgRuntime;
}

const T0 = Date.parse("2026-12-01T10:00:00.000Z");

function rig(overrides: Partial<OrgRuntimeDeps> & { mode?: "observe" | "enforce"; connections?: ConnectionsMode } = {}): Rig {
  const facts = new FakeFacts();
  const audit = new RecordingAudit();
  const signals: OrgRuntimeSignal[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const clock = { ms: T0 };
  const { connections, ...rest } = overrides;
  const runtime = createOrgRuntime({
    pool: {} as pg.Pool, mode: "enforce", environment: "prod", ownerTenants: [], connectionsMode: connections ?? "off",
    facts, audit, signals: { emit: (s) => signals.push(s) }, now: () => new Date(clock.ms), log: (line) => logs.push(line),
    ...rest
  });
  return { facts, audit, signals, logs, clock, runtime };
}

function seed(r: Rig): void {
  r.facts.orgs.set("tenant-a", BUSINESS_OWNED);
  r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
  r.facts.orgs.set("tenant-c", BUSINESS_NO_PROFILE);
  r.facts.orgs.set("tenant-d", PERSONAL);
}

const LEGACY = ["tenant-a", "tenant-b", "tenant-c", "tenant-d"];

describe("WP-MC9 planlegger: konfigurasjon", () => {
  const base = { pool: {} as pg.Pool, mode: "enforce" as const, environment: "prod" as const, ownerTenants: [] as string[] };
  const code = (deps: unknown): string | undefined => {
    try {
      createOrgRuntime(deps as OrgRuntimeDeps);
      return undefined;
    } catch (err) {
      return err instanceof OrgRuntimeConfigError ? err.code : "annen feil";
    }
  };

  it("avviser en ugyldig modus, miljø, owner_tenants og cache", () => {
    expect(code({ ...base, mode: "off" })).toBe("mode_invalid");
    expect(code({ ...base, mode: undefined })).toBe("mode_invalid");
    expect(code({ ...base, environment: "production" })).toBe("environment_invalid");
    expect(code({ ...base, environment: undefined })).toBe("environment_invalid");
    expect(code({ ...base, ownerTenants: "tenant-a" })).toBe("owner_tenants_invalid");
    expect(code({ ...base, ownerTenants: ["Tenant A"] })).toBe("owner_tenants_invalid");
    expect(code({ ...base, ownerTenants: [5] })).toBe("owner_tenants_invalid");
    expect(code({ ...base, cacheTtlMs: 60_001 })).toBe("cache_invalid");
    expect(code({ ...base, cacheTtlMs: -1 })).toBe("cache_invalid");
    expect(code({ ...base, cacheTtlMs: 1.5 })).toBe("cache_invalid");
    expect(code({ ...base, cacheMaxEntries: 0 })).toBe("cache_invalid");
  });

  it("godtar gyldige verdier, alle fire miljøer og begge moduser, og TTL 0 og 60 000", () => {
    for (const environment of ["dev", "staging", "prod", "recovery"]) expect(code({ ...base, environment })).toBeUndefined();
    for (const mode of ["observe", "enforce"]) expect(code({ ...base, mode })).toBeUndefined();
    expect(code({ ...base, cacheTtlMs: 0 })).toBeUndefined();
    expect(code({ ...base, cacheTtlMs: 60_000 })).toBeUndefined();
    expect(code({ ...base, ownerTenants: ["tenant-a", "tenant-a"] })).toBeUndefined();
  });

  it("feilen bærer kun koden", () => {
    try {
      createOrgRuntime({ ...base, mode: "off" } as unknown as OrgRuntimeDeps);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe("org_runtime_config_invalid: mode_invalid");
    }
  });

  it("objektet lekker ikke pool/lesere/cache via JSON eller inspect", () => {
    const r = rig();
    expect(JSON.parse(JSON.stringify(r.runtime))).toEqual({ name: "org-runtime", mode: "enforce", environment: "prod" });
    expect(inspect(r.runtime)).toBe("OrgRuntime<enforce/prod>");
  });
});

describe("WP-MC9 planlegger: plan i enforce", () => {
  it("snevrer inn listen: eierkontrollert og personlig beholdes, ekstern og uten profil ekskluderes med kode, rekkefølgen er den gamle", async () => {
    const r = rig();
    seed(r);
    const plan = await r.runtime.plan("stripe-payment-sync", LEGACY);
    expect(plan.mode).toBe("enforce");
    expect(plan.sweep).toBe("stripe-payment-sync");
    expect(plan.targets).toEqual(["tenant-a", "tenant-d"]);
    expect(plan.excluded).toEqual([{ tenant_id: "tenant-b", code: "external_org_shared_credential" }, { tenant_id: "tenant-c", code: "org_profile_missing" }]);
    expect(plan.unavailable).toEqual([]);
  });

  it("planen er alltid en delmengde av den gamle listen, i samme rekkefølge, med duplikater bevart", async () => {
    const r = rig();
    seed(r);
    const legacy = ["tenant-d", "tenant-a", "tenant-b", "tenant-a", "tenant-d"];
    const plan = await r.runtime.plan("stripe-payment-sync", legacy);
    expect(plan.targets).toEqual(["tenant-d", "tenant-a", "tenant-a", "tenant-d"]);
    expect(plan.targets.every((t) => legacy.includes(t))).toBe(true);
  });

  it("en tom liste gir en tom plan uten noen lesing", async () => {
    const r = rig();
    const plan = await r.runtime.plan("stripe-payment-sync", []);
    expect(plan).toMatchObject({ targets: [], excluded: [], unavailable: [] });
    expect(r.facts.calls.org).toEqual([]);
    expect(r.logs).toEqual([]);
  });

  it("et rent org-internt sveip tar med alle (også ekstern og uten profil)", async () => {
    const r = rig();
    seed(r);
    const plan = await r.runtime.plan("business-scoring-recalc", LEGACY);
    expect(plan.targets).toEqual(LEGACY);
    expect(plan.excluded).toEqual([]);
    expect(r.audit.entries).toEqual([]);
  });

  it("eier-identitet-sveip ekskluderer den eksterne orgen med external_org_owner_identity", async () => {
    const r = rig();
    seed(r);
    const plan = await r.runtime.plan("business-weekly-brief", ["tenant-a", "tenant-b"]);
    expect(plan.targets).toEqual(["tenant-a"]);
    expect(plan.excluded).toEqual([{ tenant_id: "tenant-b", code: "external_org_owner_identity" }]);
  });
});

describe("WP-MC9 planlegger: plan i observe (endrer aldri utfallet)", () => {
  it("hele den gamle listen, de ekskluderte er likevel oppgitt, og revisjonen er would_exclude", async () => {
    const r = rig({ mode: "observe" });
    seed(r);
    const plan = await r.runtime.plan("stripe-payment-sync", LEGACY);
    expect(plan.mode).toBe("observe");
    expect(plan.targets).toEqual(LEGACY);
    expect(plan.excluded.map((e) => e.tenant_id)).toEqual(["tenant-b", "tenant-c"]);
    expect(r.audit.entries.map((e) => [e.tenant_id, e.type, e.mode])).toEqual([["tenant-b", "org_runtime.would_exclude", "observe"], ["tenant-c", "org_runtime.would_exclude", "observe"]]);
  });

  it("admit gir den ekte avgjørelsen også i observe (kroken ignorerer den)", async () => {
    const r = rig({ mode: "observe" });
    seed(r);
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-b")).toEqual({ kind: "exclude", code: "external_org_shared_credential" });
  });
});

describe("WP-MC9 planlegger: admit", () => {
  it("gir include, exclude og unavailable per tenant, og revisjonen skrives for exclude", async () => {
    const r = rig();
    seed(r);
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-a")).toEqual({ kind: "include" });
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-d")).toEqual({ kind: "include" });
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-b")).toEqual({ kind: "exclude", code: "external_org_shared_credential" });
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-zzz")).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
    expect(r.audit.entries.map((e) => [e.tenant_id, e.code, e.type])).toEqual([["tenant-b", "external_org_shared_credential", "org_runtime.fanout_excluded"]]);
  });

  it("et ukjent sveipnavn kaster org_runtime_unknown_sweep fra plan, admit og contextFor", async () => {
    const r = rig();
    await expect(r.runtime.plan("finnes-ikke", ["tenant-a"])).rejects.toMatchObject({ code: "org_runtime_unknown_sweep" });
    await expect(r.runtime.admit("finnes-ikke", "tenant-a")).rejects.toMatchObject({ code: "org_runtime_unknown_sweep" });
    expect(() => r.runtime.contextFor("finnes-ikke", "tenant-a")).toThrow(/org_runtime_unknown_sweep/);
    expect(() => r.runtime.contextFor("__proto__", "tenant-a")).toThrow(/org_runtime_unknown_sweep/);
  });
});

describe("WP-MC9 planlegger: utilgjengelige fakta (fail closed)", () => {
  it("enforce: tenanten blir stående i listen, er oppgitt som unavailable, og er IKKE ekskludert og ikke revidert", async () => {
    const r = rig();
    seed(r);
    r.facts.orgs.set("tenant-e", new Error("databasen er nede"));
    const plan = await r.runtime.plan("stripe-payment-sync", ["tenant-a", "tenant-e", "tenant-b"]);
    expect(plan.targets).toEqual(["tenant-a", "tenant-e"]);
    expect(plan.unavailable).toEqual(["tenant-e"]);
    expect(plan.excluded).toEqual([{ tenant_id: "tenant-b", code: "external_org_shared_credential" }]);
    expect(r.audit.entries.map((e) => e.tenant_id)).toEqual(["tenant-b"]);
  });

  it("observe: samme (tenanten i listen, unavailable oppgitt), og ingenting kastes", async () => {
    const r = rig({ mode: "observe" });
    r.facts.orgs.set("tenant-e", new Error("databasen er nede"));
    const plan = await r.runtime.plan("stripe-payment-sync", ["tenant-e"]);
    expect(plan.targets).toEqual(["tenant-e"]);
    expect(plan.unavailable).toEqual(["tenant-e"]);
  });

  it("en tenant uten rad i tenants (ikke lesbar) er unavailable, aldri «personlig, ta med»", async () => {
    const r = rig();
    const plan = await r.runtime.plan("stripe-payment-sync", ["tenant-ukjent"]);
    expect(plan.unavailable).toEqual(["tenant-ukjent"]);
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-ukjent")).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
  });

  it("en feil som ikke er en Error (kastet streng) er også unavailable", async () => {
    const r = rig();
    r.facts.readOrg = async () => {
      throw "streng";
    };
    expect((await r.runtime.plan("stripe-payment-sync", ["tenant-a"])).unavailable).toEqual(["tenant-a"]);
  });

  it("feil leses på nytt ved neste kall (en feil bufres ikke): tenanten er med så snart faktaene er lesbare", async () => {
    const r = rig();
    r.facts.orgs.set("tenant-a", new Error("midlertidig"));
    expect((await r.runtime.plan("stripe-payment-sync", ["tenant-a"])).unavailable).toEqual(["tenant-a"]);
    r.facts.orgs.set("tenant-a", BUSINESS_OWNED);
    const second = await r.runtime.plan("stripe-payment-sync", ["tenant-a"]);
    expect(second.unavailable).toEqual([]);
    expect(second.targets).toEqual(["tenant-a"]);
  });
});

describe("WP-MC9 planlegger: cache (utløper ved lesing)", () => {
  it("innenfor TTL leses hver org kun én gang, på tvers av plan og admit og sveip; etter TTL leses de på nytt", async () => {
    const r = rig();
    seed(r);
    await r.runtime.plan("stripe-payment-sync", LEGACY);
    await r.runtime.plan("vipps-payment-sync", LEGACY);
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    expect(r.facts.calls.org).toEqual(["tenant-a", "tenant-b", "tenant-c", "tenant-d"]);
    r.clock.ms += 29_999;
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    expect(r.facts.calls.org).toHaveLength(4);
    r.clock.ms += 1;
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    expect(r.facts.calls.org).toHaveLength(5);
  });

  it("en endring i faktaene slår ikke inn før cachen har utløpt, og slår inn rett etter", async () => {
    const r = rig();
    seed(r);
    expect((await r.runtime.admit("stripe-payment-sync", "tenant-b")).kind).toBe("exclude");
    r.facts.orgs.set("tenant-b", BUSINESS_OWNED);
    expect((await r.runtime.admit("stripe-payment-sync", "tenant-b")).kind).toBe("exclude");
    r.clock.ms += 30_000;
    expect((await r.runtime.admit("stripe-payment-sync", "tenant-b")).kind).toBe("include");
  });

  it("TTL 0 betyr ingen cache", async () => {
    const r = rig({ cacheTtlMs: 0 });
    seed(r);
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    expect(r.facts.calls.org).toEqual(["tenant-a", "tenant-a"]);
  });

  it("en lengre TTL gjelder (60 s), men aldri lenger", async () => {
    const r = rig({ cacheTtlMs: 60_000 });
    seed(r);
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    r.clock.ms += 59_999;
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    expect(r.facts.calls.org).toHaveLength(1);
    r.clock.ms += 1;
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    expect(r.facts.calls.org).toHaveLength(2);
  });

  it("en klokke som går BAKOVER gjør en oppføring utløpt (aldri lenger levetid enn TTL)", async () => {
    const r = rig();
    seed(r);
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    r.clock.ms -= 1;
    await r.runtime.admit("stripe-payment-sync", "tenant-a");
    expect(r.facts.calls.org).toHaveLength(2);
  });

  it("taket på antall oppføringer kaster den eldste først (FIFO)", async () => {
    const r = rig({ cacheMaxEntries: 2 });
    seed(r);
    for (const tenant of ["tenant-a", "tenant-b", "tenant-c"]) await r.runtime.admit("business-scoring-recalc", tenant);
    expect(r.facts.calls.org).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
    await r.runtime.admit("business-scoring-recalc", "tenant-c");
    await r.runtime.admit("business-scoring-recalc", "tenant-b");
    expect(r.facts.calls.org).toHaveLength(3);
    await r.runtime.admit("business-scoring-recalc", "tenant-a");
    expect(r.facts.calls.org).toEqual(["tenant-a", "tenant-b", "tenant-c", "tenant-a"]);
  });

  it("200 tenanter i en liste gir 200 lesinger (én hver), ikke flere, også med et andre sveip", async () => {
    const r = rig();
    const ids = Array.from({ length: 200 }, (_, i) => `tenant-${i}`);
    for (const id of ids) r.facts.orgs.set(id, BUSINESS_OWNED);
    await r.runtime.plan("stripe-payment-sync", ids);
    await r.runtime.plan("tool-ledger-reconcile", ids);
    expect(r.facts.calls.org).toHaveLength(200);
  });
});

describe("WP-MC9 TtlCache (direkte): TTL, negativ alder, tak og FIFO etter siste skriving", () => {
  const make = (ttl: number, max: number): { cache: TtlCache<number>; clock: { ms: number } } => {
    const clock = { ms: 1_000 };
    return { cache: new TtlCache<number>(ttl, max, () => clock.ms), clock };
  };

  it("en oppføring lever til alderen når TTL (utløpt ved alder >= TTL) og fjernes ved oppslaget", () => {
    const { cache, clock } = make(100, 8);
    cache.set("a", 1);
    clock.ms += 99;
    expect(cache.get("a")).toBe(1);
    expect(cache.size).toBe(1);
    clock.ms += 1;
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("negativ alder (klokken gikk bakover) er utløpt", () => {
    const { cache, clock } = make(100, 8);
    cache.set("a", 1);
    clock.ms -= 1;
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("TTL 0 lagrer ingenting", () => {
    const { cache } = make(0, 8);
    cache.set("a", 1);
    expect(cache.size).toBe(0);
    expect(cache.get("a")).toBeUndefined();
  });

  it("taket er nøyaktig maxEntries: den eldste innsettingen kastes først", () => {
    const { cache } = make(1_000, 2);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(2);
    expect(cache.get("c")).toBe(3);
  });

  it("en ny skriving av samme nøkkel gir nytt innhold og flytter nøkkelen bakerst (FIFO etter siste skriving)", () => {
    const { cache } = make(1_000, 2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 3);
    cache.set("c", 4);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(3);
    expect(cache.get("c")).toBe(4);
  });
});

describe("WP-MC9 planlegger: A6, en ekstern org i prosessens owner_tenants (PCF-3-02)", () => {
  it("ekskluderes fra ALLE sveip (også rene org-interne), og signalet external_tenant_in_owner_tenants sendes med antallet", async () => {
    const r = rig({ ownerTenants: ["tenant-a", "tenant-b"] });
    seed(r);
    r.facts.orgs.set("tenant-b", BUSINESS_OWNED);
    r.facts.external = ["tenant-b"];
    for (const sweep of ["business-scoring-recalc", "tool-ledger-reconcile", "stripe-payment-sync", "business-weekly-brief"]) {
      const plan = await r.runtime.plan(sweep, ["tenant-a", "tenant-b"]);
      expect(plan.targets, sweep).toEqual(["tenant-a"]);
      expect(plan.excluded, sweep).toEqual([{ tenant_id: "tenant-b", code: "external_tenant_in_owner_tenants" }]);
    }
    expect(r.signals).toEqual([{ kind: "external_tenant_in_owner_tenants", count: 1 }]);
    expect(r.facts.calls.external).toEqual([["tenant-a", "tenant-b"]]);
  });

  it("signalet sendes én gang per cache-oppfriskning (funnet består), ikke per plan", async () => {
    const r = rig({ ownerTenants: ["tenant-b"] });
    seed(r);
    r.facts.external = ["tenant-b"];
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    await r.runtime.plan("vipps-payment-sync", ["tenant-b"]);
    expect(r.signals).toHaveLength(1);
    r.clock.ms += 30_000;
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    expect(r.signals).toHaveLength(2);
    expect(r.facts.calls.external).toHaveLength(2);
  });

  it("signalet bærer ANTALLET ekstern-orger funnet (to funn gir count 2, ikke 1)", async () => {
    const r = rig({ ownerTenants: ["tenant-a", "tenant-b", "tenant-e"] });
    seed(r);
    r.facts.orgs.set("tenant-e", BUSINESS_EXTERNAL);
    r.facts.external = ["tenant-b", "tenant-e"];
    await r.runtime.plan("stripe-payment-sync", ["tenant-a", "tenant-b", "tenant-e"]);
    expect(r.signals).toEqual([{ kind: "external_tenant_in_owner_tenants", count: 2 }]);
  });

  it("dupliserte owner_tenants slås sammen før de leses (rekkefølgen beholdes, hver tenant står én gang i spørringen)", async () => {
    const r = rig({ ownerTenants: ["tenant-a", "tenant-b", "tenant-a", "tenant-b", "tenant-e"] });
    seed(r);
    await r.runtime.plan("stripe-payment-sync", ["tenant-a"]);
    expect(r.facts.calls.external).toEqual([["tenant-a", "tenant-b", "tenant-e"]]);
  });

  it("revalideringen fanger en org som BLE ekstern etter oppstart: funnet vises etter at cachen har utløpt", async () => {
    const r = rig({ ownerTenants: ["tenant-a"] });
    seed(r);
    expect((await r.runtime.plan("business-scoring-recalc", ["tenant-a"])).excluded).toEqual([]);
    r.facts.external = ["tenant-a"];
    r.clock.ms += 30_000;
    const plan = await r.runtime.plan("business-scoring-recalc", ["tenant-a"]);
    expect(plan.excluded).toEqual([{ tenant_id: "tenant-a", code: "external_tenant_in_owner_tenants" }]);
  });

  it("ingen funn gir ingen signal, og en tenant utenfor owner_tenants utløser aldri lesingen", async () => {
    const r = rig({ ownerTenants: ["tenant-a"] });
    seed(r);
    await r.runtime.plan("stripe-payment-sync", ["tenant-b", "tenant-d"]);
    expect(r.facts.calls.external).toEqual([]);
    await r.runtime.plan("stripe-payment-sync", ["tenant-a"]);
    expect(r.facts.calls.external).toHaveLength(1);
    expect(r.signals).toEqual([]);
  });

  it("uten owner_tenants gjøres ingen revalidering", async () => {
    const r = rig({ ownerTenants: [] });
    seed(r);
    r.facts.external = ["tenant-a"];
    await r.runtime.plan("stripe-payment-sync", LEGACY);
    expect(r.facts.calls.external).toEqual([]);
  });

  it("en lesefeil på ekstern-settet gir unavailable for tenanter i owner_tenants, og kun dem", async () => {
    const r = rig({ ownerTenants: ["tenant-a"] });
    seed(r);
    r.facts.external = new Error("databasen er nede");
    const plan = await r.runtime.plan("business-scoring-recalc", ["tenant-a", "tenant-b"]);
    expect(plan.unavailable).toEqual(["tenant-a"]);
    expect(plan.targets).toEqual(["tenant-a", "tenant-b"]);
  });

  it("en signalmottaker som kaster kan ikke endre en avgjørelse", async () => {
    const facts = new FakeFacts();
    facts.orgs.set("tenant-b", BUSINESS_OWNED);
    facts.external = ["tenant-b"];
    const runtime = createOrgRuntime({
      pool: {} as pg.Pool, mode: "enforce", environment: "prod", ownerTenants: ["tenant-b"], connectionsMode: "off", facts, audit: new RecordingAudit(),
      signals: { emit: () => { throw new Error("mottaker nede"); } }, log: () => undefined
    });
    expect(await runtime.admit("business-scoring-recalc", "tenant-b")).toEqual({ kind: "exclude", code: "external_tenant_in_owner_tenants" });
  });

  it("standard signalmottaker logger kun kode og antall", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => {
      lines.push(String(line));
    };
    try {
      const facts = new FakeFacts();
      facts.orgs.set("tenant-b", BUSINESS_OWNED);
      facts.external = ["tenant-b"];
      const runtime = createOrgRuntime({ pool: {} as pg.Pool, mode: "enforce", environment: "prod", ownerTenants: ["tenant-b"], connectionsMode: "off", facts, audit: new RecordingAudit() });
      await runtime.admit("business-scoring-recalc", "tenant-b");
    } finally {
      console.log = original;
    }
    expect(lines).toEqual([JSON.stringify({ msg: "org_runtime_signal", kind: "external_tenant_in_owner_tenants", count: 1 })]);
  });
});

describe("WP-MC9 planlegger: tilkoblingsfakta (V3 og per_org)", () => {
  const perOrgRow: SweepFanoutSpec = {
    job_name: "test-per-org-sweep", fn: "runTestPerOrgForAllTenants", catalog: "business", identity: "none", credentials: "per_org", connector_ids: ["stripe"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Syntetisk per_org-rad kun for testen: ingen ekte sveip er per_org i dag."
  };
  const registryWith = (row: SweepFanoutSpec): ReadonlyMap<string, SweepFanoutSpec> => new Map<string, SweepFanoutSpec>([...SWEEP_REGISTRY, [row.job_name, row]]);

  it("per_org: en ekstern org med en brukbar EGEN rad tas med, uten rad (legacy) eller med avslag ekskluderes", async () => {
    const r = rig({ registry: registryWith(perOrgRow) });
    r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
    r.facts.orgs.set("tenant-x", BUSINESS_EXTERNAL);
    r.facts.orgs.set("tenant-y", BUSINESS_EXTERNAL);
    r.facts.conns.set("tenant-b", { kind: "allow" });
    r.facts.conns.set("tenant-x", { kind: "legacy" });
    r.facts.conns.set("tenant-y", { kind: "deny", code: "connection_revoked" });
    const plan = await r.runtime.plan("test-per-org-sweep", ["tenant-b", "tenant-x", "tenant-y"]);
    expect(plan.targets).toEqual(["tenant-b"]);
    expect(plan.excluded).toEqual([{ tenant_id: "tenant-x", code: "external_org_no_own_connection" }, { tenant_id: "tenant-y", code: "external_org_no_own_connection" }]);
  });

  it("tilkoblingen leses i prosessmiljøet og for sveipets egne connector-ider (miljøet er en del av oppslaget)", async () => {
    const r = rig({ registry: registryWith(perOrgRow), environment: "staging" });
    r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
    await r.runtime.admit("test-per-org-sweep", "tenant-b");
    expect(r.facts.calls.conn).toHaveLength(1);
    expect(r.facts.calls.conn[0]).toMatchObject({ tenant_id: "tenant-b", environment: "staging", connector_ids: ["stripe"] });
    expect(r.facts.calls.conn[0]?.now).toBeInstanceOf(Date);
  });

  it("tilkoblingsfakta bufres per tenant, miljø og connector-ider, og utløper med TTL", async () => {
    const r = rig({ registry: registryWith(perOrgRow) });
    r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
    r.facts.conns.set("tenant-b", { kind: "allow" });
    await r.runtime.admit("test-per-org-sweep", "tenant-b");
    await r.runtime.admit("test-per-org-sweep", "tenant-b");
    expect(r.facts.calls.conn).toHaveLength(1);
    r.facts.conns.set("tenant-b", { kind: "deny", code: "connection_revoked" });
    r.clock.ms += 30_000;
    expect(await r.runtime.admit("test-per-org-sweep", "tenant-b")).toEqual({ kind: "exclude", code: "external_org_no_own_connection" });
    expect(r.facts.calls.conn).toHaveLength(2);
  });

  it("tilkoblingsfakta caches per (tenant, connectorer) (fiksrunde 1, F5a): et sveip med ANDRE connectorer leser på nytt og arver aldri svaret til et annet sveip, og samme nøkkel leses kun én gang", async () => {
    const r = rig({ connections: "enforce" });
    r.facts.orgs.set("tenant-a", BUSINESS_OWNED);
    r.facts.orgs.set("tenant-x", BUSINESS_OWNED);
    // Svaret er FORSKJELLIG per (tenant, connectorer): stripe er brukbar for A og avslått for X, vipps er avslått for A, og gmail+kalender er brukbar for A.
    const answers = new Map<string, SweepConnectionFacts>([
      ["tenant-a|stripe", { kind: "allow" }],
      ["tenant-x|stripe", { kind: "deny", code: "connection_revoked" }],
      ["tenant-a|vipps", { kind: "deny", code: "connection_revoked" }],
      ["tenant-a|gmail,google_calendar", { kind: "allow" }]
    ]);
    r.facts.readConnections = async (query) => {
      r.facts.calls.conn.push(query);
      return answers.get(`${query.tenant_id}|${query.connector_ids.join(",")}`) ?? { kind: "legacy" };
    };
    const reads = (): string[] => r.facts.calls.conn.map((q) => `${q.tenant_id}:${q.connector_ids.join("+")}:${q.environment}`);
    const revoked = { kind: "exclude", code: "connection_not_usable" } as const;

    expect(await r.runtime.admit("stripe-payment-sync", "tenant-a")).toEqual({ kind: "include" });
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-x")).toEqual(revoked);
    expect(reads()).toEqual(["tenant-a:stripe:prod", "tenant-x:stripe:prod"]);

    // Et ANNET sveip (andre connectorer) for samme tenant: ny lesing, og avgjørelsen er IKKE stripe-svaret til A (en delt nøkkel uten connectorene ville gitt `include` her).
    expect(await r.runtime.admit("vipps-payment-sync", "tenant-a")).toEqual(revoked);
    expect(reads()).toEqual(["tenant-a:stripe:prod", "tenant-x:stripe:prod", "tenant-a:vipps:prod"]);

    // Samme nøkkel igjen (også i en annen rekkefølge): fra cachen, ingen ny lesing, samme avgjørelse.
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-a")).toEqual({ kind: "include" });
    expect(await r.runtime.admit("vipps-payment-sync", "tenant-a")).toEqual(revoked);
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-x")).toEqual(revoked);
    expect(reads()).toHaveLength(3);

    // Flere connectorer i ett sveip: nøkkelen er HELE listen (gmail og kalender leses i ett oppslag, og gjentas fra cachen).
    expect(await r.runtime.admit("business-events-sync", "tenant-a")).toEqual({ kind: "include" });
    expect(await r.runtime.admit("business-events-sync", "tenant-a")).toEqual({ kind: "include" });
    expect(reads()).toEqual(["tenant-a:stripe:prod", "tenant-x:stripe:prod", "tenant-a:vipps:prod", "tenant-a:gmail+google_calendar:prod"]);
  });
  // MERKNAD: miljøet er også en del av nøkkelen (`connectionKey` i planner.ts), men er KONSTANT per runtime-instans (`createOrgRuntime({ environment })`; cachen eies av instansen), så en endring som dropper miljøet fra nøkkelen er en EKVIVALENT mutant: ingen observerbar oppførsel endres, og den testes derfor ikke separat.

  it("en lesefeil på tilkoblingene gir unavailable (aldri en stille ekskludering eller ta-med)", async () => {
    const r = rig({ registry: registryWith(perOrgRow) });
    r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
    r.facts.conns.set("tenant-b", new Error("registeret er nede"));
    expect(await r.runtime.admit("test-per-org-sweep", "tenant-b")).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
    r.facts.conns.set("tenant-b", { kind: "allow" });
    expect(await r.runtime.admit("test-per-org-sweep", "tenant-b")).toEqual({ kind: "include" });
  });

  it("V3: eierkontrollert org med connector-sveip og MC6a på: avslag ekskluderer, ingen rad og brukbar rad tar med", async () => {
    const r = rig({ connections: "enforce" });
    for (const t of ["tenant-a", "tenant-x", "tenant-y"]) r.facts.orgs.set(t, BUSINESS_OWNED);
    r.facts.conns.set("tenant-a", { kind: "allow" });
    r.facts.conns.set("tenant-x", { kind: "legacy" });
    r.facts.conns.set("tenant-y", { kind: "deny", code: "connection_revoked" });
    const plan = await r.runtime.plan("stripe-payment-sync", ["tenant-a", "tenant-x", "tenant-y"]);
    expect(plan.targets).toEqual(["tenant-a", "tenant-x"]);
    expect(plan.excluded).toEqual([{ tenant_id: "tenant-y", code: "connection_not_usable" }]);
    expect(r.facts.calls.conn.every((q) => q.connector_ids.length === 1 && q.connector_ids[0] === "stripe")).toBe(true);
  });

  it("V3: med MC6a av leses ingen tilkoblinger og ingenting ekskluderes", async () => {
    const r = rig({ connections: "off" });
    r.facts.orgs.set("tenant-y", BUSINESS_OWNED);
    r.facts.conns.set("tenant-y", { kind: "deny", code: "connection_revoked" });
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-y")).toEqual({ kind: "include" });
    expect(r.facts.calls.conn).toEqual([]);
  });

  it("V3: et sveip uten connector-ider leser aldri tilkoblinger, heller ikke med MC6a på", async () => {
    const r = rig({ connections: "enforce" });
    r.facts.orgs.set("tenant-a", BUSINESS_OWNED);
    await r.runtime.admit("business-scoring-recalc", "tenant-a");
    expect(r.facts.calls.conn).toEqual([]);
  });

  it("tilkoblinger leses aldri for en tenant som en tidligere regel allerede ekskluderer (ekstern org + delt credential)", async () => {
    const r = rig({ connections: "enforce" });
    r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
    await r.runtime.admit("stripe-payment-sync", "tenant-b");
    expect(r.facts.calls.conn).toEqual([]);
  });
});

describe("WP-MC9 planlegger: revisjon i orgens egen tenant (best effort, dedupe)", () => {
  it("enforce skriver fanout_excluded med sveip, kode, modus, miljø og retensjonsflagg", async () => {
    const r = rig();
    r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
    await r.runtime.plan("memory-retention-sweep", ["tenant-b"]);
    expect(r.audit.entries).toEqual([{ tenant_id: "tenant-b", type: "org_runtime.fanout_excluded", sweep: "memory-retention-sweep", code: "external_org_model_egress_unsettled", mode: "enforce", environment: "prod", retention: true }]);
  });

  it("et ikke-retensjonssveip får retention: false", async () => {
    const r = rig();
    r.facts.orgs.set("tenant-b", BUSINESS_EXTERNAL);
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    expect(r.audit.entries[0]?.retention).toBe(false);
  });

  it("dedupe: samme (dag, sveip, tenant, kode) skrives én gang, på tvers av plan og admit og gjentatte kjøringer", async () => {
    const r = rig();
    seed(r);
    await r.runtime.plan("stripe-payment-sync", LEGACY);
    await r.runtime.plan("stripe-payment-sync", LEGACY);
    await r.runtime.admit("stripe-payment-sync", "tenant-b");
    expect(r.audit.entries).toHaveLength(2);
  });

  it("et annet sveip, en annen kode eller en ny UTC-dag gir en ny rad", async () => {
    const r = rig();
    seed(r);
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    await r.runtime.plan("vipps-payment-sync", ["tenant-b"]);
    expect(r.audit.entries).toHaveLength(2);
    r.clock.ms = Date.parse("2026-12-02T00:00:00.000Z");
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    expect(r.audit.entries).toHaveLength(3);
    r.facts.orgs.set("tenant-b", BUSINESS_NO_PROFILE);
    r.clock.ms += 30_000;
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    expect(r.audit.entries.map((e) => e.code)).toEqual(["external_org_shared_credential", "external_org_shared_credential", "external_org_shared_credential", "org_profile_missing"]);
  });

  it("dagsgrensen er UTC (23:59:59.999 og 00:00:00.000 er ulike dager)", async () => {
    const r = rig();
    seed(r);
    r.clock.ms = Date.parse("2026-12-01T23:59:59.999Z");
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    r.clock.ms = Date.parse("2026-12-01T23:59:59.999Z") + 1;
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    expect(r.audit.entries).toHaveLength(2);
  });

  it("en mislykket skriving endrer ikke avgjørelsen, markeres ikke som skrevet (nytt forsøk), og telles i prosessloggen", async () => {
    const r = rig();
    seed(r);
    r.audit.failNext = 1;
    const plan = await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    expect(plan.targets).toEqual([]);
    expect(plan.excluded).toEqual([{ tenant_id: "tenant-b", code: "external_org_shared_credential" }]);
    expect(r.audit.entries).toEqual([]);
    expect(r.logs.find((l) => l["msg"] === "org_runtime_fanout_planned")).toMatchObject({ audit_failed: 1, excluded: 1 });
    await r.runtime.plan("stripe-payment-sync", ["tenant-b"]);
    expect(r.audit.entries).toHaveLength(1);
  });

  it("en revisjonsfeil i admit endrer heller ikke avgjørelsen", async () => {
    const r = rig();
    seed(r);
    r.audit.failNext = 1;
    expect(await r.runtime.admit("stripe-payment-sync", "tenant-b")).toEqual({ kind: "exclude", code: "external_org_shared_credential" });
  });

  it("dedupe-minnet har et tak: de eldste nøklene kastes og skrives på nytt (aldri ubegrenset vekst)", async () => {
    const r = rig();
    const ids = Array.from({ length: 4_100 }, (_, i) => `tenant-${i}`);
    for (const id of ids) r.facts.orgs.set(id, BUSINESS_EXTERNAL);
    await r.runtime.plan("stripe-payment-sync", ids);
    expect(r.audit.entries).toHaveLength(4_100);
    await r.runtime.plan("stripe-payment-sync", [ids[0] as string]);
    expect(r.audit.entries).toHaveLength(4_101);
    await r.runtime.plan("stripe-payment-sync", [ids[4_099] as string]);
    expect(r.audit.entries).toHaveLength(4_101);
  });

  it("taket er NØYAKTIG 4096 nøkler: med 4096 står den eldste fortsatt, den 4097. kaster den eldste (og bare den)", async () => {
    const r = rig();
    const ids = Array.from({ length: 4_097 }, (_, i) => `tenant-${i}`);
    for (const id of ids) r.facts.orgs.set(id, BUSINESS_EXTERNAL);
    await r.runtime.plan("stripe-payment-sync", ids.slice(0, 4_096));
    expect(r.audit.entries).toHaveLength(4_096);
    await r.runtime.plan("stripe-payment-sync", [ids[0] as string]);
    expect(r.audit.entries).toHaveLength(4_096);
    await r.runtime.plan("stripe-payment-sync", [ids[4_096] as string]);
    expect(r.audit.entries).toHaveLength(4_097);
    await r.runtime.plan("stripe-payment-sync", [ids[1] as string]);
    expect(r.audit.entries).toHaveLength(4_097);
    await r.runtime.plan("stripe-payment-sync", [ids[0] as string]);
    expect(r.audit.entries).toHaveLength(4_098);
  });
});

describe("WP-MC9 planlegger: prosessloggen bærer kun antall", () => {
  it("ingen logglinje når alt er med, og én linje med kun tall når noe er ekskludert eller utilgjengelig", async () => {
    const quiet = rig();
    seed(quiet);
    await quiet.runtime.plan("business-scoring-recalc", LEGACY);
    expect(quiet.logs).toEqual([]);

    const r = rig();
    seed(r);
    r.facts.orgs.set("tenant-e", new Error("nede"));
    await r.runtime.plan("stripe-payment-sync", [...LEGACY, "tenant-e"]);
    expect(r.logs).toEqual([{ msg: "org_runtime_fanout_planned", sweep: "stripe-payment-sync", mode: "enforce", listed: 5, included: 2, excluded: 2, unavailable: 1, audit_failed: 0 }]);
    const text = JSON.stringify(r.logs);
    for (const id of [...LEGACY, "tenant-e"]) expect(text).not.toContain(id);
  });

  it("observe: included teller tenanter som faktisk er uten ekskludering (hele listen er med, men ekskluderte telles som ekskluderte)", async () => {
    const r = rig({ mode: "observe" });
    seed(r);
    await r.runtime.plan("stripe-payment-sync", LEGACY);
    expect(r.logs).toEqual([{ msg: "org_runtime_fanout_planned", sweep: "stripe-payment-sync", mode: "observe", listed: 4, included: 2, excluded: 2, unavailable: 0, audit_failed: 0 }]);
  });
});

describe("WP-MC9 planlegger: contextFor", () => {
  it("gir en gyldig kontekst for hver av de 24 radene: ett miljø, jobbklasse scheduled, jobb-id = sveipnavn og sveipets connector-ider", () => {
    const r = rig({ environment: "staging" });
    for (const [name, row] of SWEEP_REGISTRY) {
      const ctx = r.runtime.contextFor(name, "tenant-a");
      expect(OrgRuntimeContextSchema.safeParse(ctx).success, name).toBe(true);
      expect(ctx).toEqual({ tenant_id: "tenant-a", environment: "staging", job_class: "scheduled", job_id: name, capability: { sweep: name, connector_ids: [...row.connector_ids] } });
    }
  });

  it("kapabilitetslisten er en kopi: å endre den påvirker ikke registeret", () => {
    const r = rig();
    const ctx = r.runtime.contextFor("business-events-sync", "tenant-a");
    ctx.capability.connector_ids.push("fiken");
    expect(SWEEP_REGISTRY.get("business-events-sync")?.connector_ids).toEqual(["gmail", "google_calendar"]);
    expect(r.runtime.contextFor("business-events-sync", "tenant-a").capability.connector_ids).toEqual(["gmail", "google_calendar"]);
  });
});
