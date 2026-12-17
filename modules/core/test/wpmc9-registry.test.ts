import { describe, expect, it } from "vitest";
import { SweepFanoutSpecSchema } from "@jarvis/contracts";
import { NON_FANOUT_SCHEDULER_JOBS, SWEEP_NAMES, SWEEP_REGISTRY, isSweepName, sweepSpec } from "../src/index.ts";

/**
 * WP-MC9 del a (A3, A7): sveipregisteret som data. Klassifiseringen er festet her rad for rad: en endring av en rad (identitet, credential, modell, mottaker, retensjon) må gjøres bevisst og endrer en test, ikke bare avgjørelsen i drift.
 * Vaktene som sammenligner registeret mot `main.ts`, mot eksporterte `run*ForAllTenants` og mot katalogkallerne ligger i `apps/api/test/wpmc9-guards.test.ts`.
 */
const rows = [...SWEEP_REGISTRY.values()];
const names = (pick: (row: (typeof rows)[number]) => boolean): string[] => rows.filter(pick).map((row) => row.job_name).sort();

describe("WP-MC9 registeret: form og innlasting", () => {
  it("har 24 rader (23 funnet på main 33a407cd i 22 filer, pluss EV11-utfallslagersveipet fra B1-flettingen: 23 filer, 24 funksjoner), unike jobbnavn og unike funksjoner", () => {
    expect(rows).toHaveLength(24);
    expect(SWEEP_NAMES).toHaveLength(24);
    expect(new Set(rows.map((row) => row.job_name)).size).toBe(24);
    expect(new Set(rows.map((row) => row.fn)).size).toBe(24);
  });

  it("hver rad består kontraktens skjema på nytt, og nøkkelen er radens jobbnavn", () => {
    for (const [key, row] of SWEEP_REGISTRY) {
      expect(SweepFanoutSpecSchema.safeParse(row).success, key).toBe(true);
      expect(row.job_name).toBe(key);
    }
  });

  it("fordelingen er 15 på business-katalogen (14 + EV11-utfallslagersveipet) og 9 på alle-katalogen", () => {
    expect(rows.filter((row) => row.catalog === "business")).toHaveLength(15);
    expect(rows.filter((row) => row.catalog === "all")).toHaveLength(9);
  });

  it("radene og listene er frosne, og et mutasjonsforsøk kaster", () => {
    expect(Object.isFrozen(SWEEP_NAMES)).toBe(true);
    for (const row of rows) {
      expect(Object.isFrozen(row), row.job_name).toBe(true);
      expect(Object.isFrozen(row.connector_ids), row.job_name).toBe(true);
    }
    const first = rows[0];
    expect(() => {
      (first as { identity: string }).identity = "owner";
    }).toThrow(TypeError);
    expect(() => {
      (first?.connector_ids as string[]).push("stripe");
    }).toThrow(TypeError);
  });

  it("rekkefølgen i SWEEP_NAMES er registerets egen (stabil: SYS-INT leser den)", () => {
    expect([...SWEEP_NAMES]).toEqual([...SWEEP_REGISTRY.keys()]);
    expect(SWEEP_NAMES[0]).toBe("finance-spend-integrity-sweep");
    expect(SWEEP_NAMES[22]).toBe("tool-ledger-reconcile");
    // EV11-tillegget står SIST (indeksene 0-22 er de samme som før flettingen: SYS-INT leser rekkefølgen).
    expect(SWEEP_NAMES[23]).toBe("evolution-outcome-ledger-sweep");
  });

  it("slår opp på navn: ukjente, prototypenavn og ikke-strenger finnes ikke", () => {
    expect(sweepSpec("stripe-payment-sync")?.fn).toBe("runStripePaymentSyncForAllTenants");
    expect(sweepSpec("finnes-ikke")).toBeUndefined();
    expect(sweepSpec("__proto__")).toBeUndefined();
    expect(sweepSpec("constructor")).toBeUndefined();
    expect(isSweepName("stripe-payment-sync")).toBe(true);
    for (const odd of ["", "STRIPE-PAYMENT-SYNC", "__proto__", "toString", 5, null, undefined, {}, ["stripe-payment-sync"]]) expect(isSweepName(odd), String(odd)).toBe(false);
  });
});

describe("WP-MC9 registeret: klassifiseringen rad for rad (festet)", () => {
  it("identitet = owner: kun finance-reconcile, ukebrief og situasjonssveip", () => {
    expect(names((row) => row.identity === "owner")).toEqual(["business-weekly-brief", "finance-reconcile-sweep", "situation-sweep"]);
  });

  it("identitet = system (Q-48, eier-tilkoblet Google via ToolGateway): events-sync, conversation-graph og support-inbox", () => {
    expect(names((row) => row.identity === "system")).toEqual(["business-events-sync", "conversation-graph-sync", "support-inbox-sync"]);
  });

  it("mottaker = eier: de tre eier-identitet-sveipene", () => {
    expect(names((row) => row.audience === "owner")).toEqual(["business-weekly-brief", "finance-reconcile-sweep", "situation-sweep"]);
  });

  it("modellbruk (= modellegress, fiksrunde 1 F3): kun situasjon (valgfri modellassistanse) og memory-retention (LLM-kall); en LOKAL-KUN embedding (memory-reembed, vision-maintenance) er ikke modellegress", () => {
    expect(names((row) => row.uses_model)).toEqual(["memory-retention-sweep", "situation-sweep"]);
    for (const name of ["memory-reembed-sweep", "vision-maintenance-sweep"]) {
      expect(sweepSpec(name)?.uses_model, name).toBe(false);
      expect(sweepSpec(name)?.reason, name).toContain("assertLocalEmbedding");
    }
    expect(sweepSpec("memory-retention-sweep")?.reason).toContain("generateDaily");
  });

  it("omklassifiseringen (F3) rører kun modellfeltet: begge sveipene beholder retensjon, katalog, identitet, mottaker og credentials", () => {
    expect(sweepSpec("vision-maintenance-sweep")).toMatchObject({ catalog: "all", identity: "none", credentials: "none", connector_ids: [], audience: "org_internal", retention: true, scheduler_link: "indirect" });
    expect(sweepSpec("memory-reembed-sweep")).toMatchObject({ catalog: "all", identity: "none", credentials: "none", connector_ids: [], audience: "org_internal", retention: false, scheduler_link: "direct" });
  });

  it("delt eier-credential (owner_global): ti sveip, og INGEN er per_org (RT4: ingen ekstern org sveipes med eierens credentials)", () => {
    expect(names((row) => row.credentials === "owner_global")).toEqual([
      "business-events-sync", "business-weekly-brief", "conversation-graph-sync", "finance-reconcile-sweep", "neonomics-sweep", "situation-sweep", "stripe-payment-sync", "support-inbox-sync", "vipps-payment-sync", "wallester-sweep"
    ]);
    expect(names((row) => row.credentials === "per_org")).toEqual([]);
  });

  it("connector-ider per rad", () => {
    const byName = Object.fromEntries(rows.map((row) => [row.job_name, [...row.connector_ids]]));
    expect(byName).toMatchObject({
      "stripe-payment-sync": ["stripe"], "vipps-payment-sync": ["vipps"], "neonomics-sweep": ["neonomics"], "wallester-sweep": ["wallester"], "finance-reconcile-sweep": ["fiken"],
      "business-weekly-brief": ["telegram"], "situation-sweep": ["telegram"], "business-events-sync": ["gmail", "google_calendar"], "conversation-graph-sync": ["gmail"], "support-inbox-sync": ["gmail"]
    });
    expect(rows.filter((row) => row.credentials === "none").every((row) => row.connector_ids.length === 0)).toBe(true);
  });

  it("retensjonssveip (en ekskludering lar data stå uten konsolidering/sletting): syv (EV11-utfallslageret sletter utløpte beslutningstrær)", () => {
    expect(names((row) => row.retention)).toEqual([
      "business-open-loop-sweep", "evolution-outcome-ledger-sweep", "health-retention-sweep", "location-retention-sweep", "memory-retention-sweep", "vision-maintenance-sweep", "vision-retention-sweep"
    ]);
  });

  it("EV11-utfallslagersveipet (rad 24) er festet felt for felt: rent databasesveip i business-katalogen, org-internt, med retensjon, direkte koblet", () => {
    expect(sweepSpec("evolution-outcome-ledger-sweep")).toMatchObject({
      job_name: "evolution-outcome-ledger-sweep", fn: "runOutcomeLedgerSweepForAllTenants", catalog: "business", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: true, scheduler_link: "direct"
    });
    expect(sweepSpec("evolution-outcome-ledger-sweep")?.indirect_via).toBeUndefined();
    // Begrunnelsen sier hva sveipet gjør og hvorfor feltene står som de gjør (flagget, DELETE, ingen verktøykall/modell).
    const reason = sweepSpec("evolution-outcome-ledger-sweep")?.reason ?? "";
    for (const needle of ["JARVIS_EV_OUTCOME_LEDGER=on", "DELETE", "Ingen verktøykall", "retention: true"]) expect(reason, needle).toContain(needle);
    // Raden gir en ekstern org sveipet (ingen eier-, modell- eller credential-regel treffer), og den er ikke i noen av de eier-/credential-/modell-gruppene over.
    expect(names((row) => row.identity !== "none" || row.credentials !== "none" || row.uses_model || row.audience === "owner")).not.toContain("evolution-outcome-ledger-sweep");
  });

  it("alle-katalogen: location, health, vision (to), memory (fire) og tool-ledger", () => {
    expect(names((row) => row.catalog === "all")).toEqual([
      "health-retention-sweep", "location-retention-sweep", "memory-profile-sweep", "memory-reembed-sweep", "memory-resensitize-sweep", "memory-retention-sweep", "tool-ledger-reconcile", "vision-maintenance-sweep", "vision-retention-sweep"
    ]);
  });

  it("den ene indirekte koblingen er vision-maintenance, og den begrunner hvorfor", () => {
    expect(names((row) => row.scheduler_link === "indirect")).toEqual(["vision-maintenance-sweep"]);
    expect(sweepSpec("vision-maintenance-sweep")?.indirect_via).toContain("vision-runtime.ts");
    expect(rows.filter((row) => row.scheduler_link === "direct").every((row) => row.indirect_via === undefined)).toBe(true);
  });

  it("hver rad har en begrunnelse som peker på hva sveipet gjør, og ingen e-post, nettadresse eller token", () => {
    for (const row of rows) {
      expect(row.reason.length, row.job_name).toBeGreaterThan(40);
      expect(row.reason, row.job_name).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i);
      expect(row.reason, row.job_name).not.toMatch(/https?:\/\//i);
      expect(row.reason, row.job_name).not.toMatch(/\b(sk|rk|ghp|xox[bp])[-_][A-Za-z0-9]{10,}/);
    }
  });
});

describe("WP-MC9 registeret: planlagte jobber som IKKE er fan-out", () => {
  it("fem jobber med begrunnelse, frosset, og ingen overlapp med registeret", () => {
    expect(NON_FANOUT_SCHEDULER_JOBS.map((job) => job.job_name).sort()).toEqual(["connector-health-sweep", "daily-brief", "evolution-radar-sweep", "operational-retention-sweep", "policy-decision-retention-sweep"]);
    expect(Object.isFrozen(NON_FANOUT_SCHEDULER_JOBS)).toBe(true);
    for (const job of NON_FANOUT_SCHEDULER_JOBS) {
      expect(job.reason.length, job.job_name).toBeGreaterThan(40);
      expect(SWEEP_REGISTRY.has(job.job_name as never), job.job_name).toBe(false);
    }
  });
});
