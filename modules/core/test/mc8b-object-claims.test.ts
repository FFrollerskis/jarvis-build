import { describe, expect, it } from "vitest";
import {
  OBJECT_CLAIM_CLOCK_SKEW_MS,
  OBJECT_CLAIM_MAX_TTL_MS,
  ObjectClaimError,
  ObjectKeyPolicy,
  canonicalClaimPayload,
  issueObjectClaim,
  verifyObjectClaim,
  type ObjectAccessCheck,
  type ObjectAccessClaim,
  type ObjectClaimErrorCode,
  type ObjectClaimRequest,
  type ObjectClaimSigner,
  type SignedObjectClaim
} from "@jarvis/core";
import { TestClaimSigner } from "./support/mc8b-claim-signer.ts";

/**
 * WP-MC8b DA3: scopede, tidsbegrensede lese-/skrivekrav. Signeringen er en PORT; her brukes en fake (HMAC med tilfeldig nøkkel). Hver avvisningsgrunn har en egen test,
 * og hver test er en mutantmåltavle (fjernet binding, snudd utløpssammenligning, hoppet over signatursjekk, prefiks uten segmentgrense).
 */
const policy = new ObjectKeyPolicy();
const NOW = 1_800_000_000_000;
const REQUEST: ObjectClaimRequest = { org_id: "org-a", data_class: "vision_snapshot", path: "snap/2026", operation: "read", ttl_ms: 60_000, task_id: "task-1", session_id: "sess-1" };
const CHECK: ObjectAccessCheck = { org_id: "org-a", key: "org/org-a/vision_snapshot/snap/2026/file-1.bin", operation: "read", task_id: "task-1", session_id: "sess-1" };

async function codeOf(fn: () => Promise<unknown>): Promise<ObjectClaimErrorCode | "no_error"> {
  try {
    await fn();
    return "no_error";
  } catch (err) {
    if (err instanceof ObjectClaimError) return err.code;
    throw err;
  }
}

const issue = (signer: ObjectClaimSigner, patch: Partial<ObjectClaimRequest> = {}): Promise<SignedObjectClaim> => issueObjectClaim(signer, policy, { ...REQUEST, ...patch }, NOW);
const verify = (signer: ObjectClaimSigner, signed: SignedObjectClaim, patch: Partial<ObjectAccessCheck> = {}, now = NOW + 1_000): Promise<ObjectAccessClaim> => verifyObjectClaim(signer, policy, signed, { ...CHECK, ...patch }, now);
const tamper = (signed: SignedObjectClaim, patch: Partial<ObjectAccessClaim>): SignedObjectClaim => ({ ...signed, claim: { ...signed.claim, ...patch } });

describe("utstedelse", () => {
  it("lager et krav bundet til org, prefiks, operasjon, utløp, task og session (og signerer en kanonisk array, ikke et objekt med nøkkelrekkefølge)", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    expect(signed.claim).toEqual({
      version: 1, org_id: "org-a", data_class: "vision_snapshot", object_prefix: "org/org-a/vision_snapshot/snap/2026", operation: "read",
      issued_at_ms: NOW, expires_at_ms: NOW + 60_000, task_id: "task-1", session_id: "sess-1"
    });
    expect(signer.signed).toEqual([canonicalClaimPayload(signed.claim)]);
    expect(canonicalClaimPayload(signed.claim)).toBe(`["jarvis-object-claim",1,"org-a","vision_snapshot","org/org-a/vision_snapshot/snap/2026","read",${NOW},${NOW + 60_000},"task-1","sess-1",null]`);
  });

  it("TTL: ≤ 0, ikke-heltall, NaN og alt over taket avvises FØR noe signeres; nøyaktig taket er OK", async () => {
    const signer = new TestClaimSigner();
    for (const ttl of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(await codeOf(() => issue(signer, { ttl_ms: ttl })), String(ttl)).toBe("ttl_invalid");
    expect(await codeOf(() => issue(signer, { ttl_ms: OBJECT_CLAIM_MAX_TTL_MS + 1 }))).toBe("ttl_exceeds_maximum");
    expect(await codeOf(() => issue(signer, { ttl_ms: OBJECT_CLAIM_MAX_TTL_MS }))).toBe("no_error");
    expect(signer.signed).toHaveLength(1);
  });

  it("task_id og session_id er OBLIGATORISKE og må ha ID-form (tom, manglende, mellomrom, skråstrek avvises)", async () => {
    const signer = new TestClaimSigner();
    for (const bad of ["", " ", "a b", "a/b", undefined as unknown as string, "x".repeat(129)]) {
      expect(await codeOf(() => issue(signer, { task_id: bad })), `task ${String(bad)}`).toBe("binding_missing");
      expect(await codeOf(() => issue(signer, { session_id: bad })), `session ${String(bad)}`).toBe("binding_missing");
    }
    expect(signer.signed).toHaveLength(0);
  });

  it("ugyldig org, dataklasse eller delsti (traversering) og ugyldig operasjon avvises (aldri et krav for `delete`)", async () => {
    const signer = new TestClaimSigner();
    expect(await codeOf(() => issue(signer, { org_id: "" }))).toBe("claim_malformed");
    expect(await codeOf(() => issue(signer, { org_id: "Org-A" }))).toBe("claim_malformed");
    expect(await codeOf(() => issue(signer, { data_class: "../x" }))).toBe("claim_malformed");
    expect(await codeOf(() => issue(signer, { path: "a/../b" }))).toBe("claim_malformed");
    expect(await codeOf(() => issue(signer, { operation: "delete" as unknown as "read" }))).toBe("operation_invalid");
    expect(signer.signed).toHaveLength(0);
  });

  it("max_bytes kun for write, positivt heltall under taket", async () => {
    const signer = new TestClaimSigner();
    expect(await codeOf(() => issue(signer, { operation: "write", max_bytes: 1024 }))).toBe("no_error");
    expect(await codeOf(() => issue(signer, { operation: "read", max_bytes: 1024 }))).toBe("max_bytes_invalid");
    for (const bad of [0, -5, 1.5, Number.NaN, 6 * 1024 * 1024 * 1024]) expect(await codeOf(() => issue(signer, { operation: "write", max_bytes: bad })), String(bad)).toBe("max_bytes_invalid");
  });
});

describe("verifisering: godkjenner kun akkurat det kravet sier", () => {
  it("godkjenner en nøkkel under prefikset med riktig org, operasjon, task og session innenfor tiden (og nøkkel = prefiks)", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    expect((await verify(signer, signed)).org_id).toBe("org-a");
    expect(await codeOf(() => verify(signer, signed, { key: "org/org-a/vision_snapshot/snap/2026" }))).toBe("no_error");
  });

  it("org A-kravet gjelder aldri org B: annen org i forespørselen, eller B sin nøkkel med samme relative sti", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    expect(await codeOf(() => verify(signer, signed, { org_id: "org-b" }))).toBe("org_mismatch");
    expect(await codeOf(() => verify(signer, signed, { key: "org/org-b/vision_snapshot/snap/2026/file-1.bin" }))).toBe("key_outside_prefix");
    expect(await codeOf(() => verify(signer, signed, { org_id: "org-b", key: "org/org-b/vision_snapshot/snap/2026/file-1.bin" }))).toBe("org_mismatch");
  });

  it("nøkkelen må ligge UNDER prefikset segment for segment: søsken-prefiks, annen dataklasse, overliggende katalog og traversering avvises", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    for (const key of [
      "org/org-a/vision_snapshot/snap/2026x/file.bin", "org/org-a/vision_snapshot/snap/file.bin", "org/org-a/vision_snapshot/snap", "org/org-a/export_bundle/snap/2026/file.bin",
      "org/org-a/vision_snapshot/snap/2026/../2027/file.bin", "org/org-a/vision_snapshot/snap/2026//file.bin", "snap/2026/file.bin", "org/org-ab/vision_snapshot/snap/2026/file.bin", ""
    ]) {
      expect(await codeOf(() => verify(signer, signed, { key })), JSON.stringify(key)).toBe("key_outside_prefix");
    }
  });

  it("operasjon, task og session må stemme (read-kravet gir ikke write; ett krav gjelder ikke en annen jobb eller sesjon)", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    expect(await codeOf(() => verify(signer, signed, { operation: "write" }))).toBe("operation_mismatch");
    expect(await codeOf(() => verify(signer, signed, { task_id: "task-2" }))).toBe("task_mismatch");
    expect(await codeOf(() => verify(signer, signed, { session_id: "sess-2" }))).toBe("session_mismatch");
    expect(await codeOf(() => verify(signer, signed, { task_id: "" }))).toBe("task_mismatch");
  });

  it("utløp: eksklusiv grense (nøyaktig expires_at er utløpt), og et krav fra fremtiden utover klokkeavviket avvises", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    expect(await codeOf(() => verify(signer, signed, {}, NOW + 59_999))).toBe("no_error");
    expect(await codeOf(() => verify(signer, signed, {}, NOW + 60_000))).toBe("claim_expired");
    expect(await codeOf(() => verify(signer, signed, {}, NOW + 10 * 60_000))).toBe("claim_expired");
    expect(await codeOf(() => verify(signer, signed, {}, NOW - OBJECT_CLAIM_CLOCK_SKEW_MS))).toBe("no_error");
    expect(await codeOf(() => verify(signer, signed, {}, NOW - OBJECT_CLAIM_CLOCK_SKEW_MS - 1))).toBe("claim_not_yet_valid");
  });

  it("write med max_bytes: for stor, manglende eller ugyldig størrelse avvises; nøyaktig grensen er OK", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer, { operation: "write", max_bytes: 100 });
    const check = { operation: "write" as const };
    expect(await codeOf(() => verify(signer, signed, { ...check, bytes: 100 }))).toBe("no_error");
    expect(await codeOf(() => verify(signer, signed, { ...check, bytes: 0 }))).toBe("no_error");
    expect(await codeOf(() => verify(signer, signed, { ...check, bytes: 101 }))).toBe("bytes_exceed_claim");
    expect(await codeOf(() => verify(signer, signed, { ...check }))).toBe("bytes_exceed_claim");
    expect(await codeOf(() => verify(signer, signed, { ...check, bytes: -1 }))).toBe("bytes_exceed_claim");
    expect(await codeOf(() => verify(signer, signed, { ...check, bytes: Number.NaN }))).toBe("bytes_exceed_claim");
  });
});

describe("verifisering: forfalskning og feil signatur feiler lukket", () => {
  it("hver endring av et signert felt (utløp forlenget, operasjon byttet, prefiks/org byttet, binding byttet) gir signature_invalid", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    const forged: Array<[string, SignedObjectClaim, Partial<ObjectAccessCheck>]> = [
      ["utløp forlenget", tamper(signed, { expires_at_ms: signed.claim.expires_at_ms + 5 * 60_000 }), {}],
      ["issued_at flyttet", tamper(signed, { issued_at_ms: signed.claim.issued_at_ms + 1 }), {}],
      ["operasjon read->write", tamper(signed, { operation: "write" }), { operation: "write" }],
      ["task byttet", tamper(signed, { task_id: "task-2" }), { task_id: "task-2" }],
      ["session byttet", tamper(signed, { session_id: "sess-2" }), { session_id: "sess-2" }],
      ["prefiks utvidet til hele klassen", tamper(signed, { object_prefix: "org/org-a/vision_snapshot" }), {}],
      ["org+prefiks byttet til B (internt konsistent)", tamper(signed, { org_id: "org-b", object_prefix: "org/org-b/vision_snapshot/snap/2026" }), { org_id: "org-b", key: "org/org-b/vision_snapshot/snap/2026/file-1.bin" }],
      ["max_bytes lagt til", tamper(signed, { max_bytes: 10 }), {}]
    ];
    for (const [name, claim, patch] of forged) {
      const operationFix = claim.claim.operation === "write" && claim.claim.max_bytes === undefined ? { bytes: 1 } : {};
      expect(await codeOf(() => verify(signer, claim, { ...patch, ...operationFix })), name).toMatch(/^(signature_invalid|max_bytes_invalid)$/);
    }
  });

  it("signatur fra en ANNEN signer, tom signatur, ikke-hex og en signatur gjenbrukt fra et annet krav avvises", async () => {
    const signer = new TestClaimSigner();
    const other = new TestClaimSigner();
    const signed = await issue(signer);
    const otherClaim = await issue(signer, { path: "snap/2027" });
    const foreignSignature = (await issue(other)).signature;
    expect(await codeOf(() => verify(signer, { ...signed, signature: foreignSignature }))).toBe("signature_invalid");
    expect(await codeOf(() => verify(signer, { ...signed, signature: "" }))).toBe("claim_malformed");
    expect(await codeOf(() => verify(signer, { ...signed, signature: "zz-not-hex" }))).toBe("signature_invalid");
    expect(await codeOf(() => verify(signer, { ...signed, signature: otherClaim.signature }))).toBe("signature_invalid");
  });

  it("en signer som kaster eller returnerer noe annet enn true gir signature_invalid (aldri et unntak som slipper gjennom)", async () => {
    const signed = await issue(new TestClaimSigner());
    const throwing: ObjectClaimSigner = { sign: () => "x", verify: () => { throw new Error("kms-down"); } };
    const truthy: ObjectClaimSigner = { sign: () => "x", verify: () => "yes" as unknown as boolean };
    const undef: ObjectClaimSigner = { sign: () => "x", verify: () => undefined as unknown as boolean };
    for (const signer of [throwing, truthy, undef]) expect(await codeOf(() => verify(signer, signed))).toBe("signature_invalid");
  });

  it("verifisereren bygger payload selv: en overført `payload`-streng påvirker ingenting", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    const withPayload = { ...signed, payload: "["+"\"ignored\"]" } as unknown as SignedObjectClaim;
    expect(await codeOf(() => verify(signer, withPayload))).toBe("no_error");
  });

  it("malformede krav (null, manglende claim, feil versjon, org i prefikset ≠ org_id, ikke-heltalls tid, for lang levetid) avvises", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    expect(await codeOf(() => verify(signer, null as unknown as SignedObjectClaim))).toBe("claim_malformed");
    expect(await codeOf(() => verify(signer, { signature: "ab" } as unknown as SignedObjectClaim))).toBe("claim_malformed");
    expect(await codeOf(() => verify(signer, tamper(signed, { version: 2 as unknown as 1 })))).toBe("claim_malformed");
    expect(await codeOf(() => verify(signer, tamper(signed, { org_id: "org-b" })))).toBe("org_mismatch");
    expect(await codeOf(() => verify(signer, tamper(signed, { expires_at_ms: 1.5 })))).toBe("claim_malformed");
    expect(await codeOf(() => verify(signer, tamper(signed, { expires_at_ms: signed.claim.issued_at_ms + OBJECT_CLAIM_MAX_TTL_MS + 1 })))).toBe("ttl_exceeds_maximum");
    expect(await codeOf(() => verify(signer, tamper(signed, { expires_at_ms: signed.claim.issued_at_ms })))).toBe("ttl_exceeds_maximum");
    expect(await codeOf(() => verify(signer, tamper(signed, { operation: "delete" as unknown as "read" })))).toBe("operation_invalid");
    expect(await codeOf(() => verify(signer, tamper(signed, { object_prefix: "org/org-a/vision_snapshot/snap/2026/" })))).toBe("claim_malformed");
    expect(await codeOf(() => verify(signer, tamper(signed, { data_class: "export_bundle" })))).toBe("org_mismatch"); // dataklassen i kravet er ikke den prefikset tilhører: formsjekken feller FØR signaturen
  });

  it("et krav hvis data_class ikke er prefiksets dataklasse avvises som org_mismatch selv med en GYLDIG signatur (formsjekken stoler ikke på signaturen)", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    const forged: ObjectAccessClaim = { ...signed.claim, data_class: "export_bundle" }; // prefikset er fortsatt org/org-a/vision_snapshot/...
    const resigned: SignedObjectClaim = { claim: forged, signature: signer.sign(canonicalClaimPayload(forged)) };
    expect(await codeOf(() => verify(signer, resigned))).toBe("org_mismatch");
    expect(await codeOf(() => verify(signer, signed))).toBe("no_error"); // kontroll: det uforfalskede kravet godtas
  });
});

describe("fiksrunde 1 (F7, reviewer B-M4/L3/L4/I2): fail-closed på tid, skrivetak og tom signatur", () => {
  it("P1: nowMs som ikke er et sikkert heltall (NaN, undefined, Infinity, streng) avvises i verifisering OG utstedelse - et krav utløper aldri av at klokken er ugyldig", async () => {
    const signer = new TestClaimSigner();
    const signed = await issue(signer);
    for (const bad of [Number.NaN, undefined as unknown as number, Number.POSITIVE_INFINITY, "1800000000000" as unknown as number, 1.5]) {
      expect(await codeOf(() => verifyObjectClaim(signer, policy, signed, CHECK, bad)), String(bad)).toBe("now_invalid");
      expect(await codeOf(() => issueObjectClaim(signer, policy, REQUEST, bad)), String(bad)).toBe("now_invalid");
    }
    expect(await codeOf(() => verifyObjectClaim(signer, policy, signed, CHECK, NOW + 1_000))).toBe("no_error"); // kontroll
    expect(await codeOf(() => verifyObjectClaim(signer, policy, signed, CHECK, NOW + 365 * 86_400_000))).toBe("claim_expired"); // utløp virker fortsatt
  });

  it("P2: et skrivekrav UTEN max_bytes utstedes ikke og godtas ikke ved verifisering (ingen ubegrenset skriving)", async () => {
    const signer = new TestClaimSigner();
    expect(await codeOf(() => issue(signer, { operation: "write" }))).toBe("max_bytes_invalid");
    // et krav som likevel er signert uten tak (utstedt av en annen/eldre utsteder) avvises av verifisereren
    const bare: ObjectAccessClaim = { version: 1, org_id: "org-a", data_class: "vision_snapshot", object_prefix: "org/org-a/vision_snapshot/snap/2026", operation: "write", issued_at_ms: NOW, expires_at_ms: NOW + 60_000, task_id: "task-1", session_id: "sess-1" };
    const signed: SignedObjectClaim = { claim: bare, signature: signer.sign(canonicalClaimPayload(bare)) };
    expect(await codeOf(() => verify(signer, signed, { operation: "write", bytes: 4_000_000_000_000 }))).toBe("max_bytes_invalid");
    const capped = await issue(signer, { operation: "write", max_bytes: 10 });
    expect(await codeOf(() => verify(signer, capped, { operation: "write", bytes: 10 }))).toBe("no_error");
    expect(await codeOf(() => verify(signer, capped, { operation: "write", bytes: 11 }))).toBe("bytes_exceed_claim");
  });

  it("P3: en signer som svarer med tom streng (eller noe som ikke er en streng) har ikke signert: ingen utstedelse", async () => {
    for (const sign of [() => "", () => undefined as unknown as string, () => Promise.resolve("")]) {
      const signer: ObjectClaimSigner = { sign, verify: () => true };
      expect(await codeOf(() => issueObjectClaim(signer, policy, REQUEST, NOW))).toBe("signature_invalid");
    }
  });
});
