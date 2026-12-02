import { createHash } from "node:crypto";
import { z } from "zod";
import { CORRELATION_COMPONENT_ID_FORMAT } from "./correlation.ts";
import { EventEnvelopeSchema, type EventEnvelope } from "./event.ts";
import { MemorySpaceSchema } from "./identity.ts";
import { TrustLevelSchema } from "./job.ts";
import { BoundedJsonObjectSchema, EVENT_PAYLOAD_SEMVER_FORMAT, EVENT_TYPE_FORMAT, EVENT_TYPE_REGISTRY, EventPayloadRefSchema, isBoundedJsonObject, type EventTypeRegistry } from "./event-types.ts";
import { CORRELATION_ID_FORMAT, isSpanId, isTraceId, legacySpanToW3c, legacyTraceToW3c } from "./trace-context.ts";

/**
 * WP-DX1a (HF6 §15, D-CI-02, H6-CI27): EVENTENVELOPE V2, den felles hendelseskonvolutten. Additiv utvidelse av `EventEnvelope` (v1): `event.ts` er BYTE-IDENTISK og `EventWriter.append` skriver fortsatt nøyaktig samme rad; v2 er en ny kontrakt som
 * lagres i den SAMME `events`-tabellen (CANONICAL §1.2: ingen kopi, ingen ny meldingsmotor). DORMANT: ingen produsent bruker den ennå (stempling i kallstedene er DX1b).
 *
 * KONVOLUTTEN har INGEN felt for rå innhold. Nyttelasten er enten (a) en TYPET nyttelast for en REGISTRERT hendelsestype (`event-types.ts`; maks 8 KB ved skriving) eller (b) en scoped ref `{kind, id}` til den autoritative kilden - aldri begge,
 * aldri ingen. En ukjent type er avvist. Alle ID-er er ID-trygge (`[A-Za-z0-9._:-]`, maks 128; aktør-ID uten kolon), sporingen er W3C-ID-er, og tidspunkt er ISO-8601 i UTC (normalisert til millisekunder).
 *
 * `observed_at` er tidspunktet transporten SÅ hendelsen (innlesing); `occurred_at` er når den skjedde. observed_at kan ikke ligge mer enn 5 s før occurred_at (klokkeavvik), ellers avvises hendelsen: en feil klokke er et signal, ikke noe som glattes over.
 * `dedupe_key` lagres i den eksisterende `idempotency_key`-kolonnen (idempotent på (tenant, nøkkel)); `eventContentDigest` er innholdets identitet så samme nøkkel med ANNET innhold blir en eksplisitt konflikt, aldri et stille duplikat.
 *
 * UPGRADE/DOWNGRADE er rene: `upgradeEventEnvelope` gir en v2-VISNING av en v1-rad (kun for de registrerte `legacy`-typene, med syntetisk, deterministisk sporing); `downgradeEventEnvelope` gir tilbake NØYAKTIG den samme v1 når v2-en
 * er en slik visning, og AVVISER ellers med en liste over det v1 ikke kan bære (aldri et stille tap). Registreringstiden (`recorded_at`) bæres ut av og inn i funksjonene, siden v1-konvolutten ikke har den.
 */

export const EVENT_ENVELOPE_V2_VERSION = 2 as const;
/** observed_at kan ligge høyst så mye før occurred_at (klokkeavvik mellom produsent og transport). */
export const OBSERVED_AT_TOLERANCE_MS = 5_000;
/** Taket på en INNEBYGD nyttelast ved SKRIVING av en ny v2-hendelse (UTF-8-byte av JSON). Eldre v1-rader leses uten dette taket (de begrenses av `LEGACY_PAYLOAD_MAX_BYTES`). */
export const EVENT_INLINE_PAYLOAD_MAX_BYTES = 8192;

const ACTOR_ID_FORMAT = /^[A-Za-z0-9._-]{1,128}$/;

/** `user:<id>` | `service:<id>` | `device:<id>`; ID-en har ikke kolon. */
export const EventActorRefSchema = z.string().regex(/^(?:user|service|device):[A-Za-z0-9._-]{1,128}$/);

const IdSchema = z.string().regex(CORRELATION_ID_FORMAT);
const TraceIdSchema = z.string().refine(isTraceId, { message: "trace_id_invalid" });
const SpanIdSchema = z.string().refine(isSpanId, { message: "span_id_invalid" });

/**
 * Tidligste øyeblikk en hendelse kan ha: 0001-01-01T00:00:00Z. Postgres kjenner ikke ISO-året 0000 (`timestamptz` gir 22008), så en slik verdi ville ellers passert kontrakten og feilet FØRST i databasen: i klient-modus som en rå databasefeil
 * midt i kallerens transaksjon. Øvre grense trengs ikke: skjemaet godtar kun UTC (`Z`) med firesifret år, så høyeste verdi er 9999-12-31T23:59:59.999Z, som Postgres lagrer.
 */
const EARLIEST_INSTANT_MS = Date.parse("0001-01-01T00:00:00Z");

/** ISO-8601 i UTC; normaliseres til `toISOString()` (millisekunder) så samme øyeblikk alltid har samme tekst (og samme digest). */
const IsoInstantSchema = z
  .string()
  .datetime()
  .superRefine((s, ctx) => {
    const ms = Date.parse(s);
    if (Number.isNaN(ms)) ctx.addIssue({ code: "custom", message: "instant_invalid" });
    else if (ms < EARLIEST_INSTANT_MS) ctx.addIssue({ code: "custom", message: "instant_out_of_range" });
  })
  .transform((s) => new Date(s).toISOString());

export const EventEnvelopeV2Schema = z
  .object({
    envelope_version: z.literal(EVENT_ENVELOPE_V2_VERSION),
    event_id: z.string().uuid(),
    event_type: z.string().regex(EVENT_TYPE_FORMAT),
    payload_schema_version: z.string().regex(EVENT_PAYLOAD_SEMVER_FORMAT),
    trace_id: TraceIdSchema,
    span_id: SpanIdSchema,
    parent_span_id: SpanIdSchema.optional(),
    tenant_id: IdSchema,
    memory_space_id: MemorySpaceSchema.optional(),
    actor_ref: EventActorRefSchema,
    /** Komponenten som sendte hendelsen (programindeksens komponent-id). */
    source_system: z.string().max(64).regex(CORRELATION_COMPONENT_ID_FORMAT),
    task_id: IdSchema.optional(),
    session_id: IdSchema.optional(),
    occurred_at: IsoInstantSchema,
    observed_at: IsoInstantSchema,
    /** Scoped ref til nyttelasten i dens autoritative kilde. Enten denne ELLER `payload`. */
    payload_ref: EventPayloadRefSchema.optional(),
    /** Typet nyttelast for en registrert type (skjemaet avgjøres av registeret). Enten denne ELLER `payload_ref`. */
    payload: BoundedJsonObjectSchema.optional(),
    /** Stabil nøkkel for retry (lagres som `idempotency_key`). */
    dedupe_key: IdSchema,
    causal_parent_event_id: z.string().uuid().optional(),
    trust_level: TrustLevelSchema
  })
  .strict()
  .superRefine((e, ctx) => {
    const add = (path: string, message: string): void => ctx.addIssue({ code: "custom", path: [path], message });
    if (e.payload !== undefined && e.payload_ref !== undefined) add("payload_ref", "payload_and_ref_both");
    if (e.payload === undefined && e.payload_ref === undefined) add("payload", "payload_or_ref_required");
    if (Date.parse(e.observed_at) < Date.parse(e.occurred_at) - OBSERVED_AT_TOLERANCE_MS) add("observed_at", "observed_before_occurred");
    if (e.parent_span_id !== undefined && e.parent_span_id === e.span_id) add("parent_span_id", "parent_span_equals_span");
    if (e.causal_parent_event_id !== undefined && e.causal_parent_event_id === e.event_id) add("causal_parent_event_id", "causal_parent_is_self");
  });
export type EventEnvelopeV2 = z.infer<typeof EventEnvelopeV2Schema>;

export interface EnvelopeIssue {
  /** Feltets sti (`payload`, `observed_at`, ...), eller et ukjent feltnavn (kun hvis det ser ut som et feltnavn). */
  path: string;
  /** En stabil kode (Zods kode eller en av kodene over): aldri verdien. */
  code: string;
}

export type ParseEnvelopeResult = { ok: true; envelope: EventEnvelopeV2 } | { ok: false; issues: EnvelopeIssue[] };

const SAFE_KEY_NAME = /^[a-z][a-z0-9_]{0,39}$/;

function issuesOf(error: z.ZodError): EnvelopeIssue[] {
  const out: EnvelopeIssue[] = [];
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) out.push({ path: SAFE_KEY_NAME.test(key) ? key : "(ukjent felt)", code: "unrecognized_key" });
    } else {
      out.push({ path: issue.path.join("."), code: issue.code === "custom" ? issue.message : issue.code });
    }
  }
  return out;
}

/**
 * Skrivevei: valider en NY v2-hendelse mot registeret. Strukturen (`EventEnvelopeV2Schema`), så: typen må være REGISTRERT, skjemaversjonen må være typens, en innebygd nyttelast må være høyst 8 KB og gyldig for typen.
 * Med `payload_ref` er det ingen nyttelast å sjekke, men typen og versjonen sjekkes likevel (en ref omgår ikke registeret). Kaster aldri; feilene bærer kun stier og koder.
 */
export function parseEventEnvelopeV2(input: unknown, registry: EventTypeRegistry = EVENT_TYPE_REGISTRY): ParseEnvelopeResult {
  const base = EventEnvelopeV2Schema.safeParse(input);
  if (!base.success) return { ok: false, issues: issuesOf(base.error) };
  const envelope = base.data;
  const def = registry.get(envelope.event_type);
  if (def === undefined) return { ok: false, issues: [{ path: "event_type", code: "event_type_unknown" }] };
  const issues: EnvelopeIssue[] = [];
  if (envelope.payload_schema_version !== def.payload_schema_version) issues.push({ path: "payload_schema_version", code: "payload_schema_version_mismatch" });
  let payload = envelope.payload;
  if (payload !== undefined) {
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > EVENT_INLINE_PAYLOAD_MAX_BYTES) {
      issues.push({ path: "payload", code: "payload_too_large" });
    } else if (issues.length === 0) {
      const checked = registry.validatePayload(envelope.event_type, envelope.payload_schema_version, payload);
      if (checked.ok) payload = checked.payload;
      else issues.push({ path: "payload", code: checked.code });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, envelope: payload === undefined ? envelope : { ...envelope, payload } };
}

/** Stabil, kanonisk JSON: nøkler sortert, `undefined` utelatt, ingen blanke. Kalles kun med validerte (JSON-trygge, dybdebegrensede) verdier. */
function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 80) throw new Error("canonical_json_too_deep");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v, depth + 1)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, depth + 1)}`).join(",")}}`;
}

/**
 * INNHOLDETS identitet: sha256 (64 små heksadesimale tegn) over kanonisk JSON av feltene som BÆRER innhold (type, skjemaversjon, tenant, rom, aktør, kilde, oppgave, økt, når det skjedde, nyttelast/ref, årsaksforelder, tillit).
 * IKKE med: `event_id`, `observed_at`, `trace_id`/`span_id`/`parent_span_id` og `dedupe_key` selv: en retry får nye ID-er og tidspunkt, men samme innhold. Samme `dedupe_key` med et ANNET digest er en konflikt.
 */
export function eventContentDigest(e: EventEnvelopeV2): string {
  const content = {
    event_type: e.event_type,
    payload_schema_version: e.payload_schema_version,
    tenant_id: e.tenant_id,
    memory_space_id: e.memory_space_id ?? null,
    actor_ref: e.actor_ref,
    source_system: e.source_system,
    task_id: e.task_id ?? null,
    session_id: e.session_id ?? null,
    occurred_at: e.occurred_at,
    payload: e.payload ?? null,
    payload_ref: e.payload_ref ?? null,
    causal_parent_event_id: e.causal_parent_event_id ?? null,
    trust_level: e.trust_level
  };
  return createHash("sha256").update(canonicalJson(content), "utf8").digest("hex");
}

/**
 * Syntetisk sporing for en v1-rad: v1 har ingen sporing, så den utledes deterministisk av `event_id` (en hash, ikke et tilfeldig tall). Hver gammel hendelse får sitt eget spor: det finnes INGEN kjent kobling mellom v1-hendelser,
 * og en oppdiktet kobling (via oppgave eller økt) ville vært falsk. `stored_envelope_version` (1) i leveransen sier at sporingen er syntetisk.
 */
export function syntheticTraceForV1(eventId: string): { trace_id: string; span_id: string } {
  const key = `dx1:v1:${eventId}`;
  return { trace_id: legacyTraceToW3c(key), span_id: legacySpanToW3c(key) };
}

export interface UpgradeContext {
  /** Radens registreringstid (`events.recorded_at`, ISO-8601 UTC): v1-konvolutten har den ikke. */
  recorded_at: string;
  registry?: EventTypeRegistry;
}

export type UpgradeFailure = "v1_invalid" | "payload_invalid" | "recorded_at_invalid" | "event_type_unregistered" | "event_type_not_legacy" | "legacy_source_mismatch" | "id_not_representable" | "envelope_invalid";

export type UpgradeResult = { ok: true; envelope: EventEnvelopeV2 } | { ok: false; reason: UpgradeFailure };

const RecordedAtSchema = z.string().datetime().refine((s) => !Number.isNaN(Date.parse(s)));

/**
 * v1-rad -> v2-visning. KUN for de registrerte `legacy`-typene med riktig eldre kilde (en v1-rad med en annen kilde eller en typet/ukjent type kan ikke få en trygg opprinnelse og avvises). Nyttelasten beholdes uendret (ingen 8 KB-tak:
 * taket gjelder nye skrivinger). `observed_at` = radens registreringstid, men aldri før `occurred_at`. Ren: rører ikke inndata.
 */
export function upgradeEventEnvelope(v1: unknown, ctx: UpgradeContext): UpgradeResult {
  const registry = ctx.registry ?? EVENT_TYPE_REGISTRY;
  if (typeof v1 !== "object" || v1 === null) return { ok: false, reason: "v1_invalid" };
  // Nyttelasten sjekkes ITERATIVT før Zod (som rekurserer): en dypt nøstet fiendtlig verdi skal gi en avvisning, aldri en RangeError.
  if (!isBoundedJsonObject((v1 as { payload?: unknown }).payload)) return { ok: false, reason: "payload_invalid" };
  const parsed = EventEnvelopeSchema.safeParse(v1);
  if (!parsed.success) return { ok: false, reason: "v1_invalid" };
  const recorded = RecordedAtSchema.safeParse(ctx.recorded_at);
  if (!recorded.success) return { ok: false, reason: "recorded_at_invalid" };
  const e = parsed.data;
  const def = registry.get(e.type);
  if (def === undefined) return { ok: false, reason: "event_type_unregistered" };
  if (def.kind !== "legacy" || def.legacy_source === null) return { ok: false, reason: "event_type_not_legacy" };
  if (e.source !== def.legacy_source) return { ok: false, reason: "legacy_source_mismatch" };
  const idsOk =
    CORRELATION_ID_FORMAT.test(e.tenant_id) &&
    CORRELATION_ID_FORMAT.test(e.idempotency_key) &&
    (e.person_id === undefined || ACTOR_ID_FORMAT.test(e.person_id)) &&
    (e.session_id === undefined || CORRELATION_ID_FORMAT.test(e.session_id)) &&
    (e.task_id === undefined || CORRELATION_ID_FORMAT.test(e.task_id));
  if (!idsOk) return { ok: false, reason: "id_not_representable" };
  const occurredMs = Date.parse(e.occurred_at);
  const observedMs = Math.max(Date.parse(recorded.data), occurredMs);
  const trace = syntheticTraceForV1(e.event_id);
  const candidate = {
    envelope_version: EVENT_ENVELOPE_V2_VERSION,
    event_id: e.event_id,
    event_type: e.type,
    payload_schema_version: def.payload_schema_version,
    trace_id: trace.trace_id,
    span_id: trace.span_id,
    tenant_id: e.tenant_id,
    actor_ref: e.person_id !== undefined ? `user:${e.person_id}` : `service:${def.owner}`,
    source_system: def.owner,
    ...(e.task_id !== undefined ? { task_id: e.task_id } : {}),
    ...(e.session_id !== undefined ? { session_id: e.session_id } : {}),
    occurred_at: new Date(occurredMs).toISOString(),
    observed_at: new Date(observedMs).toISOString(),
    payload: e.payload,
    dedupe_key: e.idempotency_key,
    trust_level: e.trust_level
  };
  const out = EventEnvelopeV2Schema.safeParse(candidate);
  return out.success ? { ok: true, envelope: out.data } : { ok: false, reason: "envelope_invalid" };
}

export type DowngradeResult = { ok: true; envelope: EventEnvelope; recorded_at: string } | { ok: false; unrepresentable: string[] };

/**
 * v2 -> v1. TAPSFRITT eller AVVIST: kun en v2 som er en slik visning av en v1-rad (legacy-type, syntetisk sporing, eierens kilde, aktør fra person eller eierens tjeneste, ingen ref, ingen rom, ingen forelder) kan nedgraderes, og da gir
 * den NØYAKTIG den opprinnelige v1 (kilden gjenopprettes fra registeret) pluss `recorded_at` (= observed_at). Alt annet gir en SORTERT liste over det v1 ikke kan bære. Ren.
 */
export function downgradeEventEnvelope(v2: unknown, registry: EventTypeRegistry = EVENT_TYPE_REGISTRY): DowngradeResult {
  const parsed = EventEnvelopeV2Schema.safeParse(v2);
  if (!parsed.success) return { ok: false, unrepresentable: ["envelope_invalid"] };
  const e = parsed.data;
  const def = registry.get(e.event_type);
  if (def === undefined || def.kind !== "legacy" || def.legacy_source === null) return { ok: false, unrepresentable: ["event_type"] };
  const lost = new Set<string>();
  const trace = syntheticTraceForV1(e.event_id);
  if (e.trace_id !== trace.trace_id) lost.add("trace_id");
  if (e.span_id !== trace.span_id) lost.add("span_id");
  if (e.parent_span_id !== undefined) lost.add("parent_span_id");
  if (e.memory_space_id !== undefined) lost.add("memory_space_id");
  if (e.payload_ref !== undefined || e.payload === undefined) lost.add("payload_ref");
  if (e.causal_parent_event_id !== undefined) lost.add("causal_parent_event_id");
  if (e.payload_schema_version !== def.payload_schema_version) lost.add("payload_schema_version");
  if (e.source_system !== def.owner) lost.add("source_system");
  let personId: string | undefined;
  if (e.actor_ref.startsWith("user:")) personId = e.actor_ref.slice("user:".length);
  else if (e.actor_ref !== `service:${def.owner}`) lost.add("actor_ref");
  if (lost.size > 0 || e.payload === undefined) return { ok: false, unrepresentable: [...lost].sort() };
  const v1 = {
    event_id: e.event_id,
    idempotency_key: e.dedupe_key,
    occurred_at: e.occurred_at,
    source: def.legacy_source,
    type: e.event_type,
    tenant_id: e.tenant_id,
    ...(personId !== undefined ? { person_id: personId } : {}),
    ...(e.session_id !== undefined ? { session_id: e.session_id } : {}),
    ...(e.task_id !== undefined ? { task_id: e.task_id } : {}),
    trust_level: e.trust_level,
    payload: e.payload
  };
  const checked = EventEnvelopeSchema.safeParse(v1);
  return checked.success ? { ok: true, envelope: checked.data, recorded_at: e.observed_at } : { ok: false, unrepresentable: ["envelope_invalid"] };
}
