import { ObjectKeyError, ObjectKeyPolicy } from "./object-key-policy.ts";

/**
 * WP-MC8b (HF3 MC-8 del b, DA3): kontrakt for SCOPEDE, TIDSBEGRENSEDE lese-/skrivekrav mot et fremtidig objektlager. DORMANT/`BUILT_UNWIRED`: ingen produksjonskode utsteder eller
 * verifiserer krav ennå, og det finnes INGEN signeringsimplementasjon her (kun porten `ObjectClaimSigner`; testene bruker en fake). Å velge signeringsmekanisme/objektlager er en D-64-sak.
 *
 * Et krav er aldri en generell URL. Det binder: org, objekt-prefiks (kanonisk, i samme org), operasjon (`read` | `write`), utløp (maks `OBJECT_CLAIM_MAX_TTL_MS`) og
 * `task_id` + `session_id`. `verifyObjectClaim` krever at ALT stemmer med forespørselen (org, nøkkel under prefikset, operasjon, task, session, tid) og at signaturen er gyldig over en
 * kanonisk serialisering som verifisereren SELV bygger fra kravet (aldri en overført nyttelast: ellers kunne signert tekst og vist krav divergere). `delete` finnes bevisst ikke
 * (regel 8: destruktive handlinger krever eksplisitt bekreftelse og er `NOT_BUILT` her).
 */

export const OBJECT_CLAIM_VERSION = 1;
export const OBJECT_CLAIM_MAX_TTL_MS = 15 * 60_000;
/** Toleranse for klokkeavvik mellom utsteder og verifiserer ved `issued_at` i fremtiden. */
export const OBJECT_CLAIM_CLOCK_SKEW_MS = 5_000;
export const OBJECT_CLAIM_MAX_BYTES_CEILING = 5 * 1024 * 1024 * 1024;

export type ObjectOperation = "read" | "write";

export interface ObjectAccessClaim {
  version: typeof OBJECT_CLAIM_VERSION;
  org_id: string;
  data_class: string;
  /** Kanonisk prefiks (`org/<org_id>/<data_class>[/...]`) uten avsluttende `/`. */
  object_prefix: string;
  operation: ObjectOperation;
  issued_at_ms: number;
  expires_at_ms: number;
  task_id: string;
  session_id: string;
  /** Kun `write`: maks antall byte som kan skrives under dette kravet. */
  max_bytes?: number;
}

export interface SignedObjectClaim {
  claim: ObjectAccessClaim;
  signature: string;
}

/** Porten. Implementasjonen (HMAC, KMS, leverandør) er IKKE en del av denne pakken; testene bruker en fake bak samme grensesnitt. */
export interface ObjectClaimSigner {
  sign(payload: string): string | Promise<string>;
  verify(payload: string, signature: string): boolean | Promise<boolean>;
}

export interface ObjectClaimRequest {
  org_id: string;
  data_class: string;
  /** Delprefiks under `org/<org_id>/<data_class>/` (utelatt = hele dataklassen for orgen). */
  path?: string | readonly string[];
  operation: ObjectOperation;
  ttl_ms: number;
  task_id: string;
  session_id: string;
  max_bytes?: number;
}

export interface ObjectAccessCheck {
  org_id: string;
  key: string;
  operation: ObjectOperation;
  task_id: string;
  session_id: string;
  /** Kun `write`: størrelsen som skal skrives. */
  bytes?: number;
}

export type ObjectClaimErrorCode =
  | "claim_malformed"
  | "ttl_invalid"
  | "ttl_exceeds_maximum"
  | "binding_missing"
  | "operation_invalid"
  | "max_bytes_invalid"
  | "now_invalid"
  | "signature_invalid"
  | "claim_expired"
  | "claim_not_yet_valid"
  | "org_mismatch"
  | "operation_mismatch"
  | "key_outside_prefix"
  | "task_mismatch"
  | "session_mismatch"
  | "bytes_exceed_claim";

export class ObjectClaimError extends Error {
  readonly code: ObjectClaimErrorCode;
  constructor(code: ObjectClaimErrorCode) {
    super(`object_claim_denied:${code}`);
    this.name = "ObjectClaimError";
    this.code = code;
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Kanonisk serialisering: en ARRAY i fast rekkefølge (ingen nøkkelrekkefølge å diskutere), og kun kontrollerte felt. */
export function canonicalClaimPayload(claim: ObjectAccessClaim): string {
  return JSON.stringify([
    "jarvis-object-claim",
    claim.version,
    claim.org_id,
    claim.data_class,
    claim.object_prefix,
    claim.operation,
    claim.issued_at_ms,
    claim.expires_at_ms,
    claim.task_id,
    claim.session_id,
    claim.max_bytes ?? null
  ]);
}

function assertShape(claim: unknown, policy: ObjectKeyPolicy): asserts claim is ObjectAccessClaim {
  if (claim === null || typeof claim !== "object") throw new ObjectClaimError("claim_malformed");
  const c = claim as Record<string, unknown>;
  if (c["version"] !== OBJECT_CLAIM_VERSION) throw new ObjectClaimError("claim_malformed");
  if (typeof c["org_id"] !== "string" || typeof c["data_class"] !== "string" || typeof c["object_prefix"] !== "string") throw new ObjectClaimError("claim_malformed");
  if (c["operation"] !== "read" && c["operation"] !== "write") throw new ObjectClaimError("operation_invalid");
  if (!Number.isSafeInteger(c["issued_at_ms"]) || !Number.isSafeInteger(c["expires_at_ms"])) throw new ObjectClaimError("claim_malformed");
  if (typeof c["task_id"] !== "string" || !ID_PATTERN.test(c["task_id"]) || typeof c["session_id"] !== "string" || !ID_PATTERN.test(c["session_id"])) throw new ObjectClaimError("binding_missing");
  if (c["max_bytes"] !== undefined && (!Number.isSafeInteger(c["max_bytes"]) || (c["max_bytes"] as number) < 1 || (c["max_bytes"] as number) > OBJECT_CLAIM_MAX_BYTES_CEILING)) throw new ObjectClaimError("max_bytes_invalid");
  if (c["max_bytes"] !== undefined && c["operation"] !== "write") throw new ObjectClaimError("max_bytes_invalid");
  // Fiksrunde 1 (F7, reviewer B-M4): et SKRIVEkrav uten tak ville latt en skriving av hvilken som helst størrelse passere. `max_bytes` er påkrevd for `write`, positivt og under
  // `OBJECT_CLAIM_MAX_BYTES_CEILING` (sjekket over).
  if (c["operation"] === "write" && c["max_bytes"] === undefined) throw new ObjectClaimError("max_bytes_invalid");
  try {
    // Prefikset må være kanonisk og tilhøre AKKURAT orgen/dataklassen kravet sier: et krav kan ikke «låne» en annen orgs prefiks.
    const key = `${c["object_prefix"]}/_`;
    const parsed = policy.parse(key);
    if (parsed.org_id !== c["org_id"] || parsed.data_class !== c["data_class"]) throw new ObjectClaimError("org_mismatch");
  } catch (err) {
    if (err instanceof ObjectClaimError) throw err;
    if (err instanceof ObjectKeyError) throw new ObjectClaimError("claim_malformed");
    throw err;
  }
}

/** Utsteder et signert krav. Avviser TTL ≤ 0, TTL over taket, manglende task/session-binding og ugyldig org/prefiks FØR noe signeres. */
export async function issueObjectClaim(signer: ObjectClaimSigner, policy: ObjectKeyPolicy, request: ObjectClaimRequest, nowMs: number): Promise<SignedObjectClaim> {
  if (!Number.isSafeInteger(nowMs)) throw new ObjectClaimError("now_invalid");
  if (!Number.isSafeInteger(request.ttl_ms) || request.ttl_ms <= 0) throw new ObjectClaimError("ttl_invalid");
  if (request.ttl_ms > OBJECT_CLAIM_MAX_TTL_MS) throw new ObjectClaimError("ttl_exceeds_maximum");
  let prefix: string;
  try {
    prefix = policy.prefix(request.path === undefined ? { org_id: request.org_id, data_class: request.data_class } : { org_id: request.org_id, data_class: request.data_class, path: request.path });
  } catch (err) {
    if (err instanceof ObjectKeyError) throw new ObjectClaimError("claim_malformed");
    throw err;
  }
  const claim: ObjectAccessClaim = {
    version: OBJECT_CLAIM_VERSION,
    org_id: request.org_id,
    data_class: request.data_class,
    object_prefix: prefix,
    operation: request.operation,
    issued_at_ms: nowMs,
    expires_at_ms: nowMs + request.ttl_ms,
    task_id: request.task_id,
    session_id: request.session_id,
    ...(request.max_bytes === undefined ? {} : { max_bytes: request.max_bytes })
  };
  assertShape(claim, policy);
  const signature = await signer.sign(canonicalClaimPayload(claim));
  // En signer som svarer med noe annet enn en ikke-tom streng har IKKE signert: ingen utstedelse (ellers ville et krav uten signatur ligget ute som om det var gyldig).
  if (typeof signature !== "string" || signature.length === 0) throw new ObjectClaimError("signature_invalid");
  return { claim, signature };
}

/** Verifiserer et krav mot en konkret tilgang. Kaster `ObjectClaimError` med en kode; returnerer kravet når alt stemmer. Feiler lukket på alt uklart. */
export async function verifyObjectClaim(signer: ObjectClaimSigner, policy: ObjectKeyPolicy, signed: SignedObjectClaim, check: ObjectAccessCheck, nowMs: number): Promise<ObjectAccessClaim> {
  // Fiksrunde 1 (F7, B-M4): `nowMs` MÅ være et sikkert heltall. NaN/undefined gjorde begge tidssammenligningene usanne, så et krav utløp aldri (fail-open).
  if (!Number.isSafeInteger(nowMs)) throw new ObjectClaimError("now_invalid");
  if (signed === null || typeof signed !== "object" || typeof signed.signature !== "string" || signed.signature.length === 0) throw new ObjectClaimError("claim_malformed");
  const claim = signed.claim;
  assertShape(claim, policy);
  if (claim.expires_at_ms - claim.issued_at_ms > OBJECT_CLAIM_MAX_TTL_MS || claim.expires_at_ms <= claim.issued_at_ms) throw new ObjectClaimError("ttl_exceeds_maximum");
  // Signaturen sjekkes over en serialisering verifisereren selv bygger; først DERETTER stoles det på noe i kravet.
  let valid: boolean;
  try {
    valid = await signer.verify(canonicalClaimPayload(claim), signed.signature);
  } catch {
    valid = false;
  }
  if (valid !== true) throw new ObjectClaimError("signature_invalid");
  if (nowMs >= claim.expires_at_ms) throw new ObjectClaimError("claim_expired");
  if (nowMs + OBJECT_CLAIM_CLOCK_SKEW_MS < claim.issued_at_ms) throw new ObjectClaimError("claim_not_yet_valid");
  if (check.org_id !== claim.org_id) throw new ObjectClaimError("org_mismatch");
  if (check.operation !== claim.operation) throw new ObjectClaimError("operation_mismatch");
  if (check.task_id !== claim.task_id) throw new ObjectClaimError("task_mismatch");
  if (check.session_id !== claim.session_id) throw new ObjectClaimError("session_mismatch");
  try {
    const parsed = policy.assertUnderPrefix(check.key, claim.object_prefix);
    if (parsed.org_id !== check.org_id) throw new ObjectClaimError("org_mismatch");
  } catch (err) {
    if (err instanceof ObjectClaimError) throw err;
    if (err instanceof ObjectKeyError) throw new ObjectClaimError("key_outside_prefix");
    throw err;
  }
  if (claim.operation === "write" && claim.max_bytes !== undefined) {
    if (typeof check.bytes !== "number" || !Number.isSafeInteger(check.bytes) || check.bytes < 0 || check.bytes > claim.max_bytes) throw new ObjectClaimError("bytes_exceed_claim");
  }
  return claim;
}
