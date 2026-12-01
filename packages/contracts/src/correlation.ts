import { z } from "zod";
import { isErrorCode } from "./error-codes.ts";
import { MemorySpaceSchema, type IdentityContext } from "./identity.ts";
import { CORRELATION_ID_FORMAT, TRACE_FLAGS_FORMAT, formatTraceparent, isSpanId, isTraceId } from "./trace-context.ts";

/**
 * WP-DX1a (HF6 §25.2, H6-DX02..DX09, D-CI-27): KORRELASJONSKONTRAKTEN. Én ID-trygg kontekst som følger kjeden fra brukerintensjon til modellkall, verktøy/connector, policy, worker, database og ekstern bivirkning,
 * så en feil kan forklares uten å gjette («fritekst alene er utilstrekkelig»). ATFERDSENDRING: INGEN. Kontrakten er ren (Zod, ingen I/O); ingen kallsted stempler den ennå (DX1b), og `run-correlation.ts` er uendret.
 *
 * ALLE felt er ID-trygge, typede felt: alfabetet `[A-Za-z0-9._:-]` (maks 128), hex for sporings-ID-er, enum for utfall, programindeksens format for `component_id`, registrerte koder for `error_code`. Det finnes
 * INGEN fritekstfelt og ingen felt for innhold, prompt, nyttelast eller hemmelighet; `.strict()` avviser alt ukjent. En ID er en PEKER (til en rad, en tilkobling, en beslutning), aldri verdien.
 *
 * SCOPE ER SERVERAVLEDET: `tenant_id`/`person_id`/`memory_space_id`/`session_id`/`environment` kan ikke oppgis av en klient. `buildCorrelationContext` tar dem fra `IdentityContext` (og miljøet fra serverens egne fakta);
 * `CorrelationInputSchema` har ingen slike felt, så en klient som sender dem får hele kallet avvist (ikke stille ignorert: et forsøk på å påstå en annen tenant er et signal). org ≡ tenant, space = `memory_space_id` (EB-2).
 *
 * `monotonic_ms` er VARIGHET målt med en monoton klokke (aldri differansen av to veggklokker); `wall_clock_utc` er tidspunktet i UTC for korrelasjon (§25.2).
 */

/** Programindeksens komponent-id-format (`config/program/components/<id>.json`). BEVISST KOPI (som i `error-codes.ts`) så kontrakten kan ligge i barrelen uten å dra inn programmodulen; `dx1-correlation.test.ts` sjekker at mønsteret er identisk. */
export const CORRELATION_COMPONENT_ID_FORMAT = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/;
/** Stabil operasjonsidentitet: punktum-adskilte ledd av små bokstaver, tall og understrek (`tool.execute`, `db.insert_event`). */
export const CORRELATION_OPERATION_FORMAT = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
/** Miljøetikett fra serverens egen konfigurasjon (`local`, `staging`, `production`). */
export const CORRELATION_ENVIRONMENT_FORMAT = /^[a-z][a-z0-9_-]{0,31}$/;
const GIT_SHA_SHORT = /^[0-9a-f]{7,40}$/;

/** SUCCESS | FAILED | PARTIAL | UNKNOWN (§25.2): «ukjent» er et førsteklasses utfall, ikke en feil. */
export const CORRELATION_OUTCOMES = Object.freeze(["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN"] as const);
export type CorrelationOutcome = (typeof CORRELATION_OUTCOMES)[number];
export const CorrelationOutcomeSchema = z.enum(CORRELATION_OUTCOMES);

const IdSchema = z.string().regex(CORRELATION_ID_FORMAT);
const TraceIdSchema = z.string().refine(isTraceId, { message: "trace_id: 32 små heksadesimale tegn, ikke alle-null" });
const SpanIdSchema = z.string().refine(isSpanId, { message: "span_id: 16 små heksadesimale tegn, ikke alle-null" });
const ReservedIdSchema = IdSchema.nullable().optional();

/** Feltene en KLIENT eller et kallsted kan oppgi (uten scope). Utgangspunktet for både hele konteksten og `CorrelationInputSchema`. */
const InputShape = {
  trace_id: TraceIdSchema,
  span_id: SpanIdSchema,
  parent_span_id: SpanIdSchema.optional(),
  /** W3C trace-flags (to små heksadesimale tegn); bevares gjennom `traceparent`. */
  trace_flags: z.string().regex(TRACE_FLAGS_FORMAT).optional(),

  task_id: IdSchema.optional(),
  job_id: IdSchema.optional(),
  run_id: IdSchema.optional(),

  component_id: z.string().max(64).regex(CORRELATION_COMPONENT_ID_FORMAT),
  operation: z.string().max(64).regex(CORRELATION_OPERATION_FORMAT),
  /** En stabil feilkode fra DX0-registeret (`NAMESPACE.NAVN`); en ukjent kode er en feil (fritekst er aldri feilidentitet). */
  error_code: z.string().refine(isErrorCode, { message: "error_code må finnes i feilkode-registeret" }).optional(),

  build_commit: z.string().regex(GIT_SHA_SHORT).optional(),
  deploy_id: IdSchema.optional(),
  config_version: IdSchema.optional(),

  model_provider: IdSchema.optional(),
  model_version: IdSchema.optional(),
  routing_policy: IdSchema.optional(),

  tool: IdSchema.optional(),
  connector: IdSchema.optional(),
  connection_ref: IdSchema.optional(),
  provider_request_id: IdSchema.optional(),

  policy_version: IdSchema.optional(),
  authority_decision_ref: IdSchema.optional(),

  /** RESERVERT (HF6 §25.2, DX07): fylles av EV-18/CI-3/EX når de finnes. Nullable; ingenting kan slå dem opp ennå (DEFERRED: FK-mål finnes ikke). */
  ev_capability_id: ReservedIdSchema,
  learned_method_version: ReservedIdSchema,
  expert_version: ReservedIdSchema,

  expected_outcome: CorrelationOutcomeSchema.optional(),
  observed_outcome: CorrelationOutcomeSchema.optional(),

  causal_parent_event_id: z.string().uuid().optional(),
  retry_of: IdSchema.optional(),
  idempotency_key: IdSchema.optional(),

  /** UTC-tidspunktet (ISO-8601, `Z`). */
  wall_clock_utc: z.string().datetime().optional(),
  /** Varighet i millisekunder fra en monoton klokke (>= 0, endelig). */
  monotonic_ms: z.number().min(0).max(Number.MAX_SAFE_INTEGER).optional()
} as const;

/** Serveravledede scope-felt: kan KUN komme fra `IdentityContext`/serverens konfigurasjon. */
const ScopeShape = {
  tenant_id: IdSchema.optional(),
  person_id: IdSchema.optional(),
  memory_space_id: MemorySpaceSchema.optional(),
  session_id: IdSchema.optional(),
  environment: z.string().regex(CORRELATION_ENVIRONMENT_FORMAT).optional()
} as const;

/** Hele korrelasjonskonteksten (§25.2). Minimum: `trace_id` + `span_id` + `component_id` + `operation`. */
export const CorrelationContextSchema = z
  .object({ ...InputShape, ...ScopeShape })
  .strict()
  .refine((c) => c.parent_span_id === undefined || c.parent_span_id !== c.span_id, { message: "parent_span_id kan ikke være lik span_id", path: ["parent_span_id"] });
export type CorrelationContext = z.infer<typeof CorrelationContextSchema>;

/** Det en klient/et kallsted kan oppgi: hele konteksten UTEN scope-feltene. `.strict()`: et scope-felt her er en feil, ikke noe som ignoreres. */
export const CorrelationInputSchema = z.object(InputShape).strict();
export type CorrelationInput = z.infer<typeof CorrelationInputSchema>;

export type CorrelationErrorReason = "invalid_identity" | "invalid_input" | "invalid_server_facts" | "invalid_context";

export interface CorrelationIssue {
  /** Feltets sti (`operation`), eller et ukjent feltnavn (kun hvis det ser ut som et feltnavn), eller tom for hele objektet. */
  path: string;
  /** Zods stabile kode (`invalid_string`, `unrecognized_keys`, `invalid_type` ...): aldri verdien. */
  code: string;
}

/** Feil fra bygger-funksjonen. Bærer kun stier og koder: den avviste VERDIEN gjengis aldri (den kan være innhold eller en hemmelighet). */
export class CorrelationError extends Error {
  constructor(
    readonly reason: CorrelationErrorReason,
    readonly issues: readonly CorrelationIssue[]
  ) {
    super(`correlation_${reason}: ${issues.map((i) => `${i.path === "" ? "(objekt)" : i.path}:${i.code}`).join(",")}`.slice(0, 400));
    this.name = "CorrelationError";
  }
}

const SAFE_KEY_NAME = /^[a-z][a-z0-9_]{0,39}$/;

function issuesOf(error: z.ZodError): CorrelationIssue[] {
  const out: CorrelationIssue[] = [];
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) out.push({ path: SAFE_KEY_NAME.test(key) ? key : "(ukjent felt)", code: "unrecognized_key" });
    } else {
      out.push({ path: issue.path.join("."), code: issue.code });
    }
  }
  return out;
}

const ServerFactsSchema = z.object({ environment: z.string().regex(CORRELATION_ENVIRONMENT_FORMAT).optional() }).strict();
const IdentityScopeSchema = z.object({ tenant_id: IdSchema, person_id: IdSchema, memory_space_id: MemorySpaceSchema, session_id: IdSchema });

/** Serverens egne fakta (ikke fra en forespørsel): i dag kun miljøet (`local`/`production` ...). */
export interface ServerCorrelationFacts {
  environment?: string;
}

/**
 * Bygger en korrelasjonskontekst. SCOPE (tenant, person, rom, økt) tas fra `IdentityContext`, miljøet fra `server`, og resten fra `input`, som MÅ være uten scope-felt (`CorrelationInputSchema`): en klient
 * kan aldri påstå sin egen tenant. Kaster `CorrelationError` med stier og koder (aldri verdier). Rører ikke inndata.
 */
export function buildCorrelationContext(
  identity: Pick<IdentityContext, "tenant_id" | "person_id" | "memory_space_id" | "session_id">,
  input: unknown,
  server: ServerCorrelationFacts = {}
): CorrelationContext {
  const id = IdentityScopeSchema.safeParse(identity);
  if (!id.success) throw new CorrelationError("invalid_identity", issuesOf(id.error));
  const facts = ServerFactsSchema.safeParse(server);
  if (!facts.success) throw new CorrelationError("invalid_server_facts", issuesOf(facts.error));
  const parsed = CorrelationInputSchema.safeParse(input);
  if (!parsed.success) throw new CorrelationError("invalid_input", issuesOf(parsed.error));
  const context = CorrelationContextSchema.safeParse({
    ...parsed.data,
    tenant_id: id.data.tenant_id,
    person_id: id.data.person_id,
    memory_space_id: id.data.memory_space_id,
    session_id: id.data.session_id,
    ...(facts.data.environment !== undefined ? { environment: facts.data.environment } : {})
  });
  if (!context.success) throw new CorrelationError("invalid_context", issuesOf(context.error));
  return context.data;
}

/** `traceparent` (W3C, versjon 00) for konteksten, med dens flagg (standard `01`). */
export function correlationToTraceparent(ctx: Pick<CorrelationContext, "trace_id" | "span_id" | "trace_flags">): string {
  return formatTraceparent({ trace_id: ctx.trace_id, span_id: ctx.span_id, flags: ctx.trace_flags });
}
