import { describe, expect, it } from "vitest";
import {
  REDISTRIBUTION_LEVELS,
  RIGHTS_PURPOSES,
  SourceRightsSchema,
  evaluateSourceRights,
  exportDenied,
  isLicenseExpired,
  isReviewOverdue,
  redistributionCeiling,
  retentionPolicyOf,
  shareCeilingOfRights,
  type RightsPurpose,
  type SourceRights
} from "../src/rights.ts";
import { NOW, rights, type Raw } from "./fixtures.ts";

const R = (over: Raw = {}): SourceRights => SourceRightsSchema.parse(rights(over));
const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

describe("K6: rettighetsskjema", () => {
  it("er strengt, og retention_days krever innvilget retensjon", () => {
    expect(SourceRightsSchema.safeParse(rights()).success).toBe(true);
    expect(SourceRightsSchema.safeParse({ ...rights(), extra: 1 }).success).toBe(false);
    expect(SourceRightsSchema.safeParse(rights({ retention: "denied", retention_days: 30 })).success).toBe(false);
    expect(SourceRightsSchema.safeParse(rights({ retention: "unknown", retention_days: 30 })).success).toBe(false);
    expect(SourceRightsSchema.safeParse(rights({ retention: "granted", retention_days: 30 })).success).toBe(true);
    expect(SourceRightsSchema.safeParse(rights({ retention_days: 0, retention: "granted" })).success).toBe(false);
  });

  it("alle fem rettigheter er paakrevd (ingen implisitt standard)", () => {
    for (const key of ["access", "retention", "derivative", "redistribution", "export"]) {
      const r = rights();
      delete r[key];
      expect(SourceRightsSchema.safeParse(r).success, key).toBe(false);
    }
  });

  it("avviser ugyldige datoer (30. februar) og ukjente rettighetsverdier", () => {
    expect(SourceRightsSchema.safeParse(rights({ license_expires_at: "2026-02-30T00:00:00.000Z" })).success).toBe(false);
    expect(SourceRightsSchema.safeParse(rights({ review_due_at: "2026-02-30" })).success).toBe(false);
    expect(SourceRightsSchema.safeParse(rights({ access: "maybe" })).success).toBe(false);
    expect(SourceRightsSchema.safeParse(rights({ redistribution: "worldwide" })).success).toBe(false);
  });
});

describe("K6: evaluateSourceRights er fail-closed", () => {
  const purposes: RightsPurpose[] = ["access", "durable_storage", "share", "export"];
  const ctx = (purpose: RightsPurpose) => ({ purpose, now: NOW, target_scope: "company" as const });

  it("alt innvilget og ukjent/ubegrenset redistribusjon slipper gjennom for alle formaal", () => {
    for (const p of purposes) expect(evaluateSourceRights(R(), ctx(p)), p).toEqual({ allowed: true, reasons: [] });
    expect(evaluateSourceRights(R(), { purpose: "raw_retention", now: NOW })).toEqual({ allowed: true, reasons: [] });
  });

  it("UKJENT er aldri ja: hver av de fem rettighetene stenger akkurat sitt formaal", () => {
    expect(evaluateSourceRights(R({ access: "unknown" }), ctx("access")).reasons).toEqual(["access_unknown"]);
    expect(evaluateSourceRights(R({ access: "denied" }), ctx("access")).reasons).toEqual(["access_denied"]);
    expect(evaluateSourceRights(R({ retention: "unknown" }), { purpose: "raw_retention", now: NOW }).reasons).toEqual(["retention_unknown"]);
    expect(evaluateSourceRights(R({ retention: "denied" }), { purpose: "raw_retention", now: NOW }).reasons).toEqual(["retention_denied"]);
    expect(evaluateSourceRights(R({ derivative: "unknown" }), ctx("durable_storage")).reasons).toEqual(["derivative_unknown"]);
    expect(evaluateSourceRights(R({ derivative: "denied" }), ctx("durable_storage")).reasons).toEqual(["derivative_denied"]);
    expect(evaluateSourceRights(R({ redistribution: "unknown" }), ctx("durable_storage")).reasons).toEqual(["redistribution_unknown"]);
    expect(evaluateSourceRights(R({ export: "unknown" }), ctx("export")).reasons).toEqual(["export_unknown"]);
    expect(evaluateSourceRights(R({ export: "denied" }), ctx("export")).reasons).toEqual(["export_denied"]);
  });

  it("en rettighet stenger kun formaalene den gjelder", () => {
    // Retensjon nektet: tilgang, varig lagring av avledet innhold og deling er fortsatt lov.
    const noRetention = R({ retention: "denied" });
    for (const p of purposes) expect(evaluateSourceRights(noRetention, ctx(p)).allowed, p).toBe(true);
    // Eksport nektet: alt unntatt eksport er lov.
    const noExport = R({ export: "denied" });
    for (const p of ["access", "durable_storage", "share"] as const) expect(evaluateSourceRights(noExport, ctx(p)).allowed, p).toBe(true);
    expect(evaluateSourceRights(noExport, ctx("export")).allowed).toBe(false);
    // Avledet lagring nektet: tilgang er fortsatt lov, men varig lagring/deling/eksport er ikke.
    const noDerivative = R({ derivative: "denied" });
    expect(evaluateSourceRights(noDerivative, ctx("access")).allowed).toBe(true);
    for (const p of ["durable_storage", "share", "export"] as const) expect(evaluateSourceRights(noDerivative, ctx(p)).allowed, p).toBe(false);
    // Tilgang nektet stenger alt.
    for (const p of RIGHTS_PURPOSES) expect(evaluateSourceRights(R({ access: "denied" }), { ...ctx(p), retrieved_at: "2026-11-01T00:00:00.000Z" }).allowed, p).toBe(false);
  });

  it("utloept lisens stenger ALT, ogsaa tilgang; utloepstidspunktet selv er utloept", () => {
    const expired = R({ license_expires_at: iso(NOW.getTime() - day), license_id: "lic-9" });
    for (const p of RIGHTS_PURPOSES) {
      const d = evaluateSourceRights(expired, { ...ctx(p), retrieved_at: "2026-11-01T00:00:00.000Z" });
      expect(d.allowed, p).toBe(false);
      expect(d.reasons, p).toContain("license_expired");
    }
    expect(isLicenseExpired(R({ license_expires_at: iso(NOW.getTime()) }), NOW)).toBe(true);
    expect(isLicenseExpired(R({ license_expires_at: iso(NOW.getTime() + 1) }), NOW)).toBe(false);
    expect(isLicenseExpired(R(), NOW)).toBe(false);
    expect(evaluateSourceRights(R({ license_expires_at: iso(NOW.getTime() + day) }), ctx("export")).allowed).toBe(true);
  });

  it("forfalt gjennomgang stenger ny varig bruk, deling og eksport, men ikke ren tilgang", () => {
    const overdue = R({ review_due_at: "2026-11-25" });
    expect(isReviewOverdue(overdue, NOW)).toBe(true);
    expect(isReviewOverdue(R({ review_due_at: "2026-11-27" }), NOW)).toBe(false);
    // Grensen er inklusiv (som for lisensutloep): forfallsdatoen regnes fra midnatt UTC, og eksakt det oeyeblikket er forfalt.
    const midnight = new Date("2026-11-26T00:00:00.000Z");
    expect(isReviewOverdue(R({ review_due_at: "2026-11-26" }), midnight)).toBe(true);
    expect(isReviewOverdue(R({ review_due_at: "2026-11-26" }), new Date(midnight.getTime() - 1))).toBe(false);
    expect(isReviewOverdue(R(), NOW)).toBe(false);
    expect(evaluateSourceRights(overdue, ctx("access")).allowed).toBe(true);
    for (const p of ["durable_storage", "share", "export"] as const) expect(evaluateSourceRights(overdue, ctx(p)).reasons, p).toContain("license_review_overdue");
    expect(evaluateSourceRights(overdue, { purpose: "raw_retention", now: NOW }).reasons).toContain("license_review_overdue");
  });

  it("deling krever mal-scope og at redistribusjonsgrensen daekker det", () => {
    expect(evaluateSourceRights(R(), { purpose: "share", now: NOW }).reasons).toEqual(["target_scope_required"]);
    expect(evaluateSourceRights(R(), { purpose: "export", now: NOW }).reasons).toEqual(["target_scope_required"]);
    const company = R({ redistribution: "company" });
    expect(evaluateSourceRights(company, { purpose: "share", now: NOW, target_scope: "company" }).allowed).toBe(true);
    expect(evaluateSourceRights(company, { purpose: "share", now: NOW, target_scope: "business_unit" }).allowed).toBe(true);
    expect(evaluateSourceRights(company, { purpose: "share", now: NOW, target_scope: "empire" }).reasons).toEqual(["redistribution_below_target"]);
    expect(evaluateSourceRights(company, { purpose: "share", now: NOW, target_scope: "global" }).reasons).toEqual(["redistribution_below_target"]);
    const none = R({ redistribution: "none" });
    expect(evaluateSourceRights(none, { purpose: "share", now: NOW, target_scope: "private" }).allowed).toBe(true);
    expect(evaluateSourceRights(none, { purpose: "share", now: NOW, target_scope: "company" }).allowed).toBe(false);
    // Eksport foelger samme redistribusjonsgrense.
    expect(evaluateSourceRights(company, { purpose: "export", now: NOW, target_scope: "global" }).reasons).toEqual(["redistribution_below_target"]);
  });

  it("ukjent redistribusjon gir ALDRI «below target»-grunn, men den egne grunnen (ingen dobbeltrapportering)", () => {
    const d = evaluateSourceRights(R({ redistribution: "unknown" }), { purpose: "share", now: NOW, target_scope: "private" });
    expect(d.reasons).toEqual(["redistribution_unknown"]);
  });

  it("flere brudd rapporteres alle, i fast rekkefoelge", () => {
    const d = evaluateSourceRights(R({ access: "unknown", derivative: "denied", export: "unknown", redistribution: "unknown", license_expires_at: iso(NOW.getTime() - 1) }), ctx("export"));
    expect(d.reasons).toEqual(["license_expired", "access_unknown", "derivative_denied", "redistribution_unknown", "export_unknown"]);
    expect(d.allowed).toBe(false);
  });

  it("raa retensjon: vindu fra innhenting, krever retrieved_at ved begrenset vindu", () => {
    const limited = R({ retention: "granted", retention_days: 30 });
    const retrieved = iso(NOW.getTime() - 10 * day);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: retrieved }).allowed).toBe(true);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: iso(NOW.getTime() - 31 * day) }).reasons).toEqual(["retention_window_elapsed"]);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW }).reasons).toEqual(["retrieved_at_required"]);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: "ikke-en-dato" }).reasons).toEqual(["retrieved_at_required"]);
    // Ubegrenset retensjon trenger ikke retrieved_at.
    expect(evaluateSourceRights(R({ retention: "granted", retention_days: null }), { purpose: "raw_retention", now: NOW }).allowed).toBe(true);
    // Grensen (fiks-runde 1, A-L3: samme semantikk som lisensen, `>=`): ett ms FOER fristen er innenfor; akkurat paa fristen og etter er raateksten ikke lenger tillatt.
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: new Date(NOW.getTime() - 1), retrieved_at: iso(NOW.getTime() - 30 * day) }).allowed).toBe(true);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: iso(NOW.getTime() - 30 * day) }).reasons).toEqual(["retention_window_elapsed"]);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: new Date(NOW.getTime() + 1), retrieved_at: iso(NOW.getTime() - 30 * day) }).reasons).toEqual(["retention_window_elapsed"]);
  });
});

describe("K6: avledede grenser", () => {
  it("redistribusjonsnivaa mapper til scope-grense", () => {
    expect(REDISTRIBUTION_LEVELS.map((l) => [l, redistributionCeiling(l)])).toEqual([
      ["unrestricted", "global"],
      ["empire", "empire"],
      ["company", "company"],
      ["business_unit", "business_unit"],
      ["none", "private"],
      ["unknown", "none"]
    ]);
  });

  it("shareCeilingOfRights: none naar kilden ikke kan lagres varig, ellers redistribusjonsgrensen", () => {
    expect(shareCeilingOfRights(R(), NOW)).toBe("global");
    expect(shareCeilingOfRights(R({ redistribution: "company" }), NOW)).toBe("company");
    expect(shareCeilingOfRights(R({ redistribution: "unknown" }), NOW)).toBe("none");
    expect(shareCeilingOfRights(R({ derivative: "denied" }), NOW)).toBe("none");
    expect(shareCeilingOfRights(R({ derivative: "unknown" }), NOW)).toBe("none");
    expect(shareCeilingOfRights(R({ access: "unknown" }), NOW)).toBe("none");
    expect(shareCeilingOfRights(R({ license_expires_at: iso(NOW.getTime() - 1) }), NOW)).toBe("none");
    expect(shareCeilingOfRights(R({ review_due_at: "2026-11-01" }), NOW)).toBe("none");
    // Eksport nektet endrer ikke scope-grensen.
    expect(shareCeilingOfRights(R({ export: "denied" }), NOW)).toBe("global");
  });

  it("exportDenied er fail-closed (kun granted + gyldig lisens tillater eksport)", () => {
    expect(exportDenied(R(), NOW)).toBe(false);
    expect(exportDenied(R({ export: "denied" }), NOW)).toBe(true);
    expect(exportDenied(R({ export: "unknown" }), NOW)).toBe(true);
    expect(exportDenied(R({ license_expires_at: iso(NOW.getTime() - 1) }), NOW)).toBe(true);
  });

  it("retentionPolicyOf gir slettefrist som ren data", () => {
    const retrieved = "2026-11-01T00:00:00.000Z";
    expect(retentionPolicyOf(R({ retention: "denied" }), retrieved)).toEqual({ kind: "denied" });
    expect(retentionPolicyOf(R({ retention: "unknown" }), retrieved)).toEqual({ kind: "unknown" });
    expect(retentionPolicyOf(R({ retention: "granted", retention_days: null }), retrieved)).toEqual({ kind: "unlimited" });
    expect(retentionPolicyOf(R({ retention: "granted", retention_days: 10 }), retrieved)).toEqual({ kind: "until", at_ms: Date.parse(retrieved) + 10 * day });
    expect(retentionPolicyOf(R({ retention: "granted", retention_days: 10 }), "foo")).toEqual({ kind: "invalid_retrieved_at" });
  });
});
