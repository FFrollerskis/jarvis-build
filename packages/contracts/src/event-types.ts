import { z } from "zod";
import type { JsonValue } from "./capability.ts";
import { CORRELATION_COMPONENT_ID_FORMAT } from "./correlation.ts";
import { CORRELATION_ID_FORMAT } from "./trace-context.ts";

/**
 * WP-DX1a (HF6 §15, D-CI-02, H6-CI27/CI28): HENDELSESTYPE-REGISTERET for EventEnvelope v2. Hver hendelsestype har NØYAKTIG ÉN eier (en komponent i programindeksen), et strengt nyttelastskjema, en skjemaversjon og en
 * retensjonsklasse. En type som ikke står her er AVVIST i en v2-konvolutt (ukjent type = avvist; ingen stille godtatt). Registeret er RENT (ingen I/O, ingen kjøretidskobling): at det stemmer med `events_out` i programindeksen
 * er en repo-test (`dx1-event-types-repo.test.ts`), ikke noe registeret leser selv.
 *
 * KLASSER:
 *  - `typed`: nyttelasten er et STRENGT skjema (`.strict()`) med kun refs, enum, tall og ISO-tid. Aldri rå innhold: det finnes ingen fritekstfelt, og et ukjent felt er en feil. (DX1 eier `TaskCompleted` og `CorrectionReceived`.)
 *  - `legacy`: de åtte EKSISTERENDE typene (`council_*`, `collaboration_*`, skrevet av `EventWriter` før registeret fantes). Nyttelasten er et BEGRENSET JSON-objekt (høyst 256 nøkler og 1 MiB), og typen har nøyaktig én eldre
 *    `source`-streng (`ai_council`/`ai_collaboration`) som kobler v1-rader til eieren. Rader skrevet som v1 oppgraderes til v2-visning via `upgradeEventEnvelope`.
 *  - `external`: eieren har en egen, autoritativ kontraktfil (programindeksens `contract_ref`; i dag kun `OperationalGateChanged` fra PG3). Registeret bærer kun den avgrensede JSON-sjekken og eierskapet: kontraktfilen importeres ALDRI her
 *    (kontraktene under `src/program/` er ikke koblet til kjøretid), og en repo-test sjekker at ekte nyttelaster passerer.
 *
 * RETENSJONSKLASSE er kun en ETIKETT (`full_evidence` = full oppbevaring uten sampling (§25.7) for feil, usikre utfall, sikkerhet, penger, D/høyrisiko, release, læringspromosjon og gjenoppretting; `standard`; `sampleable` = lavrisiko-suksess som kan
 * samples etter at baseline er bevist). OppbevaringsVINDUENE er en eierbeslutning (HF6 E2 #6): ingenting her sletter eller teller dager.
 *
 * Eierskap kan ikke dupliseres: samme type to ganger er en feil (`duplicate_type`), to eiere av samme type er `multi_owner`, og navn som bare skiller seg på store/små bokstaver, understrek eller punktum er varianter av samme navn.
 */

/** Programindeksens hendelsestype-format (`ids.ts` EVENT_TYPE). BEVISST KOPI (kontrakten kan ikke importere `src/program/*`); `dx1-event-types.test.ts` sjekker at mønsteret er identisk. */
export const EVENT_TYPE_FORMAT = /^[A-Za-z][A-Za-z0-9_.]{1,80}$/;
/** Programindeksens semver (`ids.ts` SEMVER). BEVISST KOPI med paritetstest. */
export const EVENT_PAYLOAD_SEMVER_FORMAT = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const LEGACY_SOURCE_FORMAT = /^[a-z][a-z0-9_.-]{0,63}$/;
const TASK_FAMILY_FORMAT = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

export const RETENTION_CLASSES = Object.freeze(["full_evidence", "standard", "sampleable"] as const);
export type RetentionClass = (typeof RETENTION_CLASSES)[number];

export const EVENT_TYPE_KINDS = Object.freeze(["typed", "legacy", "external"] as const);
export type EventTypeKind = (typeof EVENT_TYPE_KINDS)[number];

/** Grenser for et begrenset JSON-objekt (`legacy`/`external`). Gjelder lesing og validering; skriving av en v2-konvolutt har i tillegg taket på 8 KB (`event-v2.ts`). */
export const LEGACY_PAYLOAD_MAX_KEYS = 256;
export const LEGACY_PAYLOAD_MAX_BYTES = 1024 * 1024;

/**
 * Lukket liste over Jarvis' EGNE lagre en referanse kan peke på (`payload_ref`, `outcome_ref`, ...). Ingen URL, ingen ekstern ID, ingen e-post: en ref er en peker inn i et kjent lager. Utvides kun ved en kontraktendring
 * (ny slag = bevisst endring av denne listen og indeksens fingeravtrykk).
 */
export const EVENT_REF_KINDS = Object.freeze(["audit_event", "tool_execution", "policy_decision", "task", "session", "message", "incident", "experience", "artifact", "evidence", "event"] as const);
export type EventRefKind = (typeof EVENT_REF_KINDS)[number];

/** Scoped ref `{kind, id}`: en peker inn i et av Jarvis' lagre (`kind`) med en ID-trygg id. Aldri innhold. */
export const EventPayloadRefSchema = z.object({ kind: z.enum(EVENT_REF_KINDS), id: z.string().regex(CORRELATION_ID_FORMAT) }).strict();
export type EventPayloadRef = z.infer<typeof EventPayloadRefSchema>;

const IsoTime = z.string().datetime();

/** Grenser som gjør valideringen selv trygg mot fiendtlig input: dybde (et dypt nøstet objekt skal aldri velte kallstakken), antall noder (en bred DAG kan ellers vokse eksponentielt) og sykluser (de gir uendelig dybde). */
export const JSON_MAX_DEPTH = 64;
export const JSON_MAX_NODES = 100_000;

const isPlainObject = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// Mønsteret bygges av kodeenheter ved kjøring (ikke som escape-sekvenser i kilden): en enslig surrogathalvdel er ugyldig Unicode og lar seg ikke lagre som UTF-8.
const HIGH_SURROGATE = `[${String.fromCharCode(0xd800)}-${String.fromCharCode(0xdbff)}]`;
const LOW_SURROGATE = `[${String.fromCharCode(0xdc00)}-${String.fromCharCode(0xdfff)}]`;
const LONE_SURROGATE = new RegExp(`${HIGH_SURROGATE}(?!${LOW_SURROGATE})|(?<!${HIGH_SURROGATE})${LOW_SURROGATE}`);
const NUL_CHARACTER = String.fromCharCode(0);

/**
 * Kan teksten lagres i Postgres (`text`/`jsonb`)? Nei ved NUL (U+0000: `jsonb` avviser den, og `JSON.stringify` skriver den som en escape-sekvens) og ved enslige surrogathalvdeler (ugyldig Unicode). En slik tekst ville
 * ellers gi en rå databasefeil (22P05/22P02) som i en kallers transaksjon også forgifter den; den avvises derfor FØR databasen. Gjelder både verdier og nøkler. Kaster aldri.
 */
export function isStorableText(text: string): boolean {
  return !text.includes(NUL_CHARACTER) && !LONE_SURROGATE.test(text);
}

/**
 * Er verdien et rent JSON-objekt innenfor grensene (ikke matrise, ikke primitiv; kun strenger, endelige tall, boolske verdier, null, matriser og rene objekter; dybde <= `JSON_MAX_DEPTH`, <= `JSON_MAX_NODES` noder, høyst
 * `LEGACY_PAYLOAD_MAX_KEYS` nøkler øverst og `LEGACY_PAYLOAD_MAX_BYTES` byte serialisert; alle strenger og nøkler lagringsbare, se `isStorableText`)? ITERATIV (ingen rekursjon, så en dypt nøstet eller syklisk verdi gir `false`
 * i stedet for en `RangeError`), og kaster aldri.
 */
export function isBoundedJsonObject(value: unknown): value is Record<string, JsonValue> {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value) || !isPlainObject(value)) return false;
    if (Object.keys(value).length > LEGACY_PAYLOAD_MAX_KEYS) return false;
    const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 1 }];
    let nodes = 0;
    while (stack.length > 0) {
      const { node, depth } = stack.pop() as { node: unknown; depth: number };
      nodes += 1;
      if (nodes > JSON_MAX_NODES) return false;
      if (node === null || typeof node === "boolean") continue;
      if (typeof node === "string") {
        if (!isStorableText(node)) return false;
        continue;
      }
      if (typeof node === "number") {
        if (!Number.isFinite(node)) return false;
        continue;
      }
      if (typeof node !== "object") return false;
      // Dybden teller NØSTEDE BEHOLDERE (objekter og matriser); et primitivt blad under den dypeste beholderen teller ikke.
      if (depth > JSON_MAX_DEPTH) return false;
      if (Array.isArray(node)) {
        for (const child of node as unknown[]) stack.push({ node: child, depth: depth + 1 });
      } else {
        if (!isPlainObject(node)) return false;
        for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
          if (!isStorableText(key)) return false;
          stack.push({ node: child, depth: depth + 1 });
        }
      }
    }
    return Buffer.byteLength(JSON.stringify(value), "utf8") <= LEGACY_PAYLOAD_MAX_BYTES;
  } catch {
    // En hostil verdi (getter som kaster, proxy som kaster) er aldri et gyldig JSON-objekt.
    return false;
  }
}

/** Et begrenset JSON-objekt (se `isBoundedJsonObject`). */
export const BoundedJsonObjectSchema: z.ZodType<Record<string, JsonValue>> = z.custom<Record<string, JsonValue>>(isBoundedJsonObject, { message: "ikke et begrenset JSON-objekt" });

/**
 * `TaskCompleted` (App B; feltene er sporing, oppgavefamilie, utfallsreferanse, scope og risikoklasse; eier core.event-transport, konsument HF6). Trace og scope ligger i konvolutten. Kun refs, enum, tall og ISO-tid: utfallet er en PEKER til det autoritative
 * beviset (`outcome_ref`), aldri selve innholdet. `ABORTED` er et eget utfall (CI01: ikke blandet med FAILED/UNKNOWN). `task_family` er en åpen, ID-trygg etikett til task_family-taksonomien er bestemt (E2 #7; `UNKNOWN` er gyldig).
 */
export const TaskCompletedPayloadSchema = z
  .object({
    task_family: z.string().regex(TASK_FAMILY_FORMAT),
    outcome: z.enum(["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN", "ABORTED"]),
    outcome_ref: EventPayloadRefSchema,
    risk_class: z.enum(["A", "B", "C", "D"]),
    started_at: IsoTime.optional(),
    completed_at: IsoTime,
    /** Varighet fra en monoton klokke, i hele millisekunder (høyst 7 døgn). */
    duration_ms: z.number().int().min(0).max(604_800_000).optional(),
    attempt: z.number().int().min(1).max(1000).optional()
  })
  .strict()
  .refine((p) => p.started_at === undefined || Date.parse(p.started_at) <= Date.parse(p.completed_at), { message: "completed_at kan ikke ligge før started_at", path: ["completed_at"] });
export type TaskCompletedPayload = z.infer<typeof TaskCompletedPayloadSchema>;

/**
 * `CorrectionReceived` (App B; feltene er referanse til økten/erfaringen, korreksjonsomfang, aktør og bekreftelse; eier core.event-transport, konsument HF6). Aktøren ligger i konvolutten (`actor_ref`). SELVE korreksjonsteksten og før/etter-verdiene
 * er rått innhold og hører ikke hjemme her: de ligger i sin autoritative kilde, og hendelsen peker på dem. Omfanget har ikke `global`: deling på tvers av tenants er default DENY (D-CI-05).
 */
export const CorrectionReceivedPayloadSchema = z
  .object({
    experience_ref: EventPayloadRefSchema,
    correction_scope: z.enum(["session", "person", "memory_space", "tenant"]),
    confirmation: z.enum(["unconfirmed", "confirmed", "rejected"]),
    corrected_at: IsoTime,
    target_ref: EventPayloadRefSchema.optional()
  })
  .strict();
export type CorrectionReceivedPayload = z.infer<typeof CorrectionReceivedPayloadSchema>;

/**
 * WP-JX3a (HF5 JX-3): forpliktelsesmotorens to hendelser (eier `jx.commitments`, `contract_only`: ingen utgiver er injisert). Kun referanser, enum og ingenting annet: tittelen er persondata og finnes aldri her.
 * `commitment_ref` er motorens egen id; `source_ref` er `<kildeslag>:<kilde-id>` eller `commitment:<id>`. CI0-minimumet (`learning-events.ts`) leser begge; samsvaret er bevist i `wpjx3a-commitment-events.test.ts`.
 */
const CommitmentRefSchema = z.string().regex(/^cmt_[a-z2-7]{26}$/);
const CommitmentSourceRefSchema = z
  .string()
  .regex(/^(?:commitment|business_followup|business_open_loop|comms_meeting_commitment|legacy_commitment|memory_item|manual):[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/);
const commitmentEventShape = {
  commitment_ref: CommitmentRefSchema,
  /** En sendt påminnelse er ikke en lukket forpliktelse; uten leveringsbevis er svaret `unknown`. */
  delivery_state: z.enum(["delivered", "not_delivered", "unknown"]),
  source_ref: CommitmentSourceRefSchema
};
export const CommitmentClosedPayloadSchema = z.object({ ...commitmentEventShape, closure_state: z.enum(["closed", "ignored", "wrongly_created"]) }).strict();
export type CommitmentClosedPayload = z.infer<typeof CommitmentClosedPayloadSchema>;
export const ReminderMissedPayloadSchema = z.object({ ...commitmentEventShape, closure_state: z.enum(["open", "delayed"]) }).strict();
export type ReminderMissedPayload = z.infer<typeof ReminderMissedPayloadSchema>;

export interface EventTypeDefInput {
  type: string;
  /** Komponent-id i programindeksen som eier typen (én eier pr type). */
  owner: string;
  payload_schema_version: string;
  kind: EventTypeKind;
  retention_class: RetentionClass;
  payload_schema: z.ZodTypeAny;
  /** Kun `legacy`: den ENE eldre `source`-strengen (v1) som kobler rader til eieren. */
  legacy_source?: string | undefined;
}

export interface EventTypeDef {
  readonly type: string;
  readonly owner: string;
  readonly payload_schema_version: string;
  readonly kind: EventTypeKind;
  readonly retention_class: RetentionClass;
  readonly payload_schema: z.ZodTypeAny;
  readonly legacy_source: string | null;
}

export type EventTypeRegistryReason =
  | "type_format"
  | "type_variant"
  | "duplicate_type"
  | "multi_owner"
  | "owner_format"
  | "version_format"
  | "retention_class_invalid"
  | "kind_invalid"
  | "legacy_source_required"
  | "legacy_source_forbidden"
  | "legacy_source_format"
  | "legacy_source_multi_owner";

/** Feil fra registeret. Typenavnet gjengis kun hvis det selv er et gyldig navn (aldri en avvist, kanskje farlig, verdi). */
export class EventTypeRegistryError extends Error {
  constructor(
    readonly reason: EventTypeRegistryReason,
    type?: string
  ) {
    super(`event_type_registry_${reason}${type !== undefined && EVENT_TYPE_FORMAT.test(type) ? `:${type}` : ""}`);
    this.name = "EventTypeRegistryError";
  }
}

export type ValidatePayloadResult = { ok: true; payload: Record<string, JsonValue> } | { ok: false; code: "event_type_unknown" | "payload_schema_version_mismatch" | "payload_invalid" };

const normalizeName = (type: string): string => type.toLowerCase().replace(/[_.]/g, "");

/** Registeret: type -> definisjon. Uforanderlig etter bygging. Slår opp i et `Map` (aldri et objekt: `constructor`/`__proto__` er aldri typer). */
export class EventTypeRegistry {
  private readonly byType: ReadonlyMap<string, EventTypeDef>;

  constructor(defs: readonly EventTypeDefInput[]) {
    const byType = new Map<string, EventTypeDef>();
    const byVariant = new Map<string, string>();
    const sourceOwners = new Map<string, string>();
    for (const input of defs) {
      if (typeof input.type !== "string" || !EVENT_TYPE_FORMAT.test(input.type)) throw new EventTypeRegistryError("type_format");
      if (typeof input.owner !== "string" || input.owner.length > 64 || !CORRELATION_COMPONENT_ID_FORMAT.test(input.owner)) throw new EventTypeRegistryError("owner_format", input.type);
      const existing = byType.get(input.type);
      if (existing !== undefined) throw new EventTypeRegistryError(existing.owner === input.owner ? "duplicate_type" : "multi_owner", input.type);
      const variantOf = byVariant.get(normalizeName(input.type));
      if (variantOf !== undefined) throw new EventTypeRegistryError("type_variant", input.type);
      if (typeof input.payload_schema_version !== "string" || !EVENT_PAYLOAD_SEMVER_FORMAT.test(input.payload_schema_version)) throw new EventTypeRegistryError("version_format", input.type);
      if (!(RETENTION_CLASSES as readonly string[]).includes(input.retention_class)) throw new EventTypeRegistryError("retention_class_invalid", input.type);
      if (!(EVENT_TYPE_KINDS as readonly string[]).includes(input.kind)) throw new EventTypeRegistryError("kind_invalid", input.type);
      let legacySource: string | null = null;
      if (input.kind === "legacy") {
        if (typeof input.legacy_source !== "string" || input.legacy_source.length === 0) throw new EventTypeRegistryError("legacy_source_required", input.type);
        if (!LEGACY_SOURCE_FORMAT.test(input.legacy_source)) throw new EventTypeRegistryError("legacy_source_format", input.type);
        const owner = sourceOwners.get(input.legacy_source);
        if (owner !== undefined && owner !== input.owner) throw new EventTypeRegistryError("legacy_source_multi_owner", input.type);
        sourceOwners.set(input.legacy_source, input.owner);
        legacySource = input.legacy_source;
      } else if (input.legacy_source !== undefined) {
        throw new EventTypeRegistryError("legacy_source_forbidden", input.type);
      }
      byVariant.set(normalizeName(input.type), input.type);
      byType.set(
        input.type,
        Object.freeze({
          type: input.type,
          owner: input.owner,
          payload_schema_version: input.payload_schema_version,
          kind: input.kind,
          retention_class: input.retention_class,
          payload_schema: input.payload_schema,
          legacy_source: legacySource
        })
      );
    }
    this.byType = byType;
  }

  get size(): number {
    return this.byType.size;
  }

  has(type: string): boolean {
    return typeof type === "string" && this.byType.has(type);
  }

  get(type: string): EventTypeDef | undefined {
    return typeof type === "string" ? this.byType.get(type) : undefined;
  }

  ownerOf(type: string): string | undefined {
    return this.get(type)?.owner;
  }

  /** Alle registrerte typer, sortert (en kopi). */
  types(): string[] {
    return [...this.byType.keys()].sort();
  }

  /** Validerer en nyttelast mot typens skjema og versjon. Sier ikke noe om størrelsestaket for en v2-konvolutt (det ligger i `event-v2.ts`). */
  validatePayload(type: string, payloadSchemaVersion: string, payload: unknown): ValidatePayloadResult {
    const def = this.get(type);
    if (def === undefined) return { ok: false, code: "event_type_unknown" };
    if (def.payload_schema_version !== payloadSchemaVersion) return { ok: false, code: "payload_schema_version_mismatch" };
    const parsed = def.payload_schema.safeParse(payload);
    return parsed.success ? { ok: true, payload: parsed.data as Record<string, JsonValue> } : { ok: false, code: "payload_invalid" };
  }
}

const LEGACY = (type: string, source: "ai_council" | "ai_collaboration"): EventTypeDefInput => ({
  type,
  owner: "core.model-gateway",
  payload_schema_version: "1.0.0",
  kind: "legacy",
  retention_class: "standard",
  payload_schema: BoundedJsonObjectSchema,
  legacy_source: source
});

/**
 * Seed: de 8 EKSISTERENDE aktive typene, DX1s to App B-typer, `OperationalGateChanged` (PG3-eid; kontraktfilen er autoritativ) og `CapabilityStateChanged` (WP-EV18, eier ev.capability-registry; kontraktfilen
 * `capability-registry.ts` er autoritativ, og HF6 leser den som `external`), og forpliktelsesmotorens `CommitmentClosed`/`ReminderMissed` (WP-JX3a, eier jx.commitments).
 */
export const DEFAULT_EVENT_TYPES: readonly EventTypeDefInput[] = Object.freeze([
  LEGACY("council_incomplete", "ai_council"),
  LEGACY("council_round_1", "ai_council"),
  LEGACY("council_round_2", "ai_council"),
  LEGACY("council_round_3", "ai_council"),
  LEGACY("council_result", "ai_council"),
  LEGACY("collaboration_role_assignment", "ai_collaboration"),
  LEGACY("collaboration_contributions", "ai_collaboration"),
  LEGACY("collaboration_result", "ai_collaboration"),
  { type: "TaskCompleted", owner: "core.event-transport", payload_schema_version: "1.0.0", kind: "typed", retention_class: "full_evidence", payload_schema: TaskCompletedPayloadSchema },
  { type: "CorrectionReceived", owner: "core.event-transport", payload_schema_version: "1.0.0", kind: "typed", retention_class: "full_evidence", payload_schema: CorrectionReceivedPayloadSchema },
  { type: "OperationalGateChanged", owner: "program.operational-gates", payload_schema_version: "1.0.0", kind: "external", retention_class: "full_evidence", payload_schema: BoundedJsonObjectSchema },
  { type: "CapabilityStateChanged", owner: "ev.capability-registry", payload_schema_version: "1.0.0", kind: "external", retention_class: "full_evidence", payload_schema: BoundedJsonObjectSchema },
  // WP-JX3a: forpliktelsens lukking og uteblitt påminnelse er avvik og utfall som alltid beholdes (§25.7).
  { type: "CommitmentClosed", owner: "jx.commitments", payload_schema_version: "1.0.0", kind: "typed", retention_class: "full_evidence", payload_schema: CommitmentClosedPayloadSchema },
  { type: "ReminderMissed", owner: "jx.commitments", payload_schema_version: "1.0.0", kind: "typed", retention_class: "full_evidence", payload_schema: ReminderMissedPayloadSchema }
]);

/** Standardregisteret (uforanderlig). */
export const EVENT_TYPE_REGISTRY: EventTypeRegistry = new EventTypeRegistry(DEFAULT_EVENT_TYPES);
