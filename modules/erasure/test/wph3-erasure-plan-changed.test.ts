import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ERASURE_CATALOGUE_VERSION, ERASURE_PLAN_CHANGED, ERASURE_PLAN_CONTRACT_VERSION, erasurePlanDigest, firstCountMismatch, type ErasureScope } from "../src/index.ts";

/**
 * WP-H3 fiksrunde 1 (D2b, review A-M2/B-2): rene deler av «det bekreftede antallet er det som slettes» - ingen database. Selve rollbacken mot en ekte Postgres er bevist i `apps/api/test/wph3-memory-data-erase-protocol-db.test.ts`.
 *  - `firstCountMismatch`: sammenligningen mellom bekreftede og faktiske slette-antall (begge retninger, manglende tabell = 0, deterministisk rekkefølge);
 *  - `ERASURE_PLAN_CHANGED`: en FAST kode (aldri fri tekst);
 *  - `erasurePlanDigest`: uavhengig omregning og en festet gullverdi, slik at katalogversjonen og kontraktsversjonen faktisk inngår (en endring må være bevisst).
 */
describe("firstCountMismatch: bekreftede mot faktiske slette-antall", () => {
  it("like tellinger gir undefined: også to tomme sett og tabeller som kun har 0", () => {
    expect(firstCountMismatch({}, {})).toBeUndefined();
    expect(firstCountMismatch({ memory_items: 3, deadlines: 1 }, { deadlines: 1, memory_items: 3 })).toBeUndefined();
    expect(firstCountMismatch({ memory_items: 0, summaries: 0 }, { memory_items: 0, summaries: 0 })).toBeUndefined();
  });

  it("avviker en tabell, i HVER retning (flere eller færre slettet enn bekreftet), kommer tabellen og begge tallene tilbake", () => {
    expect(firstCountMismatch({ memory_items: 1 }, { memory_items: 2 })).toEqual({ table: "memory_items", expected: 1, actual: 2 });
    expect(firstCountMismatch({ memory_items: 2 }, { memory_items: 1 })).toEqual({ table: "memory_items", expected: 2, actual: 1 });
    expect(firstCountMismatch({ memory_items: 5, deadlines: 1 }, { memory_items: 5, deadlines: 0 })).toEqual({ table: "deadlines", expected: 1, actual: 0 });
  });

  it("en tabell som mangler på den ene siden regnes som 0 (begge veier), og en mangler med 0 er ikke et avvik", () => {
    expect(firstCountMismatch({}, { deadlines: 2 })).toEqual({ table: "deadlines", expected: 0, actual: 2 });
    expect(firstCountMismatch({ deadlines: 2 }, {})).toEqual({ table: "deadlines", expected: 2, actual: 0 });
    expect(firstCountMismatch({}, { deadlines: 0 })).toBeUndefined();
    expect(firstCountMismatch({ deadlines: 0 }, {})).toBeUndefined();
  });

  it("rapporterer det FØRSTE avviket i alfabetisk rekkefølge, uavhengig av nøkkelrekkefølgen (deterministisk)", () => {
    const expected = { zeta: 1, alfa: 1, midt: 1 };
    const actual = { midt: 2, zeta: 2, alfa: 2 };
    expect(firstCountMismatch(expected, actual)).toEqual({ table: "alfa", expected: 1, actual: 2 });
    expect(firstCountMismatch({ alfa: 1, midt: 1, zeta: 1 }, { zeta: 2, midt: 2, alfa: 2 })).toEqual({ table: "alfa", expected: 1, actual: 2 });
    // alfa er lik: da er det midt som kommer først
    expect(firstCountMismatch({ alfa: 2, midt: 1, zeta: 1 }, { zeta: 2, midt: 2, alfa: 2 })).toEqual({ table: "midt", expected: 1, actual: 2 });
  });

  it("endrer ikke inndata", () => {
    const expected = Object.freeze({ b: 1, a: 1 });
    const actual = Object.freeze({ a: 2 });
    expect(firstCountMismatch(expected, actual)).toEqual({ table: "a", expected: 1, actual: 2 });
    expect(expected).toEqual({ b: 1, a: 1 });
    expect(actual).toEqual({ a: 2 });
  });
});

describe("ERASURE_PLAN_CHANGED", () => {
  it("er en fast, kort kode (aldri fri tekst) som ikke kan inneholde innhold", () => {
    expect(ERASURE_PLAN_CHANGED).toBe("plan_changed");
    expect(ERASURE_PLAN_CHANGED).toMatch(/^[a-z_]{1,40}$/);
  });
});

/** Kanonisk JSON slik filhodet i `memory-data-plan.ts` beskriver den: nøklene sortert på alle nivåer. Skrevet på nytt her (ikke importert), så testen er et uavhengig bevis. */
function canon(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canon(v)}`).join(",")}}`;
}

describe("erasurePlanDigest: hva digesten faktisk binder (omregnet uavhengig)", () => {
  const scope: ErasureScope = { type: "memory_space", tenant_id: "tenant-gold", memory_space_id: "business" };
  const affected = { memory_items: 3, deadlines: 1, summaries: 0 };

  it("er SHA-256 av kanonisk JSON over kontraktsversjon, KATALOGVERSJON, omfang og ALLE tellinger (også nuller)", () => {
    const expected = createHash("sha256").update(canon({ v: ERASURE_PLAN_CONTRACT_VERSION, catalogue: ERASURE_CATALOGUE_VERSION, scope, affected })).digest("hex");
    expect(erasurePlanDigest(scope, affected)).toBe(expected);
    // katalogversjonen inngår faktisk: en digest uten den er en ANNEN digest (en tidligere sett plan blir ugyldig når katalogen endres)
    const withoutCatalogue = createHash("sha256").update(canon({ v: ERASURE_PLAN_CONTRACT_VERSION, scope, affected })).digest("hex");
    expect(erasurePlanDigest(scope, affected)).not.toBe(withoutCatalogue);
    const withoutVersion = createHash("sha256").update(canon({ catalogue: ERASURE_CATALOGUE_VERSION, scope, affected })).digest("hex");
    expect(erasurePlanDigest(scope, affected)).not.toBe(withoutVersion);
  });

  it("er festet til en gullverdi: endres kontrakts- eller katalogversjonen (eller formatet), må denne endres BEVISST - da er en tidligere sett plan ugyldig", () => {
    expect(ERASURE_PLAN_CONTRACT_VERSION).toBe(1);
    expect(ERASURE_CATALOGUE_VERSION).toBe(2);
    expect(erasurePlanDigest(scope, affected)).toBe("d2e0a4edf2b75a32e3064f93bfc451b42a98d6544f72620e49c947b98271f6d2");
  });
});
