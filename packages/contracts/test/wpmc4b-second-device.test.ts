import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_V2_SECOND_DEVICE_DOMAIN,
  DEVICE_KINDS,
  SECOND_DEVICE_DENIAL_CODES,
  SECOND_DEVICE_KIND_TABLE,
  SECOND_DEVICE_MAX_CLOCK_SKEW_MS,
  approvalV2PayloadOf,
  approvalV2SecondDeviceBytes,
  evaluateSecondDeviceEvidence,
  parseSecondDeviceSigningBytes,
  secondDeviceKindAllowed,
  signApprovalV2,
  type SecondDeviceBinding,
  type SecondDeviceCandidate,
  type SecondDeviceEvidence,
  type SecondDevicePrimary,
  type SecondDeviceRequest
} from "../src/index.ts";

/** Hver rad er håndskrevet. Tabellen over enhetstyper er den LUKKEDE listen fra byggeordren (K2 d). */
describe("A: enhetstype-tabellen", () => {
  it("dekker HVER enhetstype (ingen kan mangle), og kun disse er tillatt", () => {
    expect(Object.keys(SECOND_DEVICE_KIND_TABLE).sort()).toEqual([...DEVICE_KINDS].sort());
    const allowed = DEVICE_KINDS.filter((kind) => SECOND_DEVICE_KIND_TABLE[kind].allowed).sort();
    expect(allowed).toEqual(["iphone", "mac", "watch", "web_browser", "windows"]);
  });

  it("voice_gateway, telegram_gateway, api_client, service og legacy_unknown er aldri en andre enhet", () => {
    for (const kind of ["voice_gateway", "telegram_gateway", "api_client", "service", "legacy_unknown"]) expect(secondDeviceKindAllowed(kind)).toBe(false);
  });

  it("interim er nøyaktig web/desktop (mac, windows, web_browser); iphone og watch er ikke interim", () => {
    const interim = DEVICE_KINDS.filter((kind) => SECOND_DEVICE_KIND_TABLE[kind].interim).sort();
    expect(interim).toEqual(["mac", "web_browser", "windows"]);
    for (const kind of interim) expect(SECOND_DEVICE_KIND_TABLE[kind].allowed).toBe(true);
  });

  it("hver rad har en begrunnelse (S1: begrunn hver rad)", () => {
    for (const kind of DEVICE_KINDS) expect(SECOND_DEVICE_KIND_TABLE[kind].rationale.length).toBeGreaterThan(20);
  });

  it.each([undefined, null, "", "IPHONE", "iphone ", 3, {}, "tablet"])("en verdi utenfor den lukkede listen (%j) er aldri tillatt (fail closed)", (value) => {
    expect(secondDeviceKindAllowed(value)).toBe(false);
  });

  it("klokkeavviket er det samme som godkjenningens (30 s)", () => {
    expect(SECOND_DEVICE_MAX_CLOCK_SKEW_MS).toBe(30_000);
  });
});

const TENANT = "t-a";
const PRIMARY = "d-primary";
const SECOND = "d-second";
const PERSON = "p-approver";
const NOW = Date.parse("2026-06-15T10:00:00.000Z");

function evidence(patch: Partial<SecondDeviceEvidence> = {}): SecondDeviceEvidence {
  return { kind: "second_device_signature", device_id: SECOND, signed_at: new Date(NOW).toISOString(), signature: "c2ln", ...patch };
}
const request = (patch: Partial<SecondDeviceRequest> = {}): SecondDeviceRequest => ({ tenant_id: TENANT, primary_device_id: PRIMARY, approver_person_id: PERSON, evidence: evidence(), ...patch });
const binding = (patch: Partial<SecondDeviceBinding> = {}): SecondDeviceBinding => ({ tenant_id: TENANT, approving_device_id: PRIMARY, approver_person_id: PERSON, nonce: "n".repeat(20), request_digest: "a".repeat(64), issued_at_ms: NOW, expires_at_ms: NOW + 60_000, ...patch });
const trustedFacts = { state: "trusted", device_kind_source: "enrollment_ticket", evidence: [] as unknown[] };
const candidate = (patch: Partial<SecondDeviceCandidate> = {}): SecondDeviceCandidate => ({
  tenant_id: TENANT, person_id: PERSON, device_id: SECOND, device_kind: "iphone", revoked: false, key_fingerprint: "f".repeat(64), trust: trustedFacts, signature_ok: true, ...patch
});
const primary: SecondDevicePrimary = { device_id: PRIMARY, key_fingerprint: "e".repeat(64) };

function evaluate(over: { request?: SecondDeviceRequest; binding?: SecondDeviceBinding | null; candidate?: SecondDeviceCandidate | null; primary?: SecondDevicePrimary | null; now_ms?: number } = {}): string {
  const verdict = evaluateSecondDeviceEvidence({
    request: over.request ?? request(), binding: over.binding === undefined ? binding() : over.binding, candidate: over.candidate === undefined ? candidate() : over.candidate,
    primary: over.primary === undefined ? primary : over.primary, now_ms: over.now_ms ?? NOW
  });
  return verdict.ok ? "ok" : verdict.code;
}

describe("B: evaluateSecondDeviceEvidence, én rad pr betingelse", () => {
  it("alt i orden er ok", () => {
    expect(evaluate()).toBe("ok");
  });

  it("input: ikke-endelig klokke er input_invalid", () => {
    expect(evaluate({ now_ms: Number.NaN })).toBe("input_invalid");
    expect(evaluate({ now_ms: Number.POSITIVE_INFINITY })).toBe("input_invalid");
  });

  it("(g) binding: manglende eller feil binding er binding_mismatch", () => {
    expect(evaluate({ binding: null })).toBe("binding_mismatch");
    expect(evaluate({ binding: binding({ tenant_id: "t-b" }) })).toBe("binding_mismatch");
    expect(evaluate({ binding: binding({ approving_device_id: "d-annen" }) })).toBe("binding_mismatch");
    expect(evaluate({ binding: binding({ approver_person_id: "p-annen" }) })).toBe("binding_mismatch");
    expect(evaluate({ binding: binding({ issued_at_ms: Number.NaN }) })).toBe("binding_mismatch");
    expect(evaluate({ binding: binding({ expires_at_ms: Number.NaN }) })).toBe("binding_mismatch");
  });

  it("(b) beviset kan ikke være hovedenheten selv", () => {
    expect(evaluate({ request: request({ evidence: evidence({ device_id: PRIMARY }) }) })).toBe("same_device_as_primary");
  });

  it("(a) ikke registrert, feil enhetsrad, feil tenant og feil person", () => {
    expect(evaluate({ candidate: null })).toBe("not_registered");
    expect(evaluate({ candidate: candidate({ device_id: "d-annen" }) })).toBe("not_registered");
    expect(evaluate({ candidate: candidate({ tenant_id: "t-b" }) })).toBe("tenant_mismatch");
    expect(evaluate({ candidate: candidate({ person_id: "p-annen" }) })).toBe("not_owned_by_approver");
  });

  it("(b) nøkkelnivå: hovedenhet uten nøkkel/rad, kandidat uten nøkkel, samme nøkkel, samme enhetsrad", () => {
    expect(evaluate({ primary: null })).toBe("primary_unavailable");
    expect(evaluate({ primary: { device_id: PRIMARY, key_fingerprint: null } })).toBe("primary_unavailable");
    expect(evaluate({ primary: { device_id: "d-annen", key_fingerprint: "e".repeat(64) } })).toBe("primary_unavailable");
    expect(evaluate({ candidate: candidate({ key_fingerprint: null }) })).toBe("no_key");
    expect(evaluate({ candidate: candidate({ key_fingerprint: primary.key_fingerprint }) })).toBe("same_key_as_primary");
  });

  it("(c) tilbakekalt, tillit og posture", () => {
    expect(evaluate({ candidate: candidate({ revoked: true }) })).toBe("revoked");
    expect(evaluate({ candidate: candidate({ trust: null }) })).toBe("not_trusted");
    expect(evaluate({ candidate: candidate({ trust: { ...trustedFacts, state: "limited" } }) })).toBe("not_trusted");
    expect(evaluate({ candidate: candidate({ trust: { ...trustedFacts, state: "revoked" } }) })).toBe("not_trusted");
    expect(evaluate({ candidate: candidate({ trust: { ...trustedFacts, state: "ukjent" } }) })).toBe("not_trusted");
    expect(evaluate({ candidate: candidate({ trust: { ...trustedFacts, device_kind_source: "legacy_label" } }) })).toBe("not_trusted");
    expect(evaluate({ candidate: candidate({ trust: { ...trustedFacts, device_kind_source: "trusted_provisioning" } }) })).toBe("ok");
  });

  it("(d) enhetstype: hver kind etter tabellen", () => {
    for (const kind of DEVICE_KINDS) {
      const result = evaluate({ candidate: candidate({ device_kind: kind }) });
      if (SECOND_DEVICE_KIND_TABLE[kind].allowed) expect(result, kind).toBe("ok");
      else expect(result, kind).toBe(kind === "legacy_unknown" ? "kind_not_allowed" : "kind_not_allowed");
    }
    expect(evaluate({ candidate: candidate({ device_kind: "tablet" }) })).toBe("kind_not_allowed");
  });

  it("(e) signaturen", () => {
    expect(evaluate({ candidate: candidate({ signature_ok: false }) })).toBe("bad_signature");
  });

  it("(f) tid: grenser ±1 ms rundt klokkeavviket, utløpet og nyttelastens utstedelse", () => {
    const skew = SECOND_DEVICE_MAX_CLOCK_SKEW_MS;
    const at = (ms: number): SecondDeviceRequest => request({ evidence: evidence({ signed_at: new Date(ms).toISOString() }) });
    expect(evaluate({ request: at(NOW + skew) })).toBe("ok");
    expect(evaluate({ request: at(NOW + skew + 1) })).toBe("signed_in_future");
    expect(evaluate({ request: at(NOW - skew) })).toBe("ok");
    expect(evaluate({ request: at(NOW - skew - 1) })).toBe("signed_before_issue");
    // utløp: now < expires, signed_at kan være lik utløpet men ikke etter
    expect(evaluate({ request: at(NOW + 60_000), now_ms: NOW + 59_999 })).toBe("ok");
    expect(evaluate({ request: at(NOW + 60_001), now_ms: NOW + 59_999 })).toBe("signed_after_expiry");
    // en utløpt godkjenning (now >= expires)
    expect(evaluate({ now_ms: NOW + 60_000 })).toBe("approval_expired");
    expect(evaluate({ now_ms: NOW + 59_999, request: at(NOW + 59_999) })).toBe("ok");
    expect(evaluate({ request: request({ evidence: evidence({ signed_at: "nei" }) }) })).toBe("signed_at_invalid");
  });

  it("rekkefølgen er fast: binding går foran (a), (a) foran (b), (b) foran (c), (c) foran (d), (d) foran (e), (e) foran (f)", () => {
    expect(evaluate({ binding: null, candidate: null })).toBe("binding_mismatch");
    expect(evaluate({ candidate: null, primary: null })).toBe("not_registered");
    expect(evaluate({ candidate: candidate({ person_id: "p-annen", key_fingerprint: primary.key_fingerprint }) })).toBe("not_owned_by_approver");
    expect(evaluate({ candidate: candidate({ key_fingerprint: primary.key_fingerprint, revoked: true }) })).toBe("same_key_as_primary");
    expect(evaluate({ candidate: candidate({ revoked: true, device_kind: "service" }) })).toBe("revoked");
    expect(evaluate({ candidate: candidate({ trust: { ...trustedFacts, state: "limited" }, device_kind: "service" }) })).toBe("not_trusted");
    expect(evaluate({ candidate: candidate({ device_kind: "service", signature_ok: false }) })).toBe("kind_not_allowed");
    expect(evaluate({ candidate: candidate({ signature_ok: false }), now_ms: NOW + 600_000 })).toBe("bad_signature");
  });

  it("alle interne koder er i den lukkede listen", () => {
    for (const code of ["input_invalid", "binding_mismatch", "same_device_as_primary", "not_registered", "tenant_mismatch", "not_owned_by_approver", "primary_unavailable", "no_key", "same_key_as_primary", "revoked", "not_trusted", "kind_not_allowed", "bad_signature", "signed_at_invalid", "signed_in_future", "signed_before_issue", "signed_after_expiry", "approval_expired", "initiator_not_distinct", "lookup_failed"]) {
      expect(SECOND_DEVICE_DENIAL_CODES as readonly string[]).toContain(code);
    }
    expect(SECOND_DEVICE_DENIAL_CODES).toHaveLength(20);
  });
});

describe("C: parseSecondDeviceSigningBytes (g)", () => {
  const pair = generateKeyPairSync("ed25519");
  const approval = signApprovalV2(pair.privateKey, {
    tool_id: "tool_x", action: "act", parameters: {}, tenant_id: TENANT, person_id: PERSON, approver_person_id: PERSON, approving_device_id: PRIMARY, policy_version: 0,
    nonce: "nonce-parse-0000000001", issued_at: new Date(NOW).toISOString(), ttl_ms: 60_000
  });

  it("leser bindingen fra bytene den andre enheten faktisk signerer", () => {
    const bytes = approvalV2SecondDeviceBytes(approvalV2PayloadOf(approval));
    expect(parseSecondDeviceSigningBytes(bytes)).toEqual({
      tenant_id: TENANT, approving_device_id: PRIMARY, approver_person_id: PERSON, nonce: "nonce-parse-0000000001", request_digest: approval.request_digest, issued_at_ms: NOW, expires_at_ms: NOW + 60_000
    });
  });

  it("en annen nonce gir en annen binding og ANDRE bytes (beviset kan ikke flyttes)", () => {
    const other = signApprovalV2(pair.privateKey, { tool_id: "tool_x", action: "act", parameters: {}, tenant_id: TENANT, person_id: PERSON, approver_person_id: PERSON, approving_device_id: PRIMARY, policy_version: 0, nonce: "nonce-parse-0000000002", issued_at: new Date(NOW).toISOString(), ttl_ms: 60_000 });
    const a = approvalV2SecondDeviceBytes(approvalV2PayloadOf(approval));
    const b = approvalV2SecondDeviceBytes(approvalV2PayloadOf(other));
    expect(a.equals(b)).toBe(false);
    const sig = sign(null, a, pair.privateKey);
    expect(sig.length).toBe(64);
  });

  it("avviser feil domene (hovedsignaturens bytes), ugyldig JSON, manglende felt og en nyttelast som bærer et bevis", () => {
    expect(parseSecondDeviceSigningBytes(Buffer.from("jarvis.signed-approval.v2\n{}", "utf8"))).toBeNull();
    expect(parseSecondDeviceSigningBytes(Buffer.from("nonsens", "utf8"))).toBeNull();
    expect(parseSecondDeviceSigningBytes(Buffer.from("jarvis.signed-approval.v2.second-device\nikke json", "utf8"))).toBeNull();
    const withEvidence = signApprovalV2(pair.privateKey, {
      tool_id: "tool_x", action: "act", parameters: {}, tenant_id: TENANT, person_id: PERSON, approver_person_id: PERSON, approving_device_id: PRIMARY, policy_version: 0, nonce: "nonce-parse-0000000003",
      issued_at: new Date(NOW).toISOString(), second_device_evidence: evidence()
    });
    const text = `jarvis.signed-approval.v2.second-device\n${JSON.stringify(approvalV2PayloadOf(withEvidence))}`;
    expect(parseSecondDeviceSigningBytes(Buffer.from(text, "utf8"))).toBeNull();
    const mainBytes = Buffer.from(`jarvis.signed-approval.v2\n${JSON.stringify(approvalV2PayloadOf(approval))}`, "utf8");
    expect(parseSecondDeviceSigningBytes(mainBytes)).toBeNull();
  });

  it("(fiks-runde 1, SD16) et fremmed prefiks av NØYAKTIG samme lengde foran en gyldig nyttelast avvises (prefikset sjekkes, ikke bare lengden)", () => {
    const body = JSON.stringify(approvalV2PayloadOf(approval));
    const good = `${APPROVAL_V2_SECOND_DEVICE_DOMAIN}\n${body}`;
    expect(parseSecondDeviceSigningBytes(Buffer.from(good, "utf8"))).not.toBeNull();
    // Samme lengde, ett tegn endret i domenet, resten identisk: kun prefikssjekken kan felle disse.
    const last = APPROVAL_V2_SECOND_DEVICE_DOMAIN.length - 1;
    const flippedLast = `${APPROVAL_V2_SECOND_DEVICE_DOMAIN.slice(0, last)}${APPROVAL_V2_SECOND_DEVICE_DOMAIN[last] === "x" ? "y" : "x"}\n${body}`;
    const flippedFirst = `${APPROVAL_V2_SECOND_DEVICE_DOMAIN[0] === "j" ? "k" : "j"}${APPROVAL_V2_SECOND_DEVICE_DOMAIN.slice(1)}\n${body}`;
    const noNewline = `${APPROVAL_V2_SECOND_DEVICE_DOMAIN} ${body}`;
    for (const text of [flippedLast, flippedFirst, noNewline]) {
      expect(text.length).toBe(good.length);
      expect(parseSecondDeviceSigningBytes(Buffer.from(text, "utf8"))).toBeNull();
    }
    // Hovedsignaturens domene med en gyldig bindingsnyttelast bak: skal heller ikke leses som den andre enhetens bytes.
    const mainDomain = Buffer.from(`${APPROVAL_V2_SECOND_DEVICE_DOMAIN.slice(0, APPROVAL_V2_SECOND_DEVICE_DOMAIN.length - ".second-device".length)}\n${body}`, "utf8");
    expect(parseSecondDeviceSigningBytes(mainDomain)).toBeNull();
  });
});
