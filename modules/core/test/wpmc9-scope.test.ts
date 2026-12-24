import { describe, expect, it } from "vitest";
import type { OrgRuntimeContext } from "@jarvis/contracts";
import * as barrel from "../src/index.ts";
import { OrgRuntimeError, currentOrgRuntime, isOrgRuntimeError } from "../src/index.ts";
// Kontekstinngangen er INTERN (ikke i barrelen, fiksrunde 1, F4): testen importerer den direkte fra scope.ts.
import { runInOrgRuntime } from "../src/org-runtime/scope.ts";

/**
 * WP-MC9 del a (A2, A7): den ambiente org-konteksten (`scope.ts`). Ren, uten database: konteksten er en `AsyncLocalStorage` som kun settes av `runInOrgRuntime`, validert FØR noe kjøres, frosset, og aldri lekker til en annen asynkron kjede eller til neste iterasjon.
 */
function ctx(tenant: string, overrides: Partial<OrgRuntimeContext> = {}): OrgRuntimeContext {
  return { tenant_id: tenant, environment: "prod", job_class: "scheduled", job_id: "stripe-payment-sync", capability: { sweep: "stripe-payment-sync", connector_ids: ["stripe"] }, ...overrides };
}

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("WP-MC9 scope: ambient kontekst", () => {
  it("utenfor en kjøring finnes ingen kontekst", () => {
    expect(currentOrgRuntime()).toBeUndefined();
  });

  it("innenfor gir konteksten orgen, miljøet, jobbklassen og kapabiliteten, og returverdien passerer uendret", async () => {
    const value = await runInOrgRuntime(ctx("tenant-a"), async () => {
      await tick();
      const seen = currentOrgRuntime();
      expect(seen).toEqual(ctx("tenant-a"));
      return "ferdig";
    });
    expect(value).toBe("ferdig");
    expect(currentOrgRuntime()).toBeUndefined();
  });

  it("en synkron funksjon virker også (returverdien er ikke et løfte)", () => {
    expect(runInOrgRuntime(ctx("tenant-a"), () => currentOrgRuntime()?.tenant_id)).toBe("tenant-a");
  });

  it("konteksten er frosset (også kapabilitetslistene): en kropp kan ikke utvide sin egen kapabilitet", () => {
    runInOrgRuntime(ctx("tenant-a"), () => {
      const seen = currentOrgRuntime();
      expect(seen).toBeDefined();
      expect(Object.isFrozen(seen)).toBe(true);
      expect(Object.isFrozen(seen?.capability)).toBe(true);
      expect(Object.isFrozen(seen?.capability.connector_ids)).toBe(true);
      expect(() => {
        (seen as { tenant_id: string }).tenant_id = "tenant-b";
      }).toThrow(TypeError);
      expect(() => {
        (seen?.capability.connector_ids as string[]).push("fiken");
      }).toThrow(TypeError);
    });
  });

  it("kalleren kan ikke endre konteksten i etterkant: den er en kopi", () => {
    const input = ctx("tenant-a");
    runInOrgRuntime(input, () => {
      (input.capability.connector_ids as string[]).push("fiken");
      input.tenant_id = "tenant-b";
      expect(currentOrgRuntime()?.tenant_id).toBe("tenant-a");
      expect(currentOrgRuntime()?.capability.connector_ids).toEqual(["stripe"]);
    });
  });

  it("valgfrie felt (job_id, sweep, secret_ref_ids) tas bare med når de er satt", () => {
    const bare: OrgRuntimeContext = { tenant_id: "tenant-a", environment: "dev", job_class: "background_job", capability: { connector_ids: [] } };
    runInOrgRuntime(bare, () => {
      const seen = currentOrgRuntime();
      expect(seen).toEqual(bare);
      expect("job_id" in (seen as object)).toBe(false);
      expect("sweep" in (seen?.capability as object)).toBe(false);
      expect("secret_ref_ids" in (seen?.capability as object)).toBe(false);
    });
    const withRefs = ctx("tenant-a", { capability: { sweep: "x-sweep", connector_ids: [], secret_ref_ids: ["sref_abcdefghijklmnopqrstuvwxyz"] } });
    runInOrgRuntime(withRefs, () => {
      expect(currentOrgRuntime()?.capability.secret_ref_ids).toEqual(["sref_abcdefghijklmnopqrstuvwxyz"]);
      expect(Object.isFrozen(currentOrgRuntime()?.capability.secret_ref_ids)).toBe(true);
    });
  });
});

describe("WP-MC9 scope: isolasjon mellom kjeder og iterasjoner", () => {
  it("to parallelle kjøringer for hver sin org ser aldri hverandres kontekst (Promise.all, ulike ventetider, tidtakere)", async () => {
    const observed: Record<string, string[]> = { "tenant-a": [], "tenant-b": [] };
    const body = (tenant: string, waits: number[]) => async (): Promise<void> => {
      for (const wait of waits) {
        await tick(wait);
        observed[tenant]?.push(currentOrgRuntime()?.tenant_id ?? "ingen");
        await Promise.resolve();
        observed[tenant]?.push(currentOrgRuntime()?.tenant_id ?? "ingen");
      }
    };
    await Promise.all([runInOrgRuntime(ctx("tenant-a"), body("tenant-a", [5, 1, 3])), runInOrgRuntime(ctx("tenant-b"), body("tenant-b", [1, 4, 2]))]);
    expect(new Set(observed["tenant-a"])).toEqual(new Set(["tenant-a"]));
    expect(new Set(observed["tenant-b"])).toEqual(new Set(["tenant-b"]));
    expect(observed["tenant-a"]).toHaveLength(6);
    expect(observed["tenant-b"]).toHaveLength(6);
    expect(currentOrgRuntime()).toBeUndefined();
  });

  it("en sekvens av iterasjoner lekker ikke: den neste starter uten kontekst, også etter en feil", async () => {
    const seenBefore: Array<string | undefined> = [];
    for (const tenant of ["tenant-a", "tenant-b", "tenant-c"]) {
      seenBefore.push(currentOrgRuntime()?.tenant_id);
      try {
        await runInOrgRuntime(ctx(tenant), async () => {
          await tick();
          if (tenant === "tenant-b") throw new Error("feil i kroppen");
        });
      } catch {
        /* forventet for tenant-b */
      }
    }
    expect(seenBefore).toEqual([undefined, undefined, undefined]);
    expect(currentOrgRuntime()).toBeUndefined();
  });

  it("en feil i kroppen passerer UENDRET (samme objekt) og setter ikke konteksten utenfor", async () => {
    const boom = new Error("original");
    await expect(runInOrgRuntime(ctx("tenant-a"), async () => { throw boom; })).rejects.toBe(boom);
    expect(currentOrgRuntime()).toBeUndefined();
  });

  it("en tidtaker satt INNE i konteksten beholder den, og en tidtaker satt UTENFOR ser den aldri", async () => {
    const outside = new Promise<string>((resolve) => setTimeout(() => resolve(currentOrgRuntime()?.tenant_id ?? "ingen"), 5));
    const inside = await runInOrgRuntime(ctx("tenant-a"), () => new Promise<string>((resolve) => setTimeout(() => resolve(currentOrgRuntime()?.tenant_id ?? "ingen"), 5)));
    expect(inside).toBe("tenant-a");
    expect(await outside).toBe("ingen");
  });
});

describe("WP-MC9 scope: nesting", () => {
  it("å gå inn i en ANNEN org fra innsiden kaster org_runtime_nested_org og kroppen kjører aldri", () => {
    let innerRan = false;
    runInOrgRuntime(ctx("tenant-a"), () => {
      let thrown: unknown;
      try {
        runInOrgRuntime(ctx("tenant-b"), () => {
          innerRan = true;
        });
      } catch (err) {
        thrown = err;
      }
      expect(isOrgRuntimeError(thrown)).toBe(true);
      expect((thrown as OrgRuntimeError).code).toBe("org_runtime_nested_org");
      expect(currentOrgRuntime()?.tenant_id).toBe("tenant-a");
    });
    expect(innerRan).toBe(false);
  });

  it("samme org inne i seg selv: den YTTERSTE konteksten gjelder (en indre kan aldri bytte kapabilitet eller miljø)", () => {
    runInOrgRuntime(ctx("tenant-a"), () => {
      const result = runInOrgRuntime(ctx("tenant-a", { environment: "dev", capability: { sweep: "annet-sveip", connector_ids: ["fiken"] } }), () => currentOrgRuntime());
      expect(result?.environment).toBe("prod");
      expect(result?.capability.connector_ids).toEqual(["stripe"]);
    });
  });

  it("etter at den ytterste er ferdig kan en annen org kjøre (nesting er knyttet til kjeden, ikke til prosessen)", async () => {
    await runInOrgRuntime(ctx("tenant-a"), async () => { await tick(); });
    expect(runInOrgRuntime(ctx("tenant-b"), () => currentOrgRuntime()?.tenant_id)).toBe("tenant-b");
  });

  it("nesting-feilen bærer kun koden, aldri tenant-id", () => {
    runInOrgRuntime(ctx("tenant-a"), () => {
      try {
        runInOrgRuntime(ctx("tenant-b"), () => undefined);
        expect.unreachable();
      } catch (err) {
        expect((err as Error).message).toBe("org_runtime_error: org_runtime_nested_org");
        expect((err as Error).message).not.toContain("tenant-");
      }
    });
  });
});

describe("WP-MC9 scope: validering før noe kjøres", () => {
  const bad: Array<[string, unknown]> = [
    ["tenant-id med stor bokstav", ctx("Tenant-A")],
    ["tom tenant-id", ctx("")],
    ["ukjent miljø", { ...ctx("tenant-a"), environment: "production" }],
    ["ukjent jobbklasse", { ...ctx("tenant-a"), job_class: "cron" }],
    ["jobb-id med mellomrom", { ...ctx("tenant-a"), job_id: "ikke gyldig" }],
    ["ekstra felt (strict)", { ...ctx("tenant-a"), extra: "x" }],
    ["manglende kapabilitet", { tenant_id: "tenant-a", environment: "prod", job_class: "scheduled" }],
    ["ugyldig connector-id", ctx("tenant-a", { capability: { connector_ids: ["Stripe!"] } })],
    ["null", null],
    ["en streng", "tenant-a"]
  ];

  for (const [name, input] of bad) {
    it(`avvises: ${name} (org_runtime_context_invalid, kroppen kjører ikke, ingen kontekst settes)`, () => {
      let ran = false;
      let thrown: unknown;
      try {
        runInOrgRuntime(input as OrgRuntimeContext, () => {
          ran = true;
        });
      } catch (err) {
        thrown = err;
      }
      expect(ran).toBe(false);
      expect(isOrgRuntimeError(thrown)).toBe(true);
      expect((thrown as OrgRuntimeError).code).toBe("org_runtime_context_invalid");
      expect(currentOrgRuntime()).toBeUndefined();
    });
  }

  it("OrgRuntimeError har navnet, koden og kun koden i meldingen; en vanlig feil er ikke en OrgRuntimeError", () => {
    const err = new OrgRuntimeError("org_facts_unavailable");
    expect(err.name).toBe("OrgRuntimeError");
    expect(err.code).toBe("org_facts_unavailable");
    expect(err.message).toBe("org_runtime_error: org_facts_unavailable");
    expect(err).toBeInstanceOf(Error);
    expect(isOrgRuntimeError(err)).toBe(true);
    expect(isOrgRuntimeError(new Error("org_runtime_error: org_facts_unavailable"))).toBe(false);
    expect(isOrgRuntimeError("org_facts_unavailable")).toBe(false);
    expect(isOrgRuntimeError(undefined)).toBe(false);
  });
});

describe("WP-MC9 scope: kontekstinngangen er INTERN (fiksrunde 1, F4)", () => {
  it("barrelen (`@jarvis/core`) eksporterer IKKE runInOrgRuntime, verken som navn eller via `export *`; de øvrige navnene og krokene er der", () => {
    const names = Object.keys(barrel);
    expect(names).not.toContain("runInOrgRuntime");
    for (const name of ["OrgRuntimeError", "isOrgRuntimeError", "currentOrgRuntime", "createOrgRuntime", "installOrgRuntime", "isOrgRuntimeInstalled", "inOrgRuntime", "sweepTargets", "orgRuntimeFailure"]) expect(names, name).toContain(name);
    expect((barrel as Record<string, unknown>)["runInOrgRuntime"]).toBeUndefined();
  });

  it("inngangen virker fortsatt direkte fra scope.ts (testene og installasjonen bruker den derfra), og barrelens lesefunksjon ser samme kontekst", () => {
    expect(barrel.currentOrgRuntime).toBe(currentOrgRuntime);
    expect(runInOrgRuntime(ctx("tenant-a"), () => barrel.currentOrgRuntime()?.tenant_id)).toBe("tenant-a");
  });
});
