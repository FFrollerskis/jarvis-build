import { describe, expect, it } from "vitest";
import { ERROR_CODES, isErrorCode } from "@jarvis/contracts";
import { CapabilityRegistryError, isRegistryReason, reasonFromDatabaseError, REGISTRY_ERROR_CODES, REGISTRY_REASONS } from "../src/errors.ts";

/**
 * WP-EV18: feilene er LUKKEDE (en årsak per feil, aldri fritekst fra en kaller) og hver årsak har en stabil, EKSISTERENDE DX0-kode (ingen ny kode er innført).
 */
describe("registerfeil", () => {
  it("hver årsak har en kode, og hver kode finnes i DX0-katalogen", () => {
    expect(Object.keys(REGISTRY_ERROR_CODES).sort()).toEqual([...REGISTRY_REASONS].sort());
    for (const reason of REGISTRY_REASONS) {
      const code = REGISTRY_ERROR_CODES[reason];
      expect(isErrorCode(code)).toBe(true);
      expect(ERROR_CODES[code].code).toBe(code);
    }
  });

  it("årsakene er unike og skrevet som små bokstaver med understrek", () => {
    expect(new Set(REGISTRY_REASONS).size).toBe(REGISTRY_REASONS.length);
    for (const reason of REGISTRY_REASONS) expect(reason).toMatch(/^[a-z][a-z0-9_]{2,59}$/);
  });

  it("meldingen er `capability_registry:<årsak>` med et valgfritt, trygt token (aldri en rå verdi)", () => {
    expect(new CapabilityRegistryError("edge_illegal").message).toBe("capability_registry:edge_illegal");
    expect(new CapabilityRegistryError("spec_invalid", "tool_refs.0.action").message).toBe("capability_registry:spec_invalid:tool_refs.0.action");
    const leaky = new CapabilityRegistryError("spec_invalid", "secret value with spaces and \"quotes\"");
    expect(leaky.message).toBe("capability_registry:spec_invalid");
    expect(leaky.detail).toBeNull();
    expect(new CapabilityRegistryError("spec_invalid", "x".repeat(81)).detail).toBeNull();
    expect(new CapabilityRegistryError("spec_invalid", "x".repeat(80)).detail).toBe("x".repeat(80));
  });

  it("bærer årsak og kode, og er en Error", () => {
    const e = new CapabilityRegistryError("approval_expired");
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("CapabilityRegistryError");
    expect(e.reason).toBe("approval_expired");
    expect(e.code).toBe("AUTH_TENANT.APPROVAL_EXPIRED");
  });

  it("sikkerhetskritiske årsaker har sikkerhetskoder (tukling, replay, feil tenant)", () => {
    expect(REGISTRY_ERROR_CODES.chain_broken).toBe("SECURITY.TAMPER_DETECTED");
    expect(REGISTRY_ERROR_CODES.spec_hash_mismatch).toBe("SECURITY.TAMPER_DETECTED");
    expect(REGISTRY_ERROR_CODES.approval_replayed).toBe("AUTH_TENANT.APPROVAL_REPLAYED");
    expect(REGISTRY_ERROR_CODES.tenant_mismatch).toBe("AUTH_TENANT.WRONG_ORG");
    expect(REGISTRY_ERROR_CODES.eval_digest_mismatch).toBe("LEARNING_EVAL.SKILL_DRIFT");
    expect(REGISTRY_ERROR_CODES.learning_cannot_transition).toBe("AUTH_TENANT.APPROVER_NOT_AUTHORIZED");
  });

  it("isRegistryReason er en streng vakt", () => {
    for (const reason of REGISTRY_REASONS) expect(isRegistryReason(reason)).toBe(true);
    for (const bad of ["", "unknown", "EDGE_ILLEGAL", 5, null, undefined, {}, "edge_illegal "]) expect(isRegistryReason(bad)).toBe(false);
  });

  it("en databasefeil føres tilbake til årsaken kun når meldingen er vår og årsaken er kjent", () => {
    expect(reasonFromDatabaseError({ message: "capability_registry:edge_illegal" })).toBe("edge_illegal");
    expect(reasonFromDatabaseError({ message: "capability_registry:actor_not_allowed (discovery -> VERIFIED)" })).toBe("actor_not_allowed");
    expect(reasonFromDatabaseError({ message: "capability_registry:not_a_reason" })).toBeNull();
    expect(reasonFromDatabaseError({ message: "something capability_registry:edge_illegal" })).toBeNull();
    expect(reasonFromDatabaseError({ message: 5 })).toBeNull();
    expect(reasonFromDatabaseError(null)).toBeNull();
    expect(reasonFromDatabaseError("capability_registry:edge_illegal")).toBeNull();
    expect(reasonFromDatabaseError(new Error("duplicate key value violates unique constraint"))).toBeNull();
  });
});
