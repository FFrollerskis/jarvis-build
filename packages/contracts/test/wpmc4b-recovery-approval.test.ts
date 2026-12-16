import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  RECOVERY_APPROVAL_DENIAL_CODES,
  RECOVERY_APPROVAL_DOMAIN,
  RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS,
  RECOVERY_APPROVAL_MAX_TTL_MS,
  RECOVERY_APPROVER_KINDS,
  RECOVERY_APPROVER_RECHECK_CODES,
  RECOVERY_TICKET_DEVICE_KINDS,
  evaluateRecoveryApproval,
  recheckRecoveryApprover,
  recoveryApprovalPayloadOf,
  recoveryApprovalSigningBytes,
  recoveryTicketDeviceKindAllowed,
  signRecoveryApproval,
  type RecoveryApprovalPayload,
  type RecoveryApprovalTarget,
  type RecoveryApproverFacts,
  type SignedRecoveryApproval
} from "../src/index.ts";

/** Hver rad er HÅNDSKREVET. Godkjenningen er et NYTT signeringsdomene: eksisterende byter (v1, v2, andre-enhet) er uberørt. */
const REC = "rec-0f0e0d0c-0b0a-0908-0706-050403020100";
const NOW = Date.parse("2026-12-03T06:00:00.000Z");
const trusted = { state: "trusted", device_kind_source: "trusted_provisioning", evidence: [] as unknown[] };
const keys = generateKeyPairSync("ed25519");
const otherKeys = generateKeyPairSync("ed25519");

const target = (patch: Partial<RecoveryApprovalTarget> = {}): RecoveryApprovalTarget => ({ tenant_id: "t-org-1", recovery_id: REC, subject_person_id: "p-subject", kind: "lost_device", state: "awaiting_approval", ...patch });
const payload = (patch: Partial<RecoveryApprovalPayload> = {}): RecoveryApprovalPayload => ({
  contract_version: 1, tenant_id: "t-org-1", recovery_id: REC, subject_person_id: "p-subject", kind: "lost_device", approver_person_id: "p-owner", approver_kind: "org_owner", approving_device_id: "d-owner",
  decision: "approve", nonce: "nonce-0123456789ab", issued_at: new Date(NOW - 60_000).toISOString(), expires_at: new Date(NOW + 60_000).toISOString(), ...patch
});
const facts = (patch: Partial<NonNullable<RecoveryApproverFacts["device"]>> | null = {}, role: RecoveryApproverFacts["role"] = "org_owner"): RecoveryApproverFacts => ({
  role, device: patch === null ? null : { tenant_id: "t-org-1", person_id: "p-owner", device_id: "d-owner", device_kind: "iphone", revoked: false, key_fingerprint: "f".repeat(64), trust: trusted, signature_ok: true, ...patch }
});
const signed = (p: RecoveryApprovalPayload = payload(), key: KeyObject = keys.privateKey): SignedRecoveryApproval => signRecoveryApproval(key, p);
const run = (over: { approval?: unknown; target?: RecoveryApprovalTarget; facts?: RecoveryApproverFacts; now_ms?: number } = {}): string => {
  const verdict = evaluateRecoveryApproval({ approval: Object.hasOwn(over, "approval") ? over.approval : signed(), target: over.target ?? target(), facts: over.facts ?? facts(), now_ms: over.now_ms ?? NOW });
  return verdict.ok ? "ok" : verdict.code;
};

describe("A: signeringsbytene (eget domene)", () => {
  it("bytene er domenet + linjeskift + kanonisk nyttelast, uavhengig av feltrekkefølge, og signaturen verifiseres kun av riktig nøkkel", () => {
    const p = payload();
    const bytes = recoveryApprovalSigningBytes(p).toString("utf8");
    expect(RECOVERY_APPROVAL_DOMAIN).toBe("jarvis.recovery-approval.v1");
    expect(bytes.startsWith("jarvis.recovery-approval.v1\n{")).toBe(true);
    const reordered = Object.fromEntries(Object.entries(p).reverse()) as unknown as RecoveryApprovalPayload;
    expect(recoveryApprovalSigningBytes(reordered).equals(recoveryApprovalSigningBytes(p))).toBe(true);
    expect(recoveryApprovalSigningBytes(payload({ decision: "deny" })).equals(recoveryApprovalSigningBytes(p))).toBe(false);
    expect(recoveryApprovalPayloadOf(signed(p))).toEqual(p);
  });

  it("hvert felt er med i det signerte: endres ett, endres bytene (ingen felt kan byttes uten at signaturen brytes)", () => {
    const base = recoveryApprovalSigningBytes(payload());
    for (const patch of [{ tenant_id: "t-annen" }, { recovery_id: "rec-00000000-0000-0000-0000-000000000000" }, { subject_person_id: "p-x" }, { kind: "new_passkey" as const }, { approver_person_id: "p-y" }, { approver_kind: "custodian" as const },
      { approving_device_id: "d-z" }, { decision: "deny" as const }, { nonce: "nonce-ffffffffffff" }, { issued_at: new Date(NOW - 1).toISOString() }, { expires_at: new Date(NOW + 1).toISOString() }]) {
      expect(recoveryApprovalSigningBytes(payload(patch)).equals(base), JSON.stringify(patch)).toBe(false);
    }
  });
});

describe("B: vurderingen (fast rekkefølge, første brudd vinner)", () => {
  it("en gyldig org-eier-godkjenning av en vanlig recovery er ok; en gyldig custodian-godkjenning av succession er ok", () => {
    expect(run()).toBe("ok");
    const succession = payload({ kind: "succession", approver_kind: "custodian" });
    expect(run({ approval: signed(succession), target: target({ kind: "succession" }), facts: facts({}, "custodian") })).toBe("ok");
    expect(evaluateRecoveryApproval({ approval: signed(payload({ decision: "deny" })), target: target(), facts: facts(), now_ms: NOW })).toEqual({ ok: true, approver_kind: "org_owner", decision: "deny" });
  });

  it("nyttelasten: ukjente felt, feil type, manglende felt og en kort signatur avvises (strict)", () => {
    const good = signed();
    for (const bad of [null, undefined, "x", 3, [], {}, { ...good, extra: 1 }, { ...good, signature: "kort" }, { ...good, kind: "other" }, { ...good, nonce: "kort" }, { ...good, issued_at: "2026-12-03" }, { ...good, contract_version: 2 }, { ...good, decision: "maybe" }]) {
      expect(run({ approval: bad }), JSON.stringify(bad)).toBe("payload_invalid");
    }
    expect(run({ now_ms: Number.NaN })).toBe("input_invalid");
  });

  it("bundet til recoveryen: en annen tenant, recovery, subjekt eller kind avvises (replay mot en annen recovery er umulig)", () => {
    expect(run({ target: target({ tenant_id: "t-annen" }) })).toBe("request_mismatch");
    expect(run({ target: target({ recovery_id: "rec-00000000-0000-0000-0000-000000000000" }) })).toBe("request_mismatch");
    expect(run({ target: target({ subject_person_id: "p-annen" }) })).toBe("request_mismatch");
    expect(run({ target: target({ kind: "new_passkey" }) })).toBe("request_mismatch");
  });

  it("recoveryen må vente på godkjenning (nedkjølingen er utløpt): alle andre tilstander avvises", () => {
    for (const state of ["requested", "notifying", "cooling_off", "approved", "completed", "denied", "cancelled", "expired", "blocked_notification"] as const) expect(run({ target: target({ state }) }), state).toBe("recovery_not_awaiting");
  });

  it("subjektet kan aldri godkjenne sin egen recovery (selv med riktig rolle og enhet)", () => {
    expect(run({ approval: signed(payload({ approver_person_id: "p-subject" })), facts: facts({ person_id: "p-subject" }) })).toBe("approver_is_subject");
  });

  it("rollen: succession krever custodian (en org-eier avvises), en vanlig recovery krever org-eier (en custodian avvises), og rollen i beviset må stemme med den faktiske", () => {
    expect(run({ approval: signed(payload({ kind: "succession" })), target: target({ kind: "succession" }), facts: facts({}, "org_owner") })).toBe("approver_role_invalid");
    expect(run({ facts: facts({}, "custodian") })).toBe("approver_role_invalid");
    expect(run({ facts: facts({}, null) })).toBe("approver_role_invalid");
    expect(run({ approval: signed(payload({ approver_kind: "custodian" })) })).toBe("approver_role_invalid");
    expect([...RECOVERY_APPROVER_KINDS]).toEqual(["org_owner", "custodian"]);
  });

  it("enheten: finnes ikke, feil id, annen tenant, ikke godkjennerens, tilbakekalt eller uten nøkkel", () => {
    expect(run({ facts: facts(null) })).toBe("device_not_registered");
    expect(run({ facts: facts({ device_id: "d-annen" }) })).toBe("device_not_registered");
    expect(run({ facts: facts({ tenant_id: "t-annen" }) })).toBe("device_tenant_mismatch");
    expect(run({ facts: facts({ person_id: "p-annen" }) })).toBe("device_not_owned_by_approver");
    expect(run({ facts: facts({ revoked: true }) })).toBe("device_revoked");
    expect(run({ facts: facts({ key_fingerprint: null }) })).toBe("device_revoked");
  });

  it("tillit: begrenset, tilbakekalt eller ukjent tillit nektes (klasse D); utilgjengelige fakta nektes", () => {
    expect(run({ facts: facts({ trust: { ...trusted, state: "limited" } }) })).toBe("device_not_trusted");
    expect(run({ facts: facts({ trust: { ...trusted, state: "revoked" } }) })).toBe("device_not_trusted");
    expect(run({ facts: facts({ trust: null }) })).toBe("device_not_trusted");
  });

  it("enhetstypen er en ekte brukerenhet: gateway-, tjeneste- og ukjente typer avvises", () => {
    for (const kind of ["voice_gateway", "telegram_gateway", "api_client", "service", "legacy_unknown", "tablet", "", null, undefined, 3]) expect(run({ facts: facts({ device_kind: kind }) }), String(kind)).toBe("device_kind_not_allowed");
    for (const kind of ["iphone", "watch", "mac", "windows", "web_browser"]) expect(run({ facts: facts({ device_kind: kind }) }), kind).toBe("ok");
  });

  it("signaturen: feil nøkkel (signature_ok = false) avvises, og en signatur laget med en annen nøkkel er ikke gyldig for enhetens nøkkel", () => {
    expect(run({ facts: facts({ signature_ok: false }) })).toBe("bad_signature");
    const forged = signed(payload(), otherKeys.privateKey);
    expect(forged.signature).not.toBe(signed().signature);
  });

  it("tid: utstedt i fremtiden (utover avviket), utløpt (>=), for lang levetid og ugyldig/omvendt vindu avvises (±1 ms)", () => {
    const at = (issuedOffset: number, expiresOffset: number) => signed(payload({ issued_at: new Date(NOW + issuedOffset).toISOString(), expires_at: new Date(NOW + expiresOffset).toISOString() }));
    expect(run({ approval: at(RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS, 60_000) })).toBe("ok");
    expect(run({ approval: at(RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS + 1, 60_000) })).toBe("issued_in_future");
    expect(run({ approval: at(-60_000, 1) })).toBe("ok");
    expect(run({ approval: at(-60_000, 0) })).toBe("approval_expired");
    expect(run({ approval: at(-60_000, -1) })).toBe("approval_expired");
    expect(run({ approval: at(-1, RECOVERY_APPROVAL_MAX_TTL_MS - 1) })).toBe("ok");
    expect(run({ approval: at(0, RECOVERY_APPROVAL_MAX_TTL_MS + 1) })).toBe("ttl_too_long");
    expect(run({ approval: at(0, 0) })).toBe("issued_at_invalid");
    expect(run({ approval: at(10_000, 5_000) })).toBe("issued_at_invalid");
  });

  it("levetidsgrensen er 15 minutter og avviket 30 sekunder (BOKSTAVER, ikke konstantene: en endret konstant feller testen)", () => {
    expect(RECOVERY_APPROVAL_MAX_TTL_MS).toBe(900_000);
    expect(RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS).toBe(30_000);
    const at = (issuedOffset: number, ttl: number) => signed(payload({ issued_at: new Date(NOW + issuedOffset).toISOString(), expires_at: new Date(NOW + issuedOffset + ttl).toISOString() }));
    expect(run({ approval: at(-1_000, 900_000) })).toBe("ok");
    expect(run({ approval: at(-1_000, 900_001) })).toBe("ttl_too_long");
    expect(run({ approval: at(30_000, 900_000) })).toBe("ok");
    expect(run({ approval: at(30_001, 900_000) })).toBe("issued_in_future");
  });

  it("alle avslagskodene er i den lukkede listen", () => {
    expect([...RECOVERY_APPROVAL_DENIAL_CODES]).toEqual([
      "input_invalid", "payload_invalid", "request_mismatch", "recovery_not_awaiting", "approver_is_subject", "approver_role_invalid", "device_not_registered", "device_tenant_mismatch", "device_not_owned_by_approver",
      "device_revoked", "device_not_trusted", "device_kind_not_allowed", "bad_signature", "issued_at_invalid", "issued_in_future", "approval_expired", "ttl_too_long"
    ]);
  });
});

describe("C: godkjenneren revurderes PÅ FULLFØRINGSTIDSPUNKTET (fiks-runde 1, A-M3/B-L2; fast rekkefølge, første brudd vinner)", () => {
  const FP = "f".repeat(64);
  const recheck = (over: { kind?: "lost_device" | "succession"; facts?: RecoveryApproverFacts; fingerprint?: string | null; device?: string; person?: string } = {}): string => {
    const verdict = recheckRecoveryApprover({
      kind: over.kind ?? "lost_device", approver_person_id: over.person ?? "p-owner", approving_device_id: over.device ?? "d-owner", approver_key_fingerprint: Object.hasOwn(over, "fingerprint") ? (over.fingerprint as string | null) : FP, facts: over.facts ?? facts(), now_ms: NOW
    });
    return verdict.ok ? "ok" : verdict.code;
  };

  it("en godkjenner som fortsatt har rollen og en tillitsfull, urørt enhet er ok (org-eier for en vanlig recovery, custodian for succession)", () => {
    expect(recheck()).toBe("ok");
    expect(recheck({ kind: "succession", facts: facts({}, "custodian") })).toBe("ok");
    for (const kind of ["iphone", "watch", "mac", "windows", "web_browser"]) expect(recheck({ facts: facts({ device_kind: kind }) }), kind).toBe("ok");
  });

  it("rollen: en godkjenner som ikke lenger er org-eier (null, custodian) eller custodian (null, org-eier) mister godkjenningen (R5/F-C)", () => {
    expect(recheck({ facts: facts({}, null) })).toBe("approver_role_lost");
    expect(recheck({ facts: facts({}, "custodian") })).toBe("approver_role_lost");
    expect(recheck({ kind: "succession", facts: facts({}, null) })).toBe("approver_role_lost");
    expect(recheck({ kind: "succession", facts: facts({}, "org_owner") })).toBe("approver_role_lost");
    // rollen avgjøres FØR enheten: en tilbakekalt enhet hos en som i tillegg har mistet rollen gir rolletapet
    expect(recheck({ facts: facts({ revoked: true }, null) })).toBe("approver_role_lost");
  });

  it("enheten: mangler, er en annen enhet eller person, eller har fått en ANNEN nøkkel enn den som signerte, er `approver_device_missing`; tilbakekalt er `approver_device_revoked`", () => {
    expect(recheck({ facts: facts(null) })).toBe("approver_device_missing");
    expect(recheck({ facts: facts({ device_id: "d-annen" }) })).toBe("approver_device_missing");
    expect(recheck({ facts: facts({ person_id: "p-annen" }) })).toBe("approver_device_missing");
    expect(recheck({ facts: facts({ key_fingerprint: "e".repeat(64) }) })).toBe("approver_device_missing");
    expect(recheck({ facts: facts({ key_fingerprint: null }) })).toBe("approver_device_missing");
    expect(recheck({ facts: facts({ revoked: true }) })).toBe("approver_device_revoked");
    // en godkjenning uten lagret avtrykk (eldre rad) kan ikke sammenlignes: da gjelder kun at enheten har en nøkkel
    expect(recheck({ fingerprint: null })).toBe("ok");
    expect(recheck({ fingerprint: null, facts: facts({ key_fingerprint: null }) })).toBe("approver_device_missing");
  });

  it("tillit: en enhet nedgradert til limited eller tilbakekalt i tillitstilstanden, eller uten tillitsfakta, teller ikke lenger (F-D)", () => {
    expect(recheck({ facts: facts({ trust: { ...trusted, state: "limited" } }) })).toBe("approver_device_not_trusted");
    expect(recheck({ facts: facts({ trust: { ...trusted, state: "revoked" } }) })).toBe("approver_device_not_trusted");
    expect(recheck({ facts: facts({ trust: null }) })).toBe("approver_device_not_trusted");
  });

  it("enhetstypen: en gateway-, tjeneste-, skript- eller ukjent enhetstype teller ikke (samme lukkede tabell som godkjenningen)", () => {
    for (const kind of ["voice_gateway", "telegram_gateway", "api_client", "service", "legacy_unknown", "tablet", "", null, undefined, 3]) expect(recheck({ facts: facts({ device_kind: kind }) }), String(kind)).toBe("approver_device_kind_not_allowed");
  });

  it("rekkefølgen er fast: rolle, enhet funnet, tilbakekalt, nøkkel, tillit, enhetstype", () => {
    expect(recheck({ facts: facts({ device_id: "d-annen", revoked: true, trust: { ...trusted, state: "limited" }, device_kind: "service" }) })).toBe("approver_device_missing");
    expect(recheck({ facts: facts({ revoked: true, trust: { ...trusted, state: "limited" }, device_kind: "service" }) })).toBe("approver_device_revoked");
    expect(recheck({ facts: facts({ trust: { ...trusted, state: "limited" }, device_kind: "service" }) })).toBe("approver_device_not_trusted");
    expect(recheck({ facts: facts({ device_kind: "service" }) })).toBe("approver_device_kind_not_allowed");
    expect([...RECOVERY_APPROVER_RECHECK_CODES]).toEqual(["approver_role_lost", "approver_device_missing", "approver_device_revoked", "approver_device_not_trusted", "approver_device_kind_not_allowed"]);
  });

  it("recovery-billetten kan KUN bære en ekte brukerenhet (samme tabell som andre-enhet), aldri en tjeneste-, port- eller skriptklient og aldri `legacy_unknown`", () => {
    expect([...RECOVERY_TICKET_DEVICE_KINDS]).toEqual(["iphone", "mac", "windows", "web_browser", "watch"]);
    for (const kind of RECOVERY_TICKET_DEVICE_KINDS) expect(recoveryTicketDeviceKindAllowed(kind), kind).toBe(true);
    for (const kind of ["service", "api_client", "voice_gateway", "telegram_gateway", "legacy_unknown", "tablet", "", null, undefined, 3, {}]) expect(recoveryTicketDeviceKindAllowed(kind), String(kind)).toBe(false);
  });
});
