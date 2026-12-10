import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import {
  CAPABILITY_REGISTRY_COMPONENT_ID, CAPABILITY_SLUG_FORMAT, CAPABILITY_STATE_CHANGED_EVENT, CAPABILITY_STATE_CHANGED_SCHEMA_VERSION, CORRELATION_ID_FORMAT, CapabilityActorSchema, CapabilityIdSchema, CapabilityRefSchema,
  CapabilitySha256Schema, CapabilitySourceSchema, CapabilityStateChangedPayloadSchema, CapabilityStateSchema, CapabilityTraceRefSchema, CapabilityVersionSchema, CatalogEntrySchema, CatalogGapSchema, capabilityEventVersion,
  isReservedCapabilityKey, newSpanId, newTraceId, verifyCapabilityChain, type ActivationAuthorityPort, type ActivationBinding, type CapabilityActivationClass, type CapabilityActor,
  type CapabilityCatalogPort, type CapabilityEClass, type CapabilityOrigin, type CapabilityTransitionView, type CatalogEntry, type CatalogGap
} from "@jarvis/contracts";
import { appendEventV2, scanStructuredForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import { CapabilityRegistryError, type RegistryReason } from "./errors.ts";
import { canonicalJson, plainCopy } from "./json.ts";
import { assessEdge, checkApproval, policyRefsFor, PortVerdictSchema, validateEvidence, type Evidence, type PortVerdict } from "./lifecycle.ts";
import { cryptoIds, type CapabilityEventDraft, type CapabilityEventPublisher, type RegistryClock, type RegistryIds } from "./ports.ts";
import { currentClasses, maxE, maxRisk, resolveRegistrationClasses, toolFacts, type RegistrationClasses, type ToolFacts } from "./risk.ts";
import { compareVersions, grandfatheredCapabilityId, hashSpecText, parseSkillSpec, specFromStoredText, specHash, type SkillSpec } from "./skill.ts";
import {
  exportChain, findSkillById, findSkillBySlug, findTransitionByApproval, findTransitionByIdempotencyKey, findVersionHead, hasGrandfathered, inTenant, insertSkill, insertTransition, insertVersion, lockTenant,
  readHead, verifyInDatabase, versionHeads, type VersionHead
} from "./store.ts";

/**
 * WP-EV18 K3/K6/K7/K8: SKRIVE-FLATEN (`@jarvis/capability-registry/writer`): livssykluskoden, registrering, seeding og verifisering. Kun listede kallere kan importere den (importgraf-vakten); `modules/{tool-gateway,policy,core}` importerer
 * aldri pakken. Tjenesten krever `ActivationAuthorityPort`, katalogporten og en injisert `RegistryClock`.
 *
 * ÉN OVERGANG, i denne rekkefølgen (hver kontroll feiler lukket med en stabil DX0-kode): (1) idempotens (samme nøkkel gir samme resultat, aldri en ny rad; en gjentakelse sender hendelsen på nytt, idempotent); (2) skillen og versjonen finnes, og
 * `expected_prev_hash` er versjonens hode (optimistisk samtidighet); (3) den rene vakten `assessEdge` (kant, aktør, klasse), og for APPROVED og ACTIVE på nytt med MAKS(lagret klasse, klassen utledet av katalogen NÅ); (4) godkjenningen (kanter
 * som krever den) verifiseres mot autoriteten UTENFOR databaselåsen, svaret parses STRENGT til en frisk kopi, og HVERT felt sammenlignes på nytt mot det som venter (tenant, skill, versjon, `spec_hash`, måltilstand), med utløp og at
 * godkjenneren er aktøren; ellers valideres beviset (kun refs/enum/hash, skannet for hemmeligheter); (5) i én transaksjon under tenantens advisory-lås: kontrollene gjentas mot databasens egen tilstand (også KLASSEN for APPROVED og ACTIVE, mot katalogen slik den er nå), godkjenningens engangsbruk sjekkes,
 * en eventuell tidligere ACTIVE versjon avvikles FØRST (maks én ACTIVE), raden(e) settes inn (triggeren er siste skanse og setter seq/hash/tid), og `audit_events` skrives i samme transaksjon; (6) ETTER commit sendes
 * `CapabilityStateChanged` som en EventEnvelope v2 via `appendEventV2` (dedupe_key = entry_hash; en feil her endrer ikke overgangen: `transitionsSince` er den autoritative strømmen).
 * Avslåtte overganger og registreringer skrives også til revisjonen (`capability_registry.transition_denied`/`register_denied`, kun faste koder og skannede refs), så et forsøk på å sette ACTIVE eller smugle inn E3 aldri er stille.
 */

/** Sender hendelsen som en EventEnvelope v2 med DX1s idempotente skriver (`appendEventV2`; samme-transaksjon-utboks er DEFERRED): samme `dedupe_key` og samme innhold gir `duplicate`, aldri en dobbel sending. */
export class EventWriterPublisher implements CapabilityEventPublisher {
  constructor(private readonly pool: pg.Pool) {}

  async publish(event: CapabilityEventDraft): Promise<void> {
    const result = await appendEventV2(this.pool, event);
    // Samme nøkkel med ANNET innhold er en konflikt (skal aldri skje: nøkkelen er radens hash); den rapporteres som en feilet utsending, aldri som levert.
    if (result.status === "conflict") throw new CapabilityRegistryError("idempotency_conflict", "event");
  }
}

/** Verdien, men kun hvis hemmelighetsskanneren ikke finner noe i den: ellers en FAST kode (aldri den rå verdien). Brukes for alt en kaller har bestemt som havner i `audit_events`-kolonner eller nyttelast på avslagsstiene. */
const REDACTED = "redacted";
const looksSecret = (value: string): boolean => scanStructuredForSecrets({ v: value }).findings.length > 0;
function auditSafe(value: string): string {
  return looksSecret(value) ? REDACTED : value;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Innganger (strenge: ukjente felt avvises)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Tenant-id (A-L4/B-I6): SAMME alfabet som `tenant_id` i EventEnvelope v2 (`CORRELATION_ID_FORMAT`, 1-128 tegn: bokstaver, tall og `. _ : -`), og aldri en hemmelighetsformet verdi. Avslagsrevisjonen skriver kallerens `tenant_id`,
 * og `audit_events.tenant_id` har ingen fremmednøkkel; en token-formet tenant-id kunne ellers havnet rått i revisjonen, og en id utenfor konvoluttens alfabet ville gitt en overgang der HVER hendelse feiler. Valideringen skjer i `parseInput`,
 * FØR avslagsstiene som reviderer: en ugyldig tenant gir `tenant_invalid` uten noen revisjonsrad (som ellers ville bært verdien).
 */
const Tenant = z.string().regex(CORRELATION_ID_FORMAT).refine((value) => !looksSecret(value));
const common = {
  tenant_id: Tenant,
  actor: CapabilityActorSchema,
  source: CapabilitySourceSchema,
  // `task_id` og `session_id` havner i hendelsen: de må være refs HF6 kan lese (ikke URL, personlig kategori eller rene tall; `wpev18-events.test.ts` pinner pariteten mot CI0).
  task_id: CapabilityTraceRefSchema.optional(),
  session_id: CapabilityTraceRefSchema.optional(),
  idempotency_key: CapabilityRefSchema
};

const RegisterSkillInputSchema = z
  .object({ ...common, slug: z.string().regex(CAPABILITY_SLUG_FORMAT), version: CapabilityVersionSchema.default("1.0.0"), spec: z.unknown(), source_ref: CapabilityRefSchema })
  .strict();
export type RegisterSkillInput = z.input<typeof RegisterSkillInputSchema>;

const RegisterVersionInputSchema = z
  .object({ ...common, ev_capability_id: CapabilityIdSchema, version: CapabilityVersionSchema, spec: z.unknown(), source_ref: CapabilityRefSchema })
  .strict();
export type RegisterVersionInput = z.input<typeof RegisterVersionInputSchema>;

const TransitionInputSchema = z
  .object({
    ...common,
    ev_capability_id: CapabilityIdSchema,
    version: CapabilityVersionSchema,
    to_state: CapabilityStateSchema,
    /** `entry_hash` for versjonens siste overgang slik kalleren leste den (`CapabilityVersionView.head_hash`). Uten samsvar vinner nøyaktig én av to samtidige overganger. */
    expected_prev_hash: CapabilitySha256Schema,
    /** Bevis for kanter som ikke krever godkjenning (se `lifecycle.ts`); aldri for godkjenningskanter. */
    evidence: z.unknown().optional(),
    /** Referansen til godkjenningen hos aktiveringsautoriteten (APPROVED og eierens ACTIVE). */
    approval_ref: CapabilityRefSchema.optional()
  })
  .strict();
export type TransitionInput = z.input<typeof TransitionInputSchema>;

const SeedInputSchema = z
  .object({
    tenant_id: Tenant,
    source: CapabilitySourceSchema,
    task_id: CapabilityTraceRefSchema.optional(),
    session_id: CapabilityTraceRefSchema.optional(),
    catalog_ref: CapabilityRefSchema.default("catalog.baseline"),
    discovery_actor_ref: z.string().regex(/^service:[A-Za-z0-9._-]{1,128}$/).default("service:catalog-sync")
  })
  .strict();
export type SeedBaselineInput = z.input<typeof SeedInputSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Resultater
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface EventReport {
  readonly entry_hash: string;
  readonly published: boolean;
  /** Feilklassen (aldri meldingen) når utsendingen feilet; null ellers. */
  readonly error: string | null;
}

export interface RegisterResult {
  readonly ev_capability_id: string;
  readonly version: string;
  readonly entry: CapabilityTransitionView;
  readonly classes: RegistrationClasses;
  readonly replayed: boolean;
}

export interface TransitionResult {
  readonly entry: CapabilityTransitionView;
  /** Den forrige ACTIVE versjonen som ble avviklet i samme transaksjon (kun ved en ny aktivering), ellers null. */
  readonly superseded: CapabilityTransitionView | null;
  readonly replayed: boolean;
  readonly events: readonly EventReport[];
}

export interface SeedReport {
  readonly tenant_id: string;
  readonly baseline_digest: string;
  readonly entries: number;
  /**
   * Fantes det allerede en seedet (grandfathered) skill i tenanten? Da er baselinen forseglet: nye oppføringer blir DISCOVERED, aldri ACTIVE. «Forseglet» er i kode KUN dette (minst én grandfathered skill finnes; ingen egen markør og ingen signatur):
   * eierens signerte forsegling er DEFERRED (EV18c/EV22), og en første seeding der ingenting kan seedes avvises (`catalog_invalid:no_seedable`) i stedet for å la tenanten stå uforseglet.
   */
  readonly sealed_before: boolean;
  readonly seeded_active: number;
  readonly registered_discovered: number;
  readonly already_present: number;
  /** Oppføringer som ikke kunne registreres (E3 etter forseglingen): synlige, aldri stille. */
  readonly rejected: ReadonlyArray<{ readonly slug: string; readonly reason: RegistryReason }>;
  /** D-41-gap fra connector-manifestene (DEFERRED/PARTIAL): en avledet projeksjon, ikke lagret. */
  readonly capability_gaps: readonly CatalogGap[];
}

export interface ChainReport {
  readonly ok: boolean;
  readonly count: number;
  readonly head: { readonly seq: string; readonly entry_hash: string } | null;
  readonly db_broken_seq: string | null;
  readonly ts_broken_seq: string | null;
  /** Versjoner hvis lagrede tekst ikke er nøyaktig kanonisk eller ikke stemmer med hashen. */
  readonly spec_problems: readonly string[];
}

/** `ChainReport.ok`: de TO uavhengige verifiseringene (databasens funksjon og TypeScript) og spesifikasjonskontrollen må ALLE være rene; hver for seg er nok til å gjøre kjeden «ikke ok». */
export function chainIsIntact(parts: Pick<ChainReport, "db_broken_seq" | "ts_broken_seq" | "spec_problems">): boolean {
  return parts.db_broken_seq === null && parts.ts_broken_seq === null && parts.spec_problems.length === 0;
}

export interface CapabilityLifecycleDeps {
  readonly pool: pg.Pool;
  readonly clock: RegistryClock;
  readonly authority: ActivationAuthorityPort;
  readonly catalog: CapabilityCatalogPort;
  readonly ids?: RegistryIds;
  readonly events?: CapabilityEventPublisher;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Hjelpere
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const issuePath = (error: z.ZodError): string => error.issues[0]?.path.map(String).join(".") || "input";

function parseInput<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    // En ugyldig tenant-id har sin egen lukkede årsak, uten verdien (og uten revisjon: parsingen skjer før noen avslagssti).
    if (parsed.error.issues.some((issue) => issue.path[0] === "tenant_id")) throw new CapabilityRegistryError("tenant_invalid");
    throw new CapabilityRegistryError("spec_invalid", issuePath(parsed.error));
  }
  return parsed.data as z.output<S>;
}

/** Nøkler med registerets egne prefikser (`sup.`, `seed.`, `drift.`) er aldri en kallers: en forhåndsbrukt nøkkel kunne ellers blokkert en aktivering eller avbrutt en seeding varig (A-L1/B-L6). */
function assertCallerKey(key: string): void {
  if (isReservedCapabilityKey(key)) throw new CapabilityRegistryError("key_reserved");
}

/** Nøkkelen en aktivering bruker for avviklingen av forrige ACTIVE: avledet (hashet) så en lang kallernøkkel aldri sprenger lengdegrensen, og i registerets eget prefiksrom (`sup.`) så den aldri kolliderer med en kallers. */
export function supersedeKey(callerKey: string): string {
  return `sup.${createHash("sha256").update(callerKey, "utf8").digest("hex").slice(0, 40)}`;
}

/** En person er `user:`; alt annet (pipeline, seed, læring) er `service:`. En feilmerket aktør er ikke tillatt. */
function assertActorRef(actor: CapabilityActor): void {
  const isPerson = actor.ref.startsWith("user:");
  if ((actor.kind === "owner") !== isPerson) throw new CapabilityRegistryError("actor_not_allowed", "actor_ref");
}

const personOf = (actor: CapabilityActor): string => (actor.ref.startsWith("user:") ? actor.ref.slice("user:".length) : "system");
const keyOf = (ref: { tool_id: string; action: string }): string => `${ref.tool_id}.${ref.action}`;

/** `tool_id.action` for hver verktøyreferanse i en lagret spesifikasjonstekst; tomt når teksten ikke lar seg lese (tukling kan aldri gi en falsk «finnes»). */
function toolRefsOfStoredSpec(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { tool_refs?: unknown };
    if (!Array.isArray(parsed.tool_refs)) return [];
    return parsed.tool_refs.flatMap((ref: unknown) => {
      const r = ref as { tool_id?: unknown; action?: unknown } | null;
      return r !== null && typeof r === "object" && typeof r.tool_id === "string" && typeof r.action === "string" ? [`${r.tool_id}.${r.action}`] : [];
    });
  } catch {
    return [];
  }
}

/** SHA-256 over de sorterte katalogfaktaene (uten `source`): baseline-digesten som seedet evidens bærer. */
export function baselineDigest(entries: readonly CatalogEntry[]): string {
  const stable = [...entries]
    .map((e) => ({ action: e.action, effect: e.effect, network: e.network, risk: e.risk, sensitivity: e.sensitivity, step_up_required: e.step_up_required, tool_id: e.tool_id }))
    .sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  return createHash("sha256").update(canonicalJson(stable), "utf8").digest("hex");
}

interface CreateArgs {
  readonly newSkill: { readonly id: string; readonly slug: string; readonly origin: CapabilityOrigin } | null;
  readonly id: string;
  readonly version: string;
  readonly spec: SkillSpec;
  readonly classes: RegistrationClasses;
  readonly actor: CapabilityActor;
  readonly to: "DISCOVERED" | "ACTIVE";
  readonly evidence: Evidence;
  readonly source: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly idempotency_key: string;
}

/** Hva en replay av en registrering må stemme med (`replayOfRegistration`): samme versjon, aktør og spesifikasjon (hash), og samme skill (slug for en ny skill, id for en ny versjon). */
interface RegistrationExpectation {
  readonly actor: CapabilityActor;
  readonly version: string;
  readonly slug: string | null;
  readonly ev_capability_id: string | null;
  readonly spec_hash: string;
}

export class CapabilityLifecycleService {
  private readonly pool: pg.Pool;
  private readonly clock: RegistryClock;
  private readonly authority: ActivationAuthorityPort;
  private readonly catalog: CapabilityCatalogPort;
  private readonly ids: RegistryIds;
  private readonly publisher: CapabilityEventPublisher;

  constructor(deps: CapabilityLifecycleDeps) {
    this.pool = deps.pool;
    this.clock = deps.clock;
    this.authority = deps.authority;
    this.catalog = deps.catalog;
    this.ids = deps.ids ?? cryptoIds;
    this.publisher = deps.events ?? new EventWriterPublisher(deps.pool);
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Registrering (en ny skill eller en ny versjon: alltid fra DISCOVERED)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Registrerer en NY skill med sin første versjon i DISCOVERED. Klassen utledes fra katalogen; en påstått lavere klasse og E3 avvises. */
  async registerSkill(input: RegisterSkillInput): Promise<RegisterResult> {
    const p = parseInput(RegisterSkillInputSchema, input);
    try {
      return await this.registerSkillChecked(p);
    } catch (error) {
      if (error instanceof CapabilityRegistryError) await this.auditRegisterDenied(p, "register_skill", error);
      throw error;
    }
  }

  private async registerSkillChecked(p: z.output<typeof RegisterSkillInputSchema>): Promise<RegisterResult> {
    assertCallerKey(p.idempotency_key);
    assertActorRef(p.actor);
    const spec = parseSkillSpec(p.spec);
    const expect: RegistrationExpectation = { actor: p.actor, version: p.version, slug: p.slug, ev_capability_id: null, spec_hash: specHash(spec) };
    // (1) replay FØRST, uten lås og uten katalogen (A-L5, som `transition`): en gjentakelse får den LAGREDE raden og klassene tilbake, aldri regnet på nytt mot en katalog som kan ha flyttet seg (og aldri avvist fordi verktøyet er borte).
    const early = await this.earlyRegistrationReplay(p.tenant_id, p.idempotency_key, expect);
    if (early !== null) return early;
    const catalog = await this.catalogByKey();
    const classes = resolveRegistrationClasses(spec, this.factsFrom(catalog, spec));
    const origin: CapabilityOrigin = p.actor.kind === "owner" ? "manual" : "discovered";
    const edge = assessEdge({ from: null, to: "DISCOVERED", actor: p.actor.kind, activation_class: classes.activation_class, origin });
    if (!edge.ok) throw new CapabilityRegistryError(edge.reason);
    const id = this.ids.newCapabilityId();
    return inTenant(this.pool, p.tenant_id, async (client) => {
      await lockTenant(client, p.tenant_id);
      // under låsen igjen: en identisk, samtidig innkalling kan ha committet mellom oppslaget over og låsen
      const replay = await findTransitionByIdempotencyKey(client, p.tenant_id, p.idempotency_key);
      if (replay !== null) return this.replayOfRegistration(client, p.tenant_id, replay, expect);
      // `tool.action` er slug-en til verktøyets EGEN (grandfathered) skill: en annen skill kan ikke ta den, så seeding aldri blokkeres av et navn (A-L5).
      if (catalog.has(p.slug)) throw new CapabilityRegistryError("slug_reserved");
      if ((await findSkillBySlug(client, p.tenant_id, p.slug)) !== null) throw new CapabilityRegistryError("slug_taken");
      const entry = await this.createRows(client, p.tenant_id, {
        newSkill: { id, slug: p.slug, origin }, id, version: p.version, spec, classes, actor: p.actor, to: "DISCOVERED", evidence: { kind: "registration", source_ref: p.source_ref },
        source: p.source, task_id: p.task_id ?? null, session_id: p.session_id ?? null, idempotency_key: p.idempotency_key
      });
      return { ev_capability_id: id, version: p.version, entry, classes, replayed: false };
    });
  }

  /** Registrerer en NY versjon av en eksisterende skill (strengt høyere enn alle eksisterende), alltid fra DISCOVERED: en tidligere versjons tilstand arves aldri. */
  async registerVersion(input: RegisterVersionInput): Promise<RegisterResult> {
    const p = parseInput(RegisterVersionInputSchema, input);
    try {
      return await this.registerVersionChecked(p);
    } catch (error) {
      if (error instanceof CapabilityRegistryError) await this.auditRegisterDenied(p, "register_version", error);
      throw error;
    }
  }

  private async registerVersionChecked(p: z.output<typeof RegisterVersionInputSchema>): Promise<RegisterResult> {
    assertCallerKey(p.idempotency_key);
    assertActorRef(p.actor);
    const spec = parseSkillSpec(p.spec);
    const expect: RegistrationExpectation = { actor: p.actor, version: p.version, slug: null, ev_capability_id: p.ev_capability_id, spec_hash: specHash(spec) };
    // replay FØRST (A-L5): samme regel som for en ny skill
    const early = await this.earlyRegistrationReplay(p.tenant_id, p.idempotency_key, expect);
    if (early !== null) return early;
    const classes = resolveRegistrationClasses(spec, await this.factsFor(spec));
    return inTenant(this.pool, p.tenant_id, async (client) => {
      await lockTenant(client, p.tenant_id);
      const replay = await findTransitionByIdempotencyKey(client, p.tenant_id, p.idempotency_key);
      if (replay !== null) return this.replayOfRegistration(client, p.tenant_id, replay, expect);
      const skill = await findSkillById(client, p.tenant_id, p.ev_capability_id);
      if (skill === null) throw new CapabilityRegistryError("skill_unknown");
      const existing = await versionHeads(client, p.tenant_id, [p.ev_capability_id]);
      if (existing.some((v) => v.version === p.version)) throw new CapabilityRegistryError("version_exists");
      if (existing.some((v) => compareVersions(p.version, v.version) <= 0)) throw new CapabilityRegistryError("version_not_increasing");
      const edge = assessEdge({ from: null, to: "DISCOVERED", actor: p.actor.kind, activation_class: classes.activation_class, origin: skill.origin });
      if (!edge.ok) throw new CapabilityRegistryError(edge.reason);
      const entry = await this.createRows(client, p.tenant_id, {
        newSkill: null, id: p.ev_capability_id, version: p.version, spec, classes, actor: p.actor, to: "DISCOVERED", evidence: { kind: "registration", source_ref: p.source_ref },
        source: p.source, task_id: p.task_id ?? null, session_id: p.session_id ?? null, idempotency_key: p.idempotency_key
      });
      return { ev_capability_id: p.ev_capability_id, version: p.version, entry, classes, replayed: false };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Overgang
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  async transition(input: TransitionInput): Promise<TransitionResult> {
    const p = parseInput(TransitionInputSchema, input);
    try {
      return await this.transitionChecked(p);
    } catch (error) {
      if (error instanceof CapabilityRegistryError) await this.auditDenied(p, error);
      throw error;
    }
  }

  private async transitionChecked(p: z.output<typeof TransitionInputSchema>): Promise<TransitionResult> {
    assertCallerKey(p.idempotency_key);
    assertActorRef(p.actor);
    const tenant = p.tenant_id;

    // (1)-(2): idempotens, finnes målet, og er kalleren fersk? (uten lås)
    const early = await inTenant(this.pool, tenant, async (client) => {
      const skill = await findSkillById(client, tenant, p.ev_capability_id);
      const target = await findVersionHead(client, tenant, p.ev_capability_id, p.version);
      // Idempotensnøkkelen leses SIST (READ COMMITTED: hver spørring ser det som er committet så langt): en identisk, samtidig innkalling som committet mellom spørringene gir da replay, aldri en falsk `concurrent_transition`.
      const replay = await findTransitionByIdempotencyKey(client, tenant, p.idempotency_key);
      return { replay, skill, target };
    });
    if (early.replay !== null) return this.replayOfTransition(p, early.replay);
    if (early.skill === null) throw new CapabilityRegistryError("skill_unknown");
    if (early.target === null) throw new CapabilityRegistryError("version_unknown");
    if (early.target.head_hash !== p.expected_prev_hash) throw new CapabilityRegistryError("concurrent_transition");
    const origin = early.skill.origin;

    // (3) den rene vakten: kant, aktør og klasse med den LAGREDE klassen; for APPROVED og ACTIVE så på nytt med maks(lagret, utledet av katalogen NÅ), slik at en klasse som er hevet siden registreringen (verktøyet ble D/slette) krever eierens signatur
    // (B-L2). Et verktøy som er borte fra katalogen ved aktivering er et avslag (`tool_ref_unknown`), aldri en stille bruk av gammel klasse. Dette er en HURTIGAVVISNING utenfor låsen: avgjørelsen tas på nytt under låsen i (5), mot katalogen slik den er DA.
    let edge = assessEdge({ from: early.target.state, to: p.to_state, actor: p.actor.kind, activation_class: early.target.activation_class, origin });
    if (!edge.ok) throw new CapabilityRegistryError(edge.reason);
    if (p.to_state === "APPROVED" || p.to_state === "ACTIVE") {
      const effective = await this.classesForActivation(early.target);
      edge = assessEdge({ from: early.target.state, to: p.to_state, actor: p.actor.kind, activation_class: effective.activation_class, origin });
      if (!edge.ok) throw new CapabilityRegistryError(edge.reason);
    }
    const rule = edge.rule;

    // (4) godkjenning (utenfor databaselåsen) eller bevis
    let evidence: Evidence;
    let approvalRef: string | null = null;
    let expected: ActivationBinding | null = null;
    let verdict: PortVerdict | null = null;
    if (rule.approval) {
      if (p.approval_ref === undefined) throw new CapabilityRegistryError("approval_missing");
      if (p.evidence !== undefined) throw new CapabilityRegistryError("evidence_invalid", "unexpected");
      expected = { tenant_id: tenant, ev_capability_id: p.ev_capability_id, version: p.version, spec_hash: early.target.spec_hash, target_state: p.to_state as "APPROVED" | "ACTIVE" };
      verdict = await this.verifyWithAuthority(p.approval_ref, expected);
      const approval = checkApproval({ verdict, expected, approvalRef: p.approval_ref, actorRef: p.actor.ref, now: this.clock.now() });
      evidence = { kind: "owner_approval", approval_ref: approval.approval_ref, approver_ref: approval.approver_ref, issued_at: approval.issued_at, expires_at: approval.expires_at };
      approvalRef = approval.approval_ref;
    } else {
      if (p.approval_ref !== undefined) throw new CapabilityRegistryError("approval_not_applicable");
      const suite = early.target.eval_suite_id !== null && early.target.eval_suite_digest !== null ? { suite_id: early.target.eval_suite_id, digest: early.target.eval_suite_digest } : null;
      evidence = validateEvidence(rule.evidence, p.evidence, { eval_suite: suite });
    }

    // (5) skriving: én transaksjon under tenantens advisory-lås
    const committed = await inTenant(this.pool, tenant, async (client) => {
      await lockTenant(client, tenant);
      const again = await findTransitionByIdempotencyKey(client, tenant, p.idempotency_key);
      if (again !== null) return { replay: again, entry: null, superseded: null as CapabilityTransitionView | null };
      const target = await findVersionHead(client, tenant, p.ev_capability_id, p.version);
      if (target === null) throw new CapabilityRegistryError("version_unknown");
      // Samme hode betyr samme tilstand: en annen overgang som vant løpet gir et annet hode.
      if (target.head_hash !== p.expected_prev_hash) throw new CapabilityRegistryError("concurrent_transition");
      // (B-L2) KLASSEN avgjør om eieren må signere, og katalogen kan ha flyttet seg mens kallet ventet på låsen eller på godkjenningsoppslaget (TOCTOU): samme avgjørelse PÅ NYTT her, under låsen, mot katalogen slik den er nå (maks av lagret og utledet).
      // Hurtigavvisningen i (3) er kun en optimalisering. Revisjonen bærer den effektive risikoklassen fra denne avgjørelsen (ellers versjonens lagrede).
      let auditRisk: string = target.risk_class;
      if (p.to_state === "APPROVED" || p.to_state === "ACTIVE") {
        const locked = await this.classesForActivation(target);
        const lockedEdge = assessEdge({ from: target.state, to: p.to_state, actor: p.actor.kind, activation_class: locked.activation_class, origin });
        if (!lockedEdge.ok) throw new CapabilityRegistryError(lockedEdge.reason);
        auditRisk = locked.risk_class;
      }
      if (verdict !== null && expected !== null && approvalRef !== null) {
        checkApproval({ verdict, expected, approvalRef, actorRef: p.actor.ref, now: this.clock.now() });
        if ((await findTransitionByApproval(client, tenant, approvalRef)) !== null) throw new CapabilityRegistryError("approval_replayed");
      }
      let superseded: CapabilityTransitionView | null = null;
      if (p.to_state === "ACTIVE") {
        for (const other of (await versionHeads(client, tenant, [p.ev_capability_id])).filter((v) => v.version !== p.version && v.state === "ACTIVE")) {
          superseded = await insertTransition(client, tenant, {
            id: p.ev_capability_id, version: other.version, from: "ACTIVE", to: "DEPRECATED", actor_kind: p.actor.kind, actor_ref: p.actor.ref, source: p.source, task_id: p.task_id ?? null,
            session_id: p.session_id ?? null, approval_ref: null, idempotency_key: supersedeKey(p.idempotency_key), evidence: { kind: "deprecation", reason_code: "superseded", superseded_by: p.version }
          });
          await this.auditTransition(client, tenant, superseded, other.risk_class, p.actor, p.task_id, p.session_id);
        }
      }
      const entry = await insertTransition(client, tenant, {
        id: p.ev_capability_id, version: p.version, from: target.state, to: p.to_state, actor_kind: p.actor.kind, actor_ref: p.actor.ref, source: p.source, task_id: p.task_id ?? null, session_id: p.session_id ?? null,
        approval_ref: approvalRef, idempotency_key: p.idempotency_key, evidence
      });
      await this.auditTransition(client, tenant, entry, auditRisk, p.actor, p.task_id, p.session_id);
      return { replay: null, entry, superseded };
    });
    if (committed.replay !== null) return this.replayOfTransition(p, committed.replay);
    const entry = committed.entry as CapabilityTransitionView;

    // (6) hendelsene, ETTER commit
    const events = await this.publish(tenant, p.actor, p.task_id, p.session_id, [
      ...(committed.superseded !== null ? [{ entry: committed.superseded, evidence: { kind: "deprecation", reason_code: "superseded", superseded_by: p.version } as Evidence, approval_ref: null }] : []),
      { entry, evidence, approval_ref: approvalRef }
    ]);
    return { entry, superseded: committed.superseded, replayed: false, events };
  }

  /**
   * Svaret fra aktiveringsautoriteten er INNDATA fra en annen komponent og er aldri en godkjenning før det er parset STRENGT (B-L1): `ok` er den boolske `true`/`false`, ingen ekstra felt, en komplett godkjenning eller en årsak fra det lukkede ordforrådet.
   * Parsingen gir en FRISK kopi som leses én gang (en getter som endrer verdi, eller et objekt som endres etterpå, har ingen effekt). Et kast, `undefined`, `null` eller feil form er et strukturert avslag (`approval_rejected`) og revideres; portens
   * egen tekst ekkoes aldri.
   */
  private async verifyWithAuthority(approvalRef: string, expected: ActivationBinding): Promise<PortVerdict> {
    let raw: unknown;
    try {
      // Porten får en FROSSET KOPI (B-L1): den kan ikke skrive til bindingen, og registerets egen binding (`expected`, som sammenlignes med svaret) er et annet objekt som porten aldri ser. Bindingen har kun strengfelt, så en grunn frysing er nok.
      raw = await this.authority.verify(approvalRef, Object.freeze({ ...expected }));
    } catch {
      // En port som kaster er ikke en godkjenning (fail-closed); feilens innhold gjengis aldri.
      return { ok: false, reason: "unavailable" };
    }
    try {
      // Først en ren kopi av EGNE dataegenskaper (en getter leses én gang; arvede felt og `__proto__` følger ikke med), så den strenge parsingen.
      const parsed = PortVerdictSchema.safeParse(plainCopy(raw));
      return parsed.success ? parsed.data : { ok: false, reason: "malformed" };
    } catch {
      // Selv å LESE svaret kan kaste (en getter som kaster): samme avslag.
      return { ok: false, reason: "malformed" };
    }
  }

  /** Klassene en overgang til APPROVED eller ACTIVE gjelder: maks(lagret, utledet av katalogen NÅ). Kaster `tool_ref_unknown` når et verktøy er borte, og feiler lukket (`spec_invalid`/`spec_hash_mismatch`) når den lagrede spesifikasjonen ikke lar seg lese. */
  private async classesForActivation(target: VersionHead): Promise<{ risk_class: VersionHead["risk_class"]; activation_class: CapabilityActivationClass }> {
    const spec = specFromStoredText(target.spec);
    const now = currentClasses(spec, await this.factsFor(spec));
    return {
      risk_class: maxRisk(target.risk_class, now.risk_class),
      activation_class: maxE<CapabilityEClass>(target.activation_class, now.activation_class) as CapabilityActivationClass
    };
  }

  /**
   * En replay er lov kun for SAMME overgang: samme skill, versjon, måltilstand, aktør og (når oppgitt) samme godkjenning. Beviset sammenlignes ikke (det kan være en ny kjøring-ref ved en retry). Hendelsen kan ha gått tapt første gang
   * (utboksen feilet etter commit): en gjentakelse sender den (og avviklingen av forrige ACTIVE, hvis det var en) på nytt, IDEMPOTENT (`dedupe_key` = `entry_hash` og samme innhold gir `duplicate`), så reparasjonsstien er å kalle på nytt med samme nøkkel (B-L8).
   */
  private async replayOfTransition(p: z.output<typeof TransitionInputSchema>, existing: CapabilityTransitionView): Promise<TransitionResult> {
    const same =
      existing.ev_capability_id === p.ev_capability_id && existing.version === p.version && existing.to_state === p.to_state && existing.actor_kind === p.actor.kind && existing.actor_ref === p.actor.ref &&
      (p.approval_ref === undefined || existing.approval_ref === p.approval_ref);
    if (!same) throw new CapabilityRegistryError("idempotency_conflict");
    const superseded = await inTenant(this.pool, p.tenant_id, (client) => findTransitionByIdempotencyKey(client, p.tenant_id, supersedeKey(p.idempotency_key)));
    const task = existing.task_id ?? undefined;
    const session = existing.session_id ?? undefined;
    const events = await this.publish(p.tenant_id, p.actor, task, session, [
      ...(superseded !== null ? [{ entry: superseded, evidence: superseded.evidence as unknown as Evidence, approval_ref: superseded.approval_ref }] : []),
      { entry: existing, evidence: existing.evidence as unknown as Evidence, approval_ref: existing.approval_ref }
    ]);
    return { entry: existing, superseded, replayed: true, events };
  }

  /**
   * En replay av en registrering er lov kun for SAMME registrering: samme versjon, aktør, spesifikasjon (hash) og skill (slug for en ny skill, id for en ny versjon). Klassene som returneres er de LAGREDE (aldri regnet på nytt mot en
   * katalog som kan ha flyttet seg siden).
   */
  private async replayOfRegistration(client: pg.PoolClient, tenant: string, existing: CapabilityTransitionView, expect: RegistrationExpectation): Promise<RegisterResult> {
    const skill = await findSkillById(client, tenant, existing.ev_capability_id);
    const stored = await findVersionHead(client, tenant, existing.ev_capability_id, existing.version);
    const same =
      stored !== null && existing.from_state === null && existing.to_state === "DISCOVERED" && existing.version === expect.version && existing.actor_kind === expect.actor.kind && existing.actor_ref === expect.actor.ref &&
      existing.spec_hash === expect.spec_hash && (expect.slug === null || skill?.slug === expect.slug) && (expect.ev_capability_id === null || existing.ev_capability_id === expect.ev_capability_id);
    if (!same || stored === null) throw new CapabilityRegistryError("idempotency_conflict");
    return {
      ev_capability_id: existing.ev_capability_id, version: existing.version, entry: existing, classes: { risk_class: stored.risk_class, activation_class: stored.activation_class }, replayed: true
    };
  }

  /** Replay-oppslaget for en registrering uten lås og uten katalogen (A-L5): `null` når nøkkelen ikke er brukt; ellers den lagrede registreringen, eller `idempotency_conflict` når nøkkelen tilhører en annen registrering. */
  private earlyRegistrationReplay(tenant: string, idempotencyKey: string, expect: RegistrationExpectation): Promise<RegisterResult | null> {
    return inTenant(this.pool, tenant, async (client) => {
      const replay = await findTransitionByIdempotencyKey(client, tenant, idempotencyKey);
      return replay === null ? null : this.replayOfRegistration(client, tenant, replay, expect);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Seeding av eksisterende verktøy (grandfathered) og nye katalogoppføringer
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Seeder baselinen for en tenant fra katalogen (DATA fra verktøyregisteret, `ToolManifestEntry`, `CONNECTOR_REGISTRY` og SDK-manifestene; modulen importerer ingen av dem). ÉN skill per `(tool_id, action)`: den første seedingen gir
   * `grandfathered` skills i ACTIVE med baseline-digesten som bevis (aktør `system_seed`, én gang per skill; E3-verktøy lagres frosset). Idempotent: en oppføring som allerede finnes røres ikke (samme digest gir ingen rader).
   * Etter at baselinen er forseglet (tenanten har minst én grandfathered skill; det er hele betydningen i kode) blir NYE oppføringer registrert som DISCOVERED (aldri ACTIVE; E3 avvises og rapporteres). En første seeding der INGENTING kan seedes
   * (alt avvist) gir `catalog_invalid:no_seedable` og ingen rader. D-41-gap fra manifestene rapporteres i `capability_gaps` (avledet, ikke lagret). Katalogporten leses som inndata: et kast gir `catalog_unavailable`.
   */
  async seedBaseline(input: SeedBaselineInput): Promise<SeedReport> {
    const p = parseInput(SeedInputSchema, input);
    const entries = this.validCatalog(await this.listEntries());
    if (entries.length === 0) throw new CapabilityRegistryError("catalog_empty");
    const gaps = this.validGaps(await this.listGaps());
    const digest = baselineDigest(entries);
    const short = digest.slice(0, 16);
    const sorted = [...entries].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
    const seedActor: CapabilityActor = { kind: "system_seed", ref: "service:capability-seed" };
    const discoveryActor: CapabilityActor = { kind: "discovery", ref: p.discovery_actor_ref };
    return inTenant(this.pool, p.tenant_id, async (client) => {
      await lockTenant(client, p.tenant_id);
      const sealedBefore = await hasGrandfathered(client, p.tenant_id);
      // Dedupe på VERKTØYREFERANSEN, ikke på navnet (A-L5): skillen med slug `tool.action` er verktøyets egen hvis en av versjonenes spesifikasjon peker på nøyaktig det verktøyet. En annen skill som har tatt navnet er en synlig konflikt
      // (`slug_taken` i `rejected`), aldri «finnes fra før».
      const refsBySkill = new Map<string, Set<string>>();
      for (const head of await versionHeads(client, p.tenant_id)) {
        const refs = refsBySkill.get(head.ev_capability_id) ?? new Set<string>();
        for (const ref of toolRefsOfStoredSpec(head.spec)) refs.add(ref);
        refsBySkill.set(head.ev_capability_id, refs);
      }
      let seeded = 0;
      let discovered = 0;
      let present = 0;
      const rejected: Array<{ slug: string; reason: RegistryReason }> = [];
      for (const entry of sorted) {
        const slug = keyOf(entry);
        const existing = await findSkillBySlug(client, p.tenant_id, slug);
        if (existing !== null) {
          if (refsBySkill.get(existing.ev_capability_id)?.has(slug) === true) present += 1;
          else rejected.push({ slug, reason: "slug_taken" });
          continue;
        }
        const spec = parseSkillSpec({ tool_refs: [{ tool_id: entry.tool_id, action: entry.action }] });
        const facts: ToolFacts = toolFacts(entry);
        // E3 (authority/credentials) seedes ALDRI som ACTIVE, uansett om dette er tenantens første seeding eller ikke (B-M2/A-L5): det rapporteres synlig i `rejected`. En frosset baseline venter på eierens signerte forsegling (DEFERRED).
        let classes: RegistrationClasses;
        try {
          classes = resolveRegistrationClasses(spec, [facts]);
        } catch (error) {
          if (error instanceof CapabilityRegistryError) {
            rejected.push({ slug, reason: error.reason });
            continue;
          }
          throw error;
        }
        if (!sealedBefore) {
          const id = grandfatheredCapabilityId(slug);
          await this.createRows(client, p.tenant_id, {
            newSkill: { id, slug, origin: "grandfathered" }, id, version: "1.0.0", spec, classes, actor: seedActor, to: "ACTIVE",
            evidence: { kind: "baseline", baseline_digest: digest, catalog_ref: p.catalog_ref }, source: p.source, task_id: p.task_id ?? null, session_id: p.session_id ?? null,
            idempotency_key: `seed.${short}.${id.slice(4, 16)}`
          });
          seeded += 1;
          continue;
        }
        const id = this.ids.newCapabilityId();
        await this.createRows(client, p.tenant_id, {
          newSkill: { id, slug, origin: "discovered" }, id, version: "1.0.0", spec, classes, actor: discoveryActor, to: "DISCOVERED", evidence: { kind: "registration", source_ref: p.catalog_ref },
          source: p.source, task_id: p.task_id ?? null, session_id: p.session_id ?? null, idempotency_key: `seed.${short}.${hashSpecText(slug).slice(0, 12)}`
        });
        discovered += 1;
      }
      // B-L4: «forseglet» betyr i kode KUN at tenanten har minst én grandfathered skill (`hasGrandfathered`). En første seeding der ingenting kan seedes (alt avvist, for eksempel en katalog med kun E3-verktøy) ville latt tenanten stå uforseglet, og
      // en senere seeding med en ANNEN katalog ville da seedet ACTIVE uten at noen har signert. Avvises i stedet, uten rader (ingenting er skrevet ennå). Eierens signerte forsegling er DEFERRED (EV18c/EV22).
      if (!sealedBefore && seeded === 0) throw new CapabilityRegistryError("catalog_invalid", "no_seedable");
      return { tenant_id: p.tenant_id, baseline_digest: digest, entries: entries.length, sealed_before: sealedBefore, seeded_active: seeded, registered_discovered: discovered, already_present: present, rejected, capability_gaps: gaps };
    });
  }

  private validCatalog(raw: readonly CatalogEntry[]): CatalogEntry[] {
    const seen = new Set<string>();
    const out: CatalogEntry[] = [];
    for (const item of raw) {
      const parsed = CatalogEntrySchema.safeParse(item);
      if (!parsed.success) throw new CapabilityRegistryError("catalog_invalid", issuePath(parsed.error));
      const key = keyOf(parsed.data);
      if (seen.has(key) || !CAPABILITY_SLUG_FORMAT.test(key)) throw new CapabilityRegistryError("catalog_invalid", seen.has(key) ? "duplicate" : "slug");
      seen.add(key);
      out.push(parsed.data);
    }
    return out;
  }

  private validGaps(raw: readonly CatalogGap[]): CatalogGap[] {
    return raw.map((g) => {
      const parsed = CatalogGapSchema.safeParse(g);
      if (!parsed.success) throw new CapabilityRegistryError("catalog_invalid", "gaps");
      return parsed.data;
    });
  }

  /**
   * Leser fra katalogporten (en annen komponent, så INNDATA; B-I2): et kast, et avvist løfte eller et svar som ikke lar seg lese gir en LUKKET `catalog_unavailable` (aldri portens egen tekst; fail-closed), og ingenting er endret.
   * En avslått registrering eller overgang revideres som alle andre avslag.
   */
  private async fromCatalog<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch {
      throw new CapabilityRegistryError("catalog_unavailable");
    }
  }

  /** Hver oppføring leses som en FRISK kopi av egne dataegenskaper INNE i omslaget (`plainCopy`): en getter som kaster, en funksjon eller en for dyp verdi blir `catalog_unavailable`, og resten av koden ser aldri portens egne objekter. */
  private listEntries(): Promise<CatalogEntry[]> {
    return this.fromCatalog(async () => Array.from(await this.catalog.entries(), (entry) => plainCopy(entry) as CatalogEntry));
  }

  private listGaps(): Promise<CatalogGap[]> {
    return this.fromCatalog(async () => Array.from(await this.catalog.gaps(), (gap) => plainCopy(gap) as CatalogGap));
  }

  /**
   * Katalogen slik porten leverer den NÅ, indeksert på `tool_id.action` (alltid hentet på nytt: katalogen kan ha flyttet seg siden registreringen). Et duplikat (samme `tool_id.action` to ganger) gir en rekkefølgeavhengig klasse, så det
   * avvises lukket her også (B-L3), akkurat som seeding gjør (`catalog_invalid:duplicate`, uten verdier). En oppføring som ikke er et objekt er `catalog_invalid:shape`.
   */
  private async catalogByKey(): Promise<Map<string, CatalogEntry>> {
    const byKey = new Map<string, CatalogEntry>();
    for (const entry of await this.listEntries()) {
      if (typeof entry !== "object" || entry === null) throw new CapabilityRegistryError("catalog_invalid", "shape");
      const key = keyOf(entry);
      if (byKey.has(key)) throw new CapabilityRegistryError("catalog_invalid", "duplicate");
      byKey.set(key, entry);
    }
    return byKey;
  }

  /** Katalogfaktaene til hver verktøyreferanse i spesifikasjonen; en ukjent referanse avvises (`tool_ref_unknown`). */
  private factsFrom(byKey: ReadonlyMap<string, CatalogEntry>, spec: SkillSpec): ToolFacts[] {
    return spec.tool_refs.map((ref) => {
      const found = byKey.get(keyOf(ref));
      if (found === undefined) throw new CapabilityRegistryError("tool_ref_unknown", keyOf(ref));
      const parsed = CatalogEntrySchema.safeParse(found);
      if (!parsed.success) throw new CapabilityRegistryError("catalog_invalid", keyOf(ref));
      return toolFacts(parsed.data);
    });
  }

  private async factsFor(spec: SkillSpec): Promise<ToolFacts[]> {
    return this.factsFrom(await this.catalogByKey(), spec);
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Verifisering
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Verifiserer tenantens kjede uavhengig to ganger (databasens funksjon og TypeScript) og at hver versjons lagrede tekst er kanonisk og stemmer med hashen. */
  async verifyChain(tenantId: string): Promise<ChainReport> {
    const tenant = parseInput(z.object({ tenant_id: Tenant }).strict(), { tenant_id: tenantId }).tenant_id;
    return inTenant(this.pool, tenant, async (client) => {
      const rows = await exportChain(client, tenant);
      const ts = verifyCapabilityChain(tenant, rows);
      const db = await verifyInDatabase(client, tenant);
      const problems: string[] = [];
      for (const v of await versionHeads(client, tenant)) {
        try {
          specFromStoredText(v.spec);
          if (hashSpecText(v.spec) !== v.spec_hash) problems.push(`${v.ev_capability_id}@${v.version}`);
        } catch {
          problems.push(`${v.ev_capability_id}@${v.version}`);
        }
      }
      return {
        ok: chainIsIntact({ db_broken_seq: db, ts_broken_seq: ts.broken_seq, spec_problems: problems }), count: rows.length, head: await readHead(client, tenant), db_broken_seq: db, ts_broken_seq: ts.broken_seq, spec_problems: problems
      };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Intern: opprettelse, revisjon og hendelser
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private async createRows(client: pg.PoolClient, tenant: string, a: CreateArgs): Promise<CapabilityTransitionView> {
    if (a.newSkill !== null) await insertSkill(client, tenant, a.newSkill);
    await insertVersion(client, tenant, { id: a.id, version: a.version, spec: a.spec, activation_class: a.classes.activation_class, risk_class: a.classes.risk_class });
    const entry = await insertTransition(client, tenant, {
      id: a.id, version: a.version, from: null, to: a.to, actor_kind: a.actor.kind, actor_ref: a.actor.ref, source: a.source, task_id: a.task_id, session_id: a.session_id, approval_ref: null,
      idempotency_key: a.idempotency_key, evidence: a.evidence
    });
    await this.auditTransition(client, tenant, entry, a.classes.risk_class, a.actor, a.task_id ?? undefined, a.session_id ?? undefined);
    return entry;
  }

  /** `audit_events` i SAMME transaksjon som overgangen (merket person, tenant, kilde, task_id og session_id; payload kun refs/enum/hash). */
  private async auditTransition(client: pg.PoolClient, tenant: string, entry: CapabilityTransitionView, riskClass: string, actor: CapabilityActor, taskId: string | null | undefined, sessionId: string | null | undefined): Promise<void> {
    await writeAudit(
      client,
      { tenant_id: tenant, person_id: personOf(actor), ...(sessionId !== undefined && sessionId !== null ? { session_id: sessionId } : {}) },
      {
        type: "capability_registry.transition",
        decision: "allowed",
        tool_id: "capability_registry",
        action: `${entry.from_state ?? "none"}->${entry.to_state}`,
        capability_class: riskClass,
        ...(taskId !== undefined && taskId !== null ? { task_id: taskId } : {}),
        payload: {
          ev_capability_id: entry.ev_capability_id, version: entry.version, from_state: entry.from_state, to_state: entry.to_state, actor_kind: entry.actor_kind, actor_ref: entry.actor_ref, source: entry.source,
          seq: entry.seq, entry_hash: entry.entry_hash, spec_hash: entry.spec_hash, approval_ref: entry.approval_ref, evidence_kind: entry.evidence.kind
        }
      }
    );
  }

  /**
   * Et avslått forsøk er også revisjonsverdig (best effort, egen transaksjon: en feil her maskerer aldri den opprinnelige feilen). På avslagsstien har ingenting vært gjennom lagringens hemmelighetsvakt, så HVERT felt en kaller har bestemt
   * (`task_id`, `session_id`, person, aktørreferanse, kilde) skannes først og erstattes med en FAST kode ved funn: en token-formet verdi havner aldri rått i en `audit_events`-kolonne (A-L3/B-L4).
   */
  private async auditDenied(p: z.output<typeof TransitionInputSchema>, error: CapabilityRegistryError): Promise<void> {
    try {
      await withTenantTransaction(this.pool, p.tenant_id, (client) =>
        writeAudit(
          client,
          { tenant_id: p.tenant_id, person_id: auditSafe(personOf(p.actor)), ...(p.session_id !== undefined ? { session_id: auditSafe(p.session_id) } : {}) },
          {
            type: "capability_registry.transition_denied",
            decision: "denied",
            reason: error.reason,
            tool_id: "capability_registry",
            action: `->${p.to_state}`,
            ...(p.task_id !== undefined ? { task_id: auditSafe(p.task_id) } : {}),
            payload: { ev_capability_id: p.ev_capability_id, version: p.version, to_state: p.to_state, actor_kind: p.actor.kind, actor_ref: auditSafe(p.actor.ref), source: auditSafe(p.source), error_code: error.code }
          }
        )
      );
    } catch (auditError) {
      console.error(JSON.stringify({ msg: "capability_registry_denial_audit_failed", error: auditError instanceof Error ? auditError.name : "non_error" }));
    }
  }

  /**
   * Et avslått registreringsforsøk (E3 som forsøkes smuglet inn, en senket klasse, et ukjent verktøy, en reservert slug eller nøkkel, ...) er sikkerhetsrelevant og revideres (`capability_registry.register_denied`, B-L5). KUN faste koder og skannede refs:
   * aldri slug, spesifikasjon eller verktøyreferanser (rå verdier fra en kaller).
   */
  private async auditRegisterDenied(
    p: { tenant_id: string; actor: CapabilityActor; source: string; task_id?: string | undefined; session_id?: string | undefined; version: string; ev_capability_id?: string },
    action: "register_skill" | "register_version",
    error: CapabilityRegistryError
  ): Promise<void> {
    try {
      await withTenantTransaction(this.pool, p.tenant_id, (client) =>
        writeAudit(
          client,
          { tenant_id: p.tenant_id, person_id: auditSafe(personOf(p.actor)), ...(p.session_id !== undefined ? { session_id: auditSafe(p.session_id) } : {}) },
          {
            type: "capability_registry.register_denied",
            decision: "denied",
            reason: error.reason,
            tool_id: "capability_registry",
            action,
            ...(p.task_id !== undefined ? { task_id: auditSafe(p.task_id) } : {}),
            payload: {
              version: p.version, actor_kind: p.actor.kind, actor_ref: auditSafe(p.actor.ref), source: auditSafe(p.source), error_code: error.code,
              ...(p.ev_capability_id !== undefined ? { ev_capability_id: p.ev_capability_id } : {})
            }
          }
        )
      );
    } catch (auditError) {
      console.error(JSON.stringify({ msg: "capability_registry_denial_audit_failed", error: auditError instanceof Error ? auditError.name : "non_error" }));
    }
  }

  private async publish(
    tenant: string,
    actor: CapabilityActor,
    taskId: string | undefined,
    sessionId: string | undefined,
    items: ReadonlyArray<{ entry: CapabilityTransitionView; evidence: Evidence; approval_ref: string | null }>
  ): Promise<EventReport[]> {
    const reports: EventReport[] = [];
    for (const item of items) {
      const { entry } = item;
      if (entry.from_state === null) continue;
      try {
        // Versjonen står som `v` + semver i hendelsen (CI0 avviser rene tall med sju sifre eller flere; Q-A), og nyttelasten parses mot kontrakten før den sendes.
        const payload = CapabilityStateChangedPayloadSchema.parse({
          ev_capability_id: entry.ev_capability_id, prior_state: entry.from_state, new_state: entry.to_state, capability_version: capabilityEventVersion(entry.version), policy_refs: policyRefsFor(item.evidence, item.approval_ref)
        });
        const draft: CapabilityEventDraft = {
          event_id: this.ids.newEventId(),
          event_type: CAPABILITY_STATE_CHANGED_EVENT,
          payload_schema_version: CAPABILITY_STATE_CHANGED_SCHEMA_VERSION,
          trace_id: newTraceId(),
          span_id: newSpanId(),
          tenant_id: tenant,
          actor_ref: actor.ref,
          source_system: CAPABILITY_REGISTRY_COMPONENT_ID,
          ...(taskId !== undefined ? { task_id: taskId } : {}),
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
          occurred_at: entry.at,
          payload,
          dedupe_key: entry.entry_hash,
          trust_level: "internal"
        };
        await this.publisher.publish(draft);
        reports.push({ entry_hash: entry.entry_hash, published: true, error: null });
      } catch (error) {
        const name = error instanceof Error ? error.name : "non_error";
        console.error(JSON.stringify({ msg: "capability_registry_event_publish_failed", entry_hash: entry.entry_hash, error: name }));
        reports.push({ entry_hash: entry.entry_hash, published: false, error: name });
      }
    }
    return reports;
  }
}
