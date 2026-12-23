import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgRuntimeContext } from "@jarvis/contracts";
import {
  OrgRuntimeError, currentOrgRuntime, inOrgRuntime, installOrgRuntime, isOrgRuntimeError, isOrgRuntimeInstalled, orgRuntimeFailure, sweepTargets,
  type OrgRuntime, type SweepDecision, type SweepPlan
} from "../src/index.ts";
// Kontekstinngangen er INTERN (ikke i barrelen, fiksrunde 1, F4): testen som trenger den å importere den direkte fra scope.ts.
import { runInOrgRuntime } from "../src/org-runtime/scope.ts";

/**
 * WP-MC9 del a (A2, A5, A7): installasjonspunktet og de to krokene (`sweepTargets`, `inOrgRuntime`) mot en FALSK runtime (ingen database): uten runtime er begge rene gjennomløp, `enforce` innsnevrer listen og stopper kroppen, `observe` endrer aldri et utfall og svelger
 * kun feil i selve kroken (aldri en feil fra kroppen), og en uventet planleggerfeil forplanter seg i `enforce`.
 */
interface Spy {
  plans: Array<{ sweep: string; legacy: string[] }>;
  admits: Array<{ sweep: string; tenant: string }>;
}

function fakeRuntime(mode: "observe" | "enforce", opts: {
  plan?: (sweep: string, legacy: readonly string[]) => Promise<SweepPlan>;
  admit?: (sweep: string, tenant: string) => Promise<SweepDecision>;
  contextFor?: (sweep: string, tenant: string) => OrgRuntimeContext;
} = {}): { runtime: OrgRuntime; spy: Spy } {
  const spy: Spy = { plans: [], admits: [] };
  const runtime: OrgRuntime = {
    mode,
    environment: "prod",
    async plan(sweep, legacy) {
      spy.plans.push({ sweep, legacy: [...legacy] });
      return opts.plan ? opts.plan(sweep, legacy) : { sweep, mode, targets: [...legacy], excluded: [], unavailable: [] };
    },
    async admit(sweep, tenant) {
      spy.admits.push({ sweep, tenant });
      return opts.admit ? opts.admit(sweep, tenant) : { kind: "include" };
    },
    contextFor(sweep, tenant) {
      return opts.contextFor ? opts.contextFor(sweep, tenant) : { tenant_id: tenant, environment: "prod", job_class: "scheduled", job_id: sweep, capability: { sweep, connector_ids: [] } };
    }
  };
  return { runtime, spy };
}

let release: (() => void) | undefined;
beforeEach(() => {
  release = undefined;
});
afterEach(() => {
  release?.();
  vi.restoreAllMocks();
});

const errorLog = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("WP-MC9 install: uten runtime er begge krokene rene gjennomløp", () => {
  it("er ikke installert, og sweepTargets gir listen urørt (kalt nøyaktig én gang)", async () => {
    expect(isOrgRuntimeInstalled()).toBe(false);
    const list = vi.fn(async () => ["tenant-a", "tenant-b", "tenant-a"]);
    const got = await sweepTargets("stripe-payment-sync", list);
    expect(got).toEqual(["tenant-a", "tenant-b", "tenant-a"]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("en feil fra selve katalogkallet forplanter seg uendret (som før MC9)", async () => {
    const boom = new Error("katalog nede");
    await expect(sweepTargets("stripe-payment-sync", async () => { throw boom; })).rejects.toBe(boom);
  });

  it("inOrgRuntime kjører kroppen uten kontekst og gir {ran: true, value}", async () => {
    let seen: unknown = "ikke kjørt";
    const run = await inOrgRuntime("stripe-payment-sync", "tenant-a", async () => {
      seen = currentOrgRuntime();
      return 42;
    });
    expect(run).toEqual({ ran: true, value: 42 });
    expect(seen).toBeUndefined();
  });

  it("en feil fra kroppen forplanter seg uendret", async () => {
    const boom = new Error("kroppen feilet");
    await expect(inOrgRuntime("stripe-payment-sync", "tenant-a", async () => { throw boom; })).rejects.toBe(boom);
  });
});

describe("WP-MC9 install: installasjon og frigjøring", () => {
  it("installerer, og en andre installasjon kaster org_runtime_install_conflict uten å bytte den første", () => {
    const first = fakeRuntime("enforce").runtime;
    release = installOrgRuntime(first);
    expect(isOrgRuntimeInstalled()).toBe(true);
    let thrown: unknown;
    try {
      installOrgRuntime(fakeRuntime("observe").runtime);
    } catch (err) {
      thrown = err;
    }
    expect(isOrgRuntimeError(thrown)).toBe(true);
    expect((thrown as OrgRuntimeError).code).toBe("org_runtime_install_conflict");
    expect(isOrgRuntimeInstalled()).toBe(true);
  });

  it("frigjøringen er idempotent, og en gammel frigjøring kan aldri avinstallere en nyere runtime", () => {
    const a = fakeRuntime("enforce").runtime;
    const releaseA = installOrgRuntime(a);
    releaseA();
    expect(isOrgRuntimeInstalled()).toBe(false);
    const b = fakeRuntime("enforce").runtime;
    release = installOrgRuntime(b);
    releaseA();
    releaseA();
    expect(isOrgRuntimeInstalled()).toBe(true);
    release();
    expect(isOrgRuntimeInstalled()).toBe(false);
  });

  it("en gammel frigjøring av SAMME runtime-objekt kan heller ikke avinstallere en senere installasjon av akkurat det objektet", () => {
    const same = fakeRuntime("enforce").runtime;
    const releaseOld = installOrgRuntime(same);
    releaseOld();
    expect(isOrgRuntimeInstalled()).toBe(false);
    release = installOrgRuntime(same);
    releaseOld();
    expect(isOrgRuntimeInstalled()).toBe(true);
    release();
    expect(isOrgRuntimeInstalled()).toBe(false);
  });
});

describe("WP-MC9 install: sweepTargets", () => {
  it("enforce: svaret er planens mål, i planens rekkefølge, og planen får sveipnavnet og den gamle listen", async () => {
    const { runtime, spy } = fakeRuntime("enforce", { plan: async (sweep) => ({ sweep, mode: "enforce", targets: ["tenant-c", "tenant-a"], excluded: [{ tenant_id: "tenant-b", code: "external_org_shared_credential" }], unavailable: [] }) });
    release = installOrgRuntime(runtime);
    const got = await sweepTargets("vipps-payment-sync", async () => ["tenant-a", "tenant-b", "tenant-c"]);
    expect(got).toEqual(["tenant-c", "tenant-a"]);
    expect(spy.plans).toEqual([{ sweep: "vipps-payment-sync", legacy: ["tenant-a", "tenant-b", "tenant-c"] }]);
  });

  it("enforce: en runtime kan aldri UTVIDE listen (alt utenfor den gamle listen filtreres bort)", async () => {
    const { runtime } = fakeRuntime("enforce", { plan: async (sweep) => ({ sweep, mode: "enforce", targets: ["tenant-a", "tenant-zzz", "tenant-b"], excluded: [], unavailable: [] }) });
    release = installOrgRuntime(runtime);
    expect(await sweepTargets("vipps-payment-sync", async () => ["tenant-a", "tenant-b"])).toEqual(["tenant-a", "tenant-b"]);
  });

  it("enforce: en uventet planleggerfeil forplanter seg (aldri en stille full liste)", async () => {
    const boom = new Error("planleggeren kræsjet");
    const { runtime } = fakeRuntime("enforce", { plan: async () => { throw boom; } });
    release = installOrgRuntime(runtime);
    await expect(sweepTargets("vipps-payment-sync", async () => ["tenant-a"])).rejects.toBe(boom);
  });

  it("observe: den gamle listen urørt (samme innhold og rekkefølge), selv når planen sier noe annet; planen kalles for revisjonen", async () => {
    const { runtime, spy } = fakeRuntime("observe", { plan: async (sweep) => ({ sweep, mode: "observe", targets: [], excluded: [{ tenant_id: "tenant-a", code: "external_org_shared_credential" }], unavailable: [] }) });
    release = installOrgRuntime(runtime);
    const got = await sweepTargets("vipps-payment-sync", async () => ["tenant-b", "tenant-a"]);
    expect(got).toEqual(["tenant-b", "tenant-a"]);
    expect(spy.plans).toHaveLength(1);
  });

  it("observe: en planleggerfeil svelges (loggføres med kode/feilklasse, aldri innhold) og listen er den gamle", async () => {
    const log = errorLog();
    const { runtime } = fakeRuntime("observe", { plan: async () => { throw new Error("hemmelig-innhold"); } });
    release = installOrgRuntime(runtime);
    expect(await sweepTargets("vipps-payment-sync", async () => ["tenant-a"])).toEqual(["tenant-a"]);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("org_runtime_observe_plan_failed");
    expect(line).toContain("vipps-payment-sync");
    expect(line).not.toContain("hemmelig-innhold");
  });

  it("observe: en feil fra selve katalogkallet forplanter seg fortsatt", async () => {
    const { runtime } = fakeRuntime("observe");
    release = installOrgRuntime(runtime);
    const boom = new Error("katalog nede");
    await expect(sweepTargets("vipps-payment-sync", async () => { throw boom; })).rejects.toBe(boom);
  });
});

describe("WP-MC9 install: inOrgRuntime i enforce", () => {
  it("include: kroppen kjører INNE i orgens kontekst (fra contextFor), og kontekstene lekker ikke ut", async () => {
    const { runtime, spy } = fakeRuntime("enforce");
    release = installOrgRuntime(runtime);
    const run = await inOrgRuntime("stripe-payment-sync", "tenant-a", async () => {
      await Promise.resolve();
      return currentOrgRuntime();
    });
    expect(run.ran).toBe(true);
    if (run.ran) expect(run.value).toEqual({ tenant_id: "tenant-a", environment: "prod", job_class: "scheduled", job_id: "stripe-payment-sync", capability: { sweep: "stripe-payment-sync", connector_ids: [] } });
    expect(spy.admits).toEqual([{ sweep: "stripe-payment-sync", tenant: "tenant-a" }]);
    expect(currentOrgRuntime()).toBeUndefined();
  });

  it("exclude: {ran: false, code}, kroppen kjører ALDRI og det er ikke en feil", async () => {
    const { runtime } = fakeRuntime("enforce", { admit: async () => ({ kind: "exclude", code: "external_org_owner_identity" }) });
    release = installOrgRuntime(runtime);
    const body = vi.fn(async () => "skal ikke kjøre");
    const run = await inOrgRuntime("business-weekly-brief", "tenant-b", body);
    expect(run).toEqual({ ran: false, code: "external_org_owner_identity" });
    expect(body).not.toHaveBeenCalled();
  });

  it("unavailable: kaster den typede org_facts_unavailable (en FEIL), og kroppen kjører ALDRI", async () => {
    const { runtime } = fakeRuntime("enforce", { admit: async () => ({ kind: "unavailable", code: "org_facts_unavailable" }) });
    release = installOrgRuntime(runtime);
    const body = vi.fn(async () => "skal ikke kjøre");
    let thrown: unknown;
    try {
      await inOrgRuntime("stripe-payment-sync", "tenant-a", body);
    } catch (err) {
      thrown = err;
    }
    expect(isOrgRuntimeError(thrown)).toBe(true);
    expect((thrown as OrgRuntimeError).code).toBe("org_facts_unavailable");
    expect(body).not.toHaveBeenCalled();
  });

  it("en uventet feil fra admit forplanter seg og kroppen kjører ikke", async () => {
    const boom = new Error("admit kræsjet");
    const { runtime } = fakeRuntime("enforce", { admit: async () => { throw boom; } });
    release = installOrgRuntime(runtime);
    const body = vi.fn(async () => 1);
    await expect(inOrgRuntime("stripe-payment-sync", "tenant-a", body)).rejects.toBe(boom);
    expect(body).not.toHaveBeenCalled();
  });

  it("en ugyldig kontekst fra runtime kaster org_runtime_context_invalid og kroppen kjører ikke", async () => {
    const { runtime } = fakeRuntime("enforce", { contextFor: (sweep, tenant) => ({ tenant_id: tenant, environment: "produksjon" as never, job_class: "scheduled", job_id: sweep, capability: { connector_ids: [] } }) });
    release = installOrgRuntime(runtime);
    const body = vi.fn(async () => 1);
    await expect(inOrgRuntime("stripe-payment-sync", "tenant-a", body)).rejects.toMatchObject({ code: "org_runtime_context_invalid" });
    expect(body).not.toHaveBeenCalled();
  });

  it("en feil fra kroppen passerer uendret", async () => {
    const { runtime } = fakeRuntime("enforce");
    release = installOrgRuntime(runtime);
    const boom = new Error("kroppen feilet");
    await expect(inOrgRuntime("stripe-payment-sync", "tenant-a", async () => { throw boom; })).rejects.toBe(boom);
  });

  it("å kalle fra innsiden av en ANNEN orgs kontekst kaster org_runtime_nested_org og kroppen kjører ikke", async () => {
    const { runtime } = fakeRuntime("enforce");
    release = installOrgRuntime(runtime);
    const inner = vi.fn(async () => 1);
    await inOrgRuntime("stripe-payment-sync", "tenant-a", async () => {
      await expect(inOrgRuntime("stripe-payment-sync", "tenant-b", inner)).rejects.toMatchObject({ code: "org_runtime_nested_org" });
    });
    expect(inner).not.toHaveBeenCalled();
  });

  it("parallelle iterasjoner for ulike orger ser aldri hverandres kontekst", async () => {
    const { runtime } = fakeRuntime("enforce");
    release = installOrgRuntime(runtime);
    const seen: string[] = [];
    await Promise.all(["tenant-a", "tenant-b", "tenant-c"].map((tenant, index) => inOrgRuntime("stripe-payment-sync", tenant, async () => {
      await new Promise((resolve) => setTimeout(resolve, 6 - index * 2));
      seen.push(`${tenant}:${currentOrgRuntime()?.tenant_id}`);
    })));
    expect(seen.sort()).toEqual(["tenant-a:tenant-a", "tenant-b:tenant-b", "tenant-c:tenant-c"]);
  });
});

describe("WP-MC9 install: inOrgRuntime i observe (endrer aldri et utfall)", () => {
  it("exclude: kroppen kjører likevel (og i kontekst), og admit er kalt (revisjon would_exclude)", async () => {
    const { runtime, spy } = fakeRuntime("observe", { admit: async () => ({ kind: "exclude", code: "external_org_shared_credential" }) });
    release = installOrgRuntime(runtime);
    const run = await inOrgRuntime("stripe-payment-sync", "tenant-b", async () => currentOrgRuntime()?.tenant_id);
    expect(run).toEqual({ ran: true, value: "tenant-b" });
    expect(spy.admits).toHaveLength(1);
  });

  it("unavailable: kroppen kjører likevel og ingen feil kastes", async () => {
    const { runtime } = fakeRuntime("observe", { admit: async () => ({ kind: "unavailable", code: "org_facts_unavailable" }) });
    release = installOrgRuntime(runtime);
    expect(await inOrgRuntime("stripe-payment-sync", "tenant-a", async () => "ok")).toEqual({ ran: true, value: "ok" });
  });

  it("en feil i selve kroken (admit) svelges og kroppen kjører NØYAKTIG én gang, uten kontekst (som før MC9)", async () => {
    const log = errorLog();
    const { runtime } = fakeRuntime("observe", { admit: async () => { throw new Error("hemmelig-innhold"); } });
    release = installOrgRuntime(runtime);
    const body = vi.fn(async () => currentOrgRuntime());
    const run = await inOrgRuntime("stripe-payment-sync", "tenant-a", body);
    expect(body).toHaveBeenCalledTimes(1);
    expect(run).toEqual({ ran: true, value: undefined });
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("org_runtime_observe_hook_failed");
    expect(line).not.toContain("hemmelig-innhold");
  });

  it("en ugyldig kontekst i observe gir fallback uten kontekst, ikke en feil", async () => {
    errorLog();
    const { runtime } = fakeRuntime("observe", { contextFor: () => { throw new Error("contextFor feilet"); } });
    release = installOrgRuntime(runtime);
    const body = vi.fn(async () => "kjørte");
    expect(await inOrgRuntime("stripe-payment-sync", "tenant-a", body)).toEqual({ ran: true, value: "kjørte" });
    expect(body).toHaveBeenCalledTimes(1);
  });

  it("en feil fra KROPPEN forplanter seg uendret og kroppen kjøres ikke en gang til (ingen dobbel kjøring)", async () => {
    const { runtime } = fakeRuntime("observe");
    release = installOrgRuntime(runtime);
    const boom = new Error("kroppen feilet");
    const body = vi.fn(async () => { throw boom; });
    await expect(inOrgRuntime("stripe-payment-sync", "tenant-a", body)).rejects.toBe(boom);
    expect(body).toHaveBeenCalledTimes(1);
  });

  it("nesting i observe: kontekstfeilen kommer før kroppen, så kroppen kjører én gang (under den ytre konteksten)", async () => {
    errorLog();
    const { runtime } = fakeRuntime("observe");
    release = installOrgRuntime(runtime);
    const inner = vi.fn(async () => currentOrgRuntime()?.tenant_id);
    await runInOrgRuntime({ tenant_id: "tenant-a", environment: "prod", job_class: "scheduled", capability: { connector_ids: [] } }, async () => {
      const run = await inOrgRuntime("stripe-payment-sync", "tenant-b", inner);
      expect(run).toEqual({ ran: true, value: "tenant-a" });
    });
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

describe("WP-MC9 install: orgRuntimeFailure", () => {
  it("gir den typede runtime-feilen tilbake (kallestedet bokfører den)", () => {
    const err = new OrgRuntimeError("org_facts_unavailable");
    expect(orgRuntimeFailure(err)).toBe(err);
  });

  it("kaster ALT annet videre uendret (en gammel feil blir aldri en stille hopp-over)", () => {
    const boom = new Error("gammel feil");
    expect(() => orgRuntimeFailure(boom)).toThrow(boom);
    expect(() => orgRuntimeFailure("streng")).toThrow();
    expect(() => orgRuntimeFailure(undefined)).toThrow();
    try {
      orgRuntimeFailure(boom);
    } catch (caught) {
      expect(caught).toBe(boom);
    }
  });
});
