import { describe, expect, it, vi } from "vitest";

// Det FORSTE skannelaget (hele strukturen mot den strukturerte skanneren) er stubbet bort i denne filen, sa det ANDRE laget (hver tekstverdi mot hemmelighetsskanneren og PII-detektorene) provas for seg (testhull G09).
vi.mock("../src/services/secret-scan-structured.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/services/secret-scan-structured.ts")>();
  return { ...original, scanStructuredForSecrets: () => ({ value: null, findings: [] }) };
});

import { ExportRefusal, scanSanitizedExport } from "../src/index.ts";

/**
 * WP-MC5b fiksrunde 1 (G09): `scanSanitizedExport` har TO lag (1: hele strukturen mot `scanStructuredForSecrets`; 2: hver tekstverdi som ikke er bevist syntetisk mot `scanForSecrets` og PII-detektorene). De overlapper i dag, sa ingen test kunne se at det andre laget
 * finnes; her er det forste laget fjernet, og det andre MA felle eksporten alene (forsvar i dybden: en endring i den strukturerte skanneren kan aldri apne eksporten).
 * Alle hemmelighetsliknende verdier er sammensatt ved kjoring.
 */
const token = ["ghp", "R7s8T9u0V1w2X3y4Z5a6B7c8D9e0F1g2H3i4"].join("_");

/** En tabell med EN rad der `tenants.name` (en pseudonym-kolonne: verdien er IKKE et syntetisk pseudonym, sa den skannes som tekst) bærer teksten. */
const tablesWith = (name: string): Record<string, { rows: Array<Record<string, unknown>> }> => ({
  tenants: { rows: [{ tenant_id: "t-1", name, kind: "business", created_at: "2026-12-01T00:00:00.000Z" }] },
  people: { rows: [] }, person_tenants: { rows: [] }, organizations: { rows: [] }, business_units: { rows: [] }
});
const refusalOf = (tables: Record<string, { rows: Array<Record<string, unknown>> }>): ExportRefusal | null => {
  try {
    scanSanitizedExport(tables);
  } catch (e) {
    return e as ExportRefusal;
  }
  return null;
};

describe("G09: det andre skannelaget (tekstverdi for tekstverdi) felles alene", () => {
  it("en hemmelighet i en ikke-syntetisk tekstverdi feller eksporten som secret_detected (kun tabell.kolonne, aldri verdien)", () => {
    const err = refusalOf(tablesWith(`Org ${token}`));
    expect(err).toBeInstanceOf(ExportRefusal);
    expect(err?.code).toBe("secret_detected");
    expect(err?.detail).toEqual(["tenants.name"]);
    expect(err?.message).not.toContain(token);
  });

  it("PII i en ikke-syntetisk tekstverdi feller den som pii_detected (den ENE kolonnen og typen)", () => {
    const email = ["kontakt", "firma-eksempel.no"].join("@");
    const err = refusalOf(tablesWith(`Kontakt ${email}`));
    expect(err?.code).toBe("pii_detected");
    expect(err?.detail[0]).toBe("tenants.name");
    expect(err?.message).not.toContain(email);
  });

  it("en ren tekst uten hemmelighet og PII passerer (stubben stopper ikke alt), og et SYNTETISK pseudonym skannes ikke som tekst", () => {
    expect(refusalOf(tablesWith("Org 1a2b3c4d"))).toBeNull();
    expect(refusalOf(tablesWith("Org en vanlig tekst"))).toBeNull();
  });
});
