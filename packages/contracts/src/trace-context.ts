import { createHash, randomBytes } from "node:crypto";
import type { RunCorrelation } from "./run-correlation.ts";

/**
 * WP-DX1a (HF6 §25.2, H6-DX02): SPORINGS-ID I W3C TRACE CONTEXT-FORMAT, UTEN SDK. Kun format og små, rene hjelpere fra `node:crypto`: ingen OpenTelemetry-/leverandørpakke, ingen nettverk, ingen lagring
 * (HF6 E2 #5, `CORE_DEPENDENCY_DECISION_REQUIRED=false`: formatet er en åpen standard, ikke en avhengighet). ATFERDSENDRING: INGEN. Ingenting i `apps/*` eller andre moduler importerer dette ennå (DORMANT;
 * stempling i kallstedene er DX1b).
 *
 *  - `trace_id` = 32 små heksadesimale tegn, `span_id` = 16, aldri alle-null (W3C-regelen).
 *  - `traceparent` = `00-<trace_id>-<span_id>-<flagg>` (nøyaktig 55 tegn). Kun versjon `00` godtas; `ff`, store bokstaver, feil lengde og alle-null avvises; flaggene bevares uendret.
 *  - `childSpan` gir samme trace, nytt span og lenke til forelderen (årsakskjeden).
 *  - `legacyTraceToW3c` kobler dagens `trace-<uuid>`/`sched-...`-ID-er til en W3C-ID DETERMINISTISK (sha256) uten å endre de gamle: en gammel rad kan slås opp ved å regne den samme funksjonen over dens trace_id.
 *
 * Tilfeldighet er injiserbar (`RandomSource`) så egenskapstestene kan kjøres med fast seed uten ny avhengighet. Feil kaster `TraceContextError` med en stabil `reason` (aldri verdien som ble avvist).
 */

/** 32 små heksadesimale tegn. (Alle-null avvises separat: formatet alene sier ikke at ID-en er gyldig.) */
export const TRACE_ID_FORMAT = /^[0-9a-f]{32}$/;
/** 16 små heksadesimale tegn. */
export const SPAN_ID_FORMAT = /^[0-9a-f]{16}$/;
/** To små heksadesimale tegn (W3C trace-flags; kun bit 0 «sampled» er definert, men alle åtte bit bevares). */
export const TRACE_FLAGS_FORMAT = /^[0-9a-f]{2}$/;
/**
 * ID-alfabetet for alle korrelasjons-ID-er (task/job/session/run, scope, referanser): bokstaver, tall og `. _ : -`, 1-128 tegn. Bevisst smalt: ingen mellomrom, ingen skråstrek, ingen anførselstegn, ingen
 * e-post-/URL-form. En ID er en peker, aldri innhold og aldri en hemmelighet.
 */
export const CORRELATION_ID_FORMAT = /^[A-Za-z0-9._:-]{1,128}$/;
export const TRACEPARENT_VERSION = "00" as const;
/** Standard flagg når kalleren ikke oppgir noe (`01` = sampled: feil og usikre utfall skal alltid beholdes, §25.7). */
export const DEFAULT_TRACE_FLAGS = "01";

const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);
/** Tegnene i en `traceparent` av versjon 00: `00-` + 32 + `-` + 16 + `-` + 2. */
const TRACEPARENT_LENGTH = 55;
const TRACEPARENT_SHAPE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
/** Øvre grense for en gammel ID som hashes (de lengste dagens ID-er er under 100 tegn); en grense hindrer at vilkårlig lange strenger hashes. */
const LEGACY_ID_MAX = 512;
const MAX_DRAWS = 8;

export type TraceContextReason =
  | "random_source_invalid"
  | "random_source_all_zero"
  | "trace_id_invalid"
  | "span_id_invalid"
  | "parent_span_id_invalid"
  | "trace_flags_invalid"
  | "legacy_trace_id_invalid"
  | "task_id_invalid"
  | "digest_invalid";

export class TraceContextError extends Error {
  constructor(readonly reason: TraceContextReason) {
    super(`trace_context_${reason}`);
    this.name = "TraceContextError";
  }
}

/** Kilde til tilfeldige bytes (standard: `node:crypto`). Injiseres av egenskapstester med fast seed. */
export type RandomSource = (size: number) => Uint8Array;
const cryptoRandom: RandomSource = (size) => randomBytes(size);

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

/** Trekker `byteLength` bytes og gjentar (høyst `MAX_DRAWS` ganger) til resultatet ikke er alle-null. En kilde som bare gir null eller feil lengde er en feil, aldri en gyldig ID. */
function drawNonZeroHex(byteLength: number, zero: string, random: RandomSource): string {
  for (let attempt = 0; attempt < MAX_DRAWS; attempt += 1) {
    const bytes = random(byteLength);
    if (!(bytes instanceof Uint8Array) || bytes.length !== byteLength) throw new TraceContextError("random_source_invalid");
    const id = toHex(bytes);
    if (id !== zero) return id;
  }
  throw new TraceContextError("random_source_all_zero");
}

/** Ny trace_id: 32 små heksadesimale tegn fra `node:crypto`, aldri alle-null. */
export function newTraceId(random: RandomSource = cryptoRandom): string {
  return drawNonZeroHex(16, ZERO_TRACE_ID, random);
}

/** Ny span_id: 16 små heksadesimale tegn fra `node:crypto`, aldri alle-null. */
export function newSpanId(random: RandomSource = cryptoRandom): string {
  return drawNonZeroHex(8, ZERO_SPAN_ID, random);
}

export const isTraceId = (value: unknown): value is string => typeof value === "string" && TRACE_ID_FORMAT.test(value) && value !== ZERO_TRACE_ID;
export const isSpanId = (value: unknown): value is string => typeof value === "string" && SPAN_ID_FORMAT.test(value) && value !== ZERO_SPAN_ID;
export const isTraceFlags = (value: unknown): value is string => typeof value === "string" && TRACE_FLAGS_FORMAT.test(value);

export interface TraceparentFields {
  trace_id: string;
  span_id: string;
  /** To heksadesimale tegn; utelatt gir `DEFAULT_TRACE_FLAGS`. */
  flags?: string | undefined;
}

/** Setter sammen en `traceparent` (versjon 00). Kaster `TraceContextError` for en ugyldig ID eller et ugyldig flagg: en feil header skal aldri sendes videre. */
export function formatTraceparent(fields: TraceparentFields): string {
  const flags = fields.flags ?? DEFAULT_TRACE_FLAGS;
  if (!isTraceId(fields.trace_id)) throw new TraceContextError("trace_id_invalid");
  if (!isSpanId(fields.span_id)) throw new TraceContextError("span_id_invalid");
  if (!isTraceFlags(flags)) throw new TraceContextError("trace_flags_invalid");
  return `${TRACEPARENT_VERSION}-${fields.trace_id}-${fields.span_id}-${flags}`;
}

export type TraceparentRejection = "not_a_string" | "length" | "format" | "version_forbidden" | "version_unsupported" | "trace_id_zero" | "span_id_zero";

export interface ParsedTraceparent {
  version: typeof TRACEPARENT_VERSION;
  trace_id: string;
  span_id: string;
  /** Flaggene slik de sto (to små heksadesimale tegn): bevares uendret gjennom parse og format. */
  flags: string;
}

export type ParseTraceparentResult = { ok: true; value: ParsedTraceparent } | { ok: false; reason: TraceparentRejection };

/**
 * Leser en `traceparent`-header. Kun versjon `00`: `ff` er forbudt av standarden og alt annet er ukjent (vi gjetter ikke formen på en høyere versjon). Nøyaktig 55 tegn, kun små heksadesimale tegn,
 * alle-null trace_id/span_id avvises. Kaster aldri: ubetrodd input gir `{ ok: false, reason }`.
 */
export function parseTraceparent(header: unknown): ParseTraceparentResult {
  if (typeof header !== "string") return { ok: false, reason: "not_a_string" };
  if (header.length !== TRACEPARENT_LENGTH) return { ok: false, reason: "length" };
  const m = TRACEPARENT_SHAPE.exec(header);
  if (m === null) return { ok: false, reason: "format" };
  const [, version, traceId, spanId, flags] = m as unknown as [string, string, string, string, string];
  if (version === "ff") return { ok: false, reason: "version_forbidden" };
  if (version !== TRACEPARENT_VERSION) return { ok: false, reason: "version_unsupported" };
  if (traceId === ZERO_TRACE_ID) return { ok: false, reason: "trace_id_zero" };
  if (spanId === ZERO_SPAN_ID) return { ok: false, reason: "span_id_zero" };
  return { ok: true, value: { version: TRACEPARENT_VERSION, trace_id: traceId, span_id: spanId, flags } };
}

export interface SpanFields {
  trace_id: string;
  span_id: string;
  parent_span_id?: string | undefined;
  trace_flags?: string | undefined;
}

/**
 * Barnespenn: SAMME trace, NYTT span (aldri lik forelderens), `parent_span_id` = forelderens span, flaggene arves. Øvrige felt i konteksten beholdes. Gir en årsakskjede uten at noe kopieres
 * (HF6 §25.2: `causal_parent_event_id`/`retry_of` er knyttet til hendelser; spennet er den fine grensen innen én trace).
 */
export function childSpan<T extends SpanFields>(ctx: T, random: RandomSource = cryptoRandom): Omit<T, "span_id" | "parent_span_id"> & { span_id: string; parent_span_id: string } {
  if (!isTraceId(ctx.trace_id)) throw new TraceContextError("trace_id_invalid");
  if (!isSpanId(ctx.span_id)) throw new TraceContextError("span_id_invalid");
  if (ctx.parent_span_id !== undefined && !isSpanId(ctx.parent_span_id)) throw new TraceContextError("parent_span_id_invalid");
  if (ctx.trace_flags !== undefined && !isTraceFlags(ctx.trace_flags)) throw new TraceContextError("trace_flags_invalid");
  let span = newSpanId(random);
  for (let attempt = 0; span === ctx.span_id && attempt < MAX_DRAWS; attempt += 1) span = newSpanId(random);
  if (span === ctx.span_id) throw new TraceContextError("random_source_invalid");
  return { ...ctx, span_id: span, parent_span_id: ctx.span_id };
}

/** sha256 (heksadesimal) av en UTF-8-streng. Injiserbar i `legacyTraceToW3c` så grenen for et alle-null-resultat kan testes (den kan ikke fremkalles med en ekte hash). */
export type Sha256Hex = (input: string) => string;
const sha256Hex: Sha256Hex = (input) => createHash("sha256").update(input, "utf8").digest("hex");

function checkedDigest(digest: string): string {
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) throw new TraceContextError("digest_invalid");
  return digest;
}

function assertLegacyId(legacyId: unknown): asserts legacyId is string {
  if (typeof legacyId !== "string" || legacyId.length === 0 || legacyId.length > LEGACY_ID_MAX) throw new TraceContextError("legacy_trace_id_invalid");
}

/**
 * Kobler en gammel trace-ID (`trace-<uuid>`, `sched-<jobb>-<dato>-a<n>`, hva som helst) til en W3C trace_id: de 32 første heksadesimale tegnene av sha256 over ID-ens UTF-8-bytes. DETERMINISTISK (samme inn gir
 * alltid samme ut, også mellom prosesser) og aldri alle-null (et alle-null-resultat, som ikke finnes i praksis, erstattes av de neste 32 tegnene og til sist av en fast ikke-null verdi). En ID som allerede er en gyldig
 * W3C trace_id returneres uendret (idempotent: en allerede konvertert ID kan konverteres igjen uten å splittes i to spor). Den gamle ID-en endres aldri; raden som bærer den slås opp ved å regne denne funksjonen over den.
 */
export function legacyTraceToW3c(legacyId: string, digest: Sha256Hex = sha256Hex): string {
  assertLegacyId(legacyId);
  if (isTraceId(legacyId)) return legacyId;
  const hex = checkedDigest(digest(legacyId));
  const first = hex.slice(0, 32);
  if (first !== ZERO_TRACE_ID) return first;
  const second = hex.slice(32, 64);
  return second !== ZERO_TRACE_ID ? second : `${"0".repeat(31)}1`;
}

/** Rotspennet for en gammel ID: de 16 første heksadesimale tegnene av sha256 over `span:<ID>`, aldri alle-null. Deterministisk, så to kallsteder som konverterer samme gamle korrelasjon deler rotspenn. */
export function legacySpanToW3c(legacyId: string, digest: Sha256Hex = sha256Hex): string {
  assertLegacyId(legacyId);
  const hex = checkedDigest(digest(`span:${legacyId}`));
  const first = hex.slice(0, 16);
  if (first !== ZERO_SPAN_ID) return first;
  const second = hex.slice(16, 32);
  return second !== ZERO_SPAN_ID ? second : `${"0".repeat(15)}1`;
}

export interface RunTraceContext {
  trace_id: string;
  span_id: string;
  /** Uendret fra `RunCorrelation.task_id` (`sched:<jobb>:<dato>` står som den er). */
  task_id: string;
}

/**
 * Dagens `RunCorrelation` (`scheduledRunCorrelation`: `task_id` stabil per jobb og dag, `trace_id` unik per forsøk) som sporingsfelt i W3C-format UTEN å endre de gamle ID-ene: `trace_id` og rotspenn
 * utledes deterministisk (`legacyTraceToW3c`/`legacySpanToW3c`), `task_id` beholdes ordrett. En `task_id` som ikke er en gyldig korrelasjons-ID avvises (kaster `TraceContextError`).
 */
export function runCorrelationToContext(run: RunCorrelation, digest: Sha256Hex = sha256Hex): RunTraceContext {
  if (typeof run !== "object" || run === null) throw new TraceContextError("legacy_trace_id_invalid");
  if (typeof run.task_id !== "string" || !CORRELATION_ID_FORMAT.test(run.task_id)) throw new TraceContextError("task_id_invalid");
  return { trace_id: legacyTraceToW3c(run.trace_id, digest), span_id: legacySpanToW3c(run.trace_id, digest), task_id: run.task_id };
}
