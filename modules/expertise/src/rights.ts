import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, assertValidNow, isoToMs } from "./primitives.ts";
import { fitsCeiling, type PackScope, type ScopeCeiling } from "./scope.ts";

/**
 * WP-EX0a (K6, X23, D-EX-09, T10): per-kilde-rettigheter. Lovlig tilgang til en kilde gir ikke automatisk rett til aa lagre, eksportere eller viderefordele den.
 * Fem separate rettigheter (access/retention/derivative/redistribution/export) + lisens-id + utloep. UKJENT betyr aldri «ja»: alt som ikke er eksplisitt `granted` feiler lukket.
 * Alt her er rent: tid kommer inn som `now`, aldri fra en klokke.
 */
export const RIGHT_STATES = Object.freeze(["granted", "denied", "unknown"] as const);
export type RightState = (typeof RIGHT_STATES)[number];

/** Bredeste scope avledet innhold kan deles i. `none` = ingen videre deling enn det smaleste (privat bruk); `unknown` = kan ikke lagres varig. */
export const REDISTRIBUTION_LEVELS = Object.freeze(["unrestricted", "empire", "company", "business_unit", "none", "unknown"] as const);
export type RedistributionLevel = (typeof REDISTRIBUTION_LEVELS)[number];

export const SourceRightsSchema = z
  .object({
    access: z.enum(RIGHT_STATES),
    retention: z.enum(RIGHT_STATES),
    /** Hvor mange dager raatekst kan beholdes etter innhenting (kun naar `retention` er `granted`; `null` = ubegrenset). */
    retention_days: z.number().int().min(1).max(36500).nullable(),
    derivative: z.enum(RIGHT_STATES),
    redistribution: z.enum(REDISTRIBUTION_LEVELS),
    export: z.enum(RIGHT_STATES),
    license_id: IdSchema.nullable(),
    /** Hard utloepsdato for lisensen/kontrakten. Fra og med dette tidspunktet er INGEN bruk tillatt. */
    license_expires_at: IsoDateTimeSchema.nullable(),
    /** Gjennomgangsfrist: etter denne datoen er rettighetene ikke lenger bekreftet; ny varig bruk, deling og eksport feiler lukket (tilgang er uberoert). */
    review_due_at: IsoDateSchema.nullable()
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.retention !== "granted" && r.retention_days !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["retention_days"], message: "retention_days_requires_granted_retention" });
  });
export type SourceRights = z.infer<typeof SourceRightsSchema>;

/** `retention_days` er `null` (ubegrenset) eller et helt tall 1..36500 (som skjemaet); alt annet er ugyldig og behandles fail-closed (delta-review A-E1). */
const validRetentionDays = (value: unknown): value is number | null => value === null || (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 36500);

export const RIGHTS_PURPOSES = Object.freeze(["access", "raw_retention", "durable_storage", "share", "export"] as const);
export type RightsPurpose = (typeof RIGHTS_PURPOSES)[number];

export type RightsReason =
  | "access_denied"
  | "access_unknown"
  | "retention_denied"
  | "retention_unknown"
  | "retention_window_elapsed"
  | "retention_days_invalid"
  | "derivative_denied"
  | "derivative_unknown"
  | "redistribution_unknown"
  | "redistribution_below_target"
  | "export_denied"
  | "export_unknown"
  | "license_expired"
  | "license_review_overdue"
  | "target_scope_required"
  | "retrieved_at_required"
  | "retrieved_at_in_future";

export interface RightsDecision {
  allowed: boolean;
  /** Alle grunner (sortert i fast rekkefoelge) - aldri stille. Tom naar `allowed`. */
  reasons: RightsReason[];
}

export interface RightsContext {
  purpose: RightsPurpose;
  now: Date;
  /** Scopet innholdet skal ligge i/deles med (paakrevd for `share` og `export`). */
  target_scope?: PackScope;
  /** ISO-tidspunktet kilden ble hentet (paakrevd for `raw_retention`). */
  retrieved_at?: string;
}

const REDISTRIBUTION_CEILING: Readonly<Record<RedistributionLevel, ScopeCeiling>> = Object.freeze({
  unrestricted: "global",
  empire: "empire",
  company: "company",
  business_unit: "business_unit",
  none: "private",
  unknown: "none"
} as const);

/** Kun de seks navngitte nivaaene (egne noekler; aldri prototypemedlem som `constructor`). */
function isRedistributionLevel(level: unknown): level is RedistributionLevel {
  return typeof level === "string" && Object.hasOwn(REDISTRIBUTION_CEILING, level);
}

/** Ukjent/ugyldig nivaa gir `none` (kan ikke lagres varig), aldri `undefined` eller et prototypemedlem. */
export function redistributionCeiling(level: RedistributionLevel): ScopeCeiling {
  return isRedistributionLevel(level) ? REDISTRIBUTION_CEILING[level] : "none";
}

/** Utloept fra og med utloepstidspunktet (`<=`). Ugyldig `now` kaster `RangeError("invalid_now")`: NaN er false i hver sammenligning og ville gjort en utloept lisens «gyldig». */
export function isLicenseExpired(rights: SourceRights, now: Date): boolean {
  const nowMs = assertValidNow(now);
  if (rights.license_expires_at === null) return false;
  const at = isoToMs(rights.license_expires_at);
  // Ugyldig dato kan ikke forekomme etter skjemavalidering; dersom den gjoer det er rettigheten ikke bekreftet => regn som utloept (fail-closed).
  return at === null || at <= nowMs;
}

export function isReviewOverdue(rights: SourceRights, now: Date): boolean {
  const nowMs = assertValidNow(now);
  if (rights.review_due_at === null) return false;
  const at = isoToMs(rights.review_due_at);
  return at === null || at <= nowMs;
}

/**
 * Kun eksplisitt `granted` gir ingen grunn. `denied` gir `<felt>_denied`; ALT annet (ogsaa `undefined`, `null`, «Granted», «maybe») gir `<felt>_unknown`: en tilstand utenfor
 * `RIGHT_STATES` er ikke gitt og skal aldri slippe gjennom fordi grunnordet tilfeldigvis ikke finnes i `REASON_ORDER` (A-D1).
 */
function stateReason(field: "access" | "retention" | "derivative" | "export", state: RightState): RightsReason | null {
  if (state === "granted") return null;
  if (state === "denied") return `${field}_denied`;
  return `${field}_unknown`;
}

/** Rekkefoelge paa grunnene (stabil utdata for audit/tester). */
const REASON_ORDER: readonly RightsReason[] = Object.freeze([
  "target_scope_required", "retrieved_at_required", "retrieved_at_in_future", "license_expired", "license_review_overdue", "access_denied", "access_unknown", "retention_denied", "retention_unknown",
  "retention_window_elapsed", "retention_days_invalid", "derivative_denied", "derivative_unknown", "redistribution_unknown", "redistribution_below_target", "export_denied", "export_unknown"
] as const);

/**
 * Er en bruk av kilden tillatt? Fail-closed: kun eksplisitt `granted` slipper gjennom, og en utloept lisens stenger ALT.
 *  - `access`: lese/hente kilden.
 *  - `raw_retention`: beholde raatekst (innen `retention_days` fra innhenting).
 *  - `durable_storage`: lagre avledede claims varig (krever `derivative`; ukjent redistribusjon er ikke nok).
 *  - `share`: som `durable_storage`, og i tillegg maa redistribusjonsgrensen daekke mal-scopet.
 *  - `export`: som `share`, og i tillegg maa `export` vaere `granted`.
 * Ugyldig `now` kaster `RangeError("invalid_now")`; ukjent/manglende `purpose` kaster `RangeError("invalid_purpose")` (uten formaal ville ingen formaalsgren kjort og bare `access` blitt sjekket: «alt tillatt»).
 * En rettighetstilstand utenfor `RIGHT_STATES` (og et redistribusjonsnivaa utenfor `REDISTRIBUTION_LEVELS`) kaster IKKE, men feiler lukket som `<felt>_unknown` / `redistribution_unknown` (A-D1).
 * Retensjonsvinduet har SAMME grensesemantikk som lisensen: fra og med `retrieved_at + retention_days` er raateksten ikke lenger tillatt (`>=`),
 * og en `retrieved_at` etter `now` er ugyldig (`retrieved_at_in_future`; ellers ville en fremtidsdatert innhenting forlenget retensjonen ubegrenset).
 */
export function evaluateSourceRights(rights: SourceRights, ctx: RightsContext): RightsDecision {
  const nowMs = assertValidNow(ctx.now);
  const { purpose } = ctx;
  if (typeof purpose !== "string" || !(RIGHTS_PURPOSES as readonly string[]).includes(purpose)) throw new RangeError("invalid_purpose");
  const reasons = new Set<RightsReason>();
  const add = (r: RightsReason | null): void => {
    if (r !== null) reasons.add(r);
  };
  // Redistribusjon utenfor de navngitte nivaaene (og `unknown`) er ikke bekreftet.
  const redistributionKnown = isRedistributionLevel(rights.redistribution) && rights.redistribution !== "unknown";

  if (isLicenseExpired(rights, ctx.now)) add("license_expired");
  add(stateReason("access", rights.access));

  if (purpose === "raw_retention") {
    add(stateReason("retention", rights.retention));
    if (rights.retention === "granted" && !validRetentionDays(rights.retention_days)) {
      // Delta-review A-E1: `undefined`, `NaN`, `Infinity` og andre ikke-heltall ga `NaN`/`Infinity` i vindusberegningen og dermed «ikke utløpt»: uparset input er fail-closed.
      add("retention_days_invalid");
    } else if (rights.retention === "granted" && rights.retention_days !== null) {
      const retrieved = ctx.retrieved_at === undefined ? null : isoToMs(ctx.retrieved_at);
      if (retrieved === null) add("retrieved_at_required");
      else if (retrieved > nowMs) add("retrieved_at_in_future");
      else if (nowMs >= retrieved + rights.retention_days * 86_400_000) add("retention_window_elapsed");
    }
  }

  if (purpose === "durable_storage" || purpose === "share" || purpose === "export") {
    add(stateReason("derivative", rights.derivative));
    if (!redistributionKnown) add("redistribution_unknown");
    if (isReviewOverdue(rights, ctx.now)) add("license_review_overdue");
  }
  if (purpose === "raw_retention" && isReviewOverdue(rights, ctx.now)) add("license_review_overdue");

  if (purpose === "share" || purpose === "export") {
    if (ctx.target_scope === undefined) add("target_scope_required");
    else if (redistributionKnown && !fitsCeiling(ctx.target_scope, redistributionCeiling(rights.redistribution))) add("redistribution_below_target");
  }
  if (purpose === "export") add(stateReason("export", rights.export));

  const ordered = REASON_ORDER.filter((r) => reasons.has(r));
  return { allowed: ordered.length === 0, reasons: ordered };
}

/**
 * Bredeste scope avledet innhold fra kilden kan ligge i naa. `none` naar kilden ikke kan lagres varig (ukjent/nektet/utloept). Brukes som grense i taint (`Taint.ceilings`).
 * Eksport er IKKE med her (eksport er en egen rettighet, se `exportDenied`).
 */
export function shareCeilingOfRights(rights: SourceRights, now: Date): ScopeCeiling {
  const stored = evaluateSourceRights(rights, { purpose: "durable_storage", now });
  if (!stored.allowed) return "none";
  return redistributionCeiling(rights.redistribution);
}

/** Forbyr kilden menneskelesbar eksport (nektet, ukjent eller utloept)? Fail-closed: kun `granted` og gyldig lisens tillater eksport. Ugyldig `now` kaster alltid (ogsaa naar eksport allerede er nektet). */
export function exportDenied(rights: SourceRights, now: Date): boolean {
  assertValidNow(now);
  return rights.export !== "granted" || isLicenseExpired(rights, now);
}

export type RetentionPolicy = { kind: "denied" } | { kind: "unknown" } | { kind: "unlimited" } | { kind: "until"; at_ms: number } | { kind: "invalid_retrieved_at" };

/** Naar maa raateksten slettes? Ren funksjon av rettigheter og innhentingstidspunkt (selve slettingen er EX4/EX0b). */
export function retentionPolicyOf(rights: SourceRights, retrievedAt: string): RetentionPolicy {
  if (rights.retention === "denied") return { kind: "denied" };
  // Kun eksplisitt `granted` gir ubegrenset/tidsbegrenset retensjon; en tilstand utenfor `RIGHT_STATES` er ukjent (A-D1).
  if (rights.retention !== "granted") return { kind: "unknown" };
  if (!validRetentionDays(rights.retention_days)) return { kind: "unknown" }; // A-E1: ugyldig antall dager er aldri «ubegrenset» eller et NaN-vindu
  if (rights.retention_days === null) return { kind: "unlimited" };
  const retrieved = isoToMs(retrievedAt);
  if (retrieved === null) return { kind: "invalid_retrieved_at" };
  return { kind: "until", at_ms: retrieved + rights.retention_days * 86_400_000 };
}
