/**
 * WP-MC2 (HF3 MC-2, D-497): REN logikk (ingen I/O) for organisasjonsprofilen, medlemskap v2 og org-livssyklusen. «Organisasjon» er i Jarvis en TENANT (org ≡ tenant, D-21/PC-3): `organizations` er en 1:1-profil mot
 * `tenants`, medlemskap er den utvidede `person_tenants`, og ingen ny `org_id`-kolonne finnes. Alt her er DORMANT bak flagget `JARVIS_MC_MEMBERSHIP_V2` (eksakt `true`); AV = dagens oppførsel.
 *
 * Databasen speiler listene under (CHECK-begrensninger og triggere i migrasjon 160); testen `modules/core/test/wpmc2-schema.test.ts` holder TS og SQL i takt, så en endring ett sted uten det andre gir rødt.
 *
 * Fail closed overalt: en ukjent tilstand, rolle eller verdi gir aldri mer tilgang enn en kjent, og ugyldig input gir en avvisningskode - aldri en stille korreksjon.
 */
import { z } from "zod";
import { guardSwitchState, type GuardSwitchSpec } from "./guard-switch.ts";

/** Flagget som slår på alt MC-2 gjør ved kjøring. Kun den EKSAKTE verdien `true` (ingen trim, ingen store bokstaver) slår på, `false`, tom og usatt er AV (identisk med main), og ALT annet stopper oppstarten (WP-SECFIX8). */
export const MC_MEMBERSHIP_V2_ENV = "JARVIS_MC_MEMBERSHIP_V2";

export const MC_MEMBERSHIP_V2_SWITCH: GuardSwitchSpec = Object.freeze({ name: MC_MEMBERSHIP_V2_ENV, on: Object.freeze(["true"]), off: Object.freeze(["false"]), fallback: "off" as const });

/** Ren predikat (`invalid` er `false`): oppstartsinngangene nekter en ugyldig verdi med `assertGuardSwitches`, så en kjørende prosess har aldri en. */
export function membershipV2Enabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return guardSwitchState(env, MC_MEMBERSHIP_V2_SWITCH) === "on";
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Org-livssyklus (HF3 §13.4)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const ORG_LIFECYCLE_STATES = ["active", "suspended", "offboarding", "archived", "delete_pending", "deleted"] as const;
export type OrgLifecycleState = (typeof ORG_LIFECYCLE_STATES)[number];
export const OrgLifecycleStateSchema = z.enum(ORG_LIFECYCLE_STATES);

/**
 * Lovlige overganger. `deleted` er terminal; ingen selv-overgang finnes. Veien ut av `active` går via `suspended` eller `offboarding`; en organisasjon arkiveres kun etter `offboarding`, og slettes kun etter `archived` ->
 * `delete_pending` (karens). `offboarding`/`archived` kan rulles tilbake til `suspended` (skriving forblir nektet til eieren eksplisitt gjenåpner), aldri direkte til `active`.
 */
const TRANSITIONS: Readonly<Record<OrgLifecycleState, readonly OrgLifecycleState[]>> = {
  active: ["suspended", "offboarding"],
  suspended: ["active", "offboarding"],
  offboarding: ["suspended", "archived"],
  archived: ["suspended", "delete_pending"],
  delete_pending: ["archived", "deleted"],
  deleted: []
};

/** `fra>til`-parene (samme tekst som CHECK-/trigger-listene i migrasjon 160). */
export const ORG_LIFECYCLE_PAIRS: readonly string[] = Object.freeze(ORG_LIFECYCLE_STATES.flatMap((from) => TRANSITIONS[from].map((to) => `${from}>${to}`)));
const LIFECYCLE_PAIR_SET: ReadonlySet<string> = new Set(ORG_LIFECYCLE_PAIRS);

export function isOrgLifecycleState(value: unknown): value is OrgLifecycleState {
  return typeof value === "string" && (ORG_LIFECYCLE_STATES as readonly string[]).includes(value);
}

export function orgLifecycleTransitionAllowed(from: string, to: string): boolean {
  return typeof from === "string" && typeof to === "string" && LIFECYCLE_PAIR_SET.has(`${from}>${to}`);
}

export interface OrgLifecycleCapabilities {
  /** Kan noen få en sesjon i organisasjonen (normal runtime)? */
  readonly sessions_allowed: boolean;
  /** Kan Jarvis handle med skrivende verktøy (klasse B-D) på vegne av organisasjonen? */
  readonly writes_allowed: boolean;
}

/** HF3 §13.4 «Normal runtime»: suspended = skriving nektet; offboarding = begrenset (ingen skriving); archived/delete_pending/deleted = ingen runtime. */
const CAPABILITIES: Readonly<Record<OrgLifecycleState, OrgLifecycleCapabilities>> = {
  active: Object.freeze({ sessions_allowed: true, writes_allowed: true }),
  suspended: Object.freeze({ sessions_allowed: true, writes_allowed: false }),
  offboarding: Object.freeze({ sessions_allowed: true, writes_allowed: false }),
  archived: Object.freeze({ sessions_allowed: false, writes_allowed: false }),
  delete_pending: Object.freeze({ sessions_allowed: false, writes_allowed: false }),
  deleted: Object.freeze({ sessions_allowed: false, writes_allowed: false })
};
const NO_CAPABILITIES: OrgLifecycleCapabilities = Object.freeze({ sessions_allowed: false, writes_allowed: false });

/** En ukjent tilstand har INGEN kapabiliteter (fail closed): den feiltolkes aldri som `active`. */
export function orgLifecycleCapabilities(state: string): OrgLifecycleCapabilities {
  return isOrgLifecycleState(state) ? CAPABILITIES[state] : NO_CAPABILITIES;
}

/** Fakta en overgang kan kreve. Hvert er en ATTESTASJON fra den som utfører overgangen (eieren), lagret i hendelsesraden; de kobles til de ekte delsystemene (connections, eksport, erasure) i senere pakker. */
export const ORG_LIFECYCLE_FACTS = ["owner_confirmed", "connections_revoked", "export_handled", "retention_evaluated", "legal_hold_clear", "cooling_off_elapsed"] as const;
export type OrgLifecycleFact = (typeof ORG_LIFECYCLE_FACTS)[number];
export type OrgLifecycleFacts = Partial<Record<OrgLifecycleFact, boolean>>;

export interface OrgLifecycleRequirement {
  readonly facts: readonly OrgLifecycleFact[];
  /** Overgangen krever en evidensreferanse (id, aldri innhold), f.eks. kvitteringen fra slettingen. */
  readonly evidence_ref: boolean;
}

/** HF3 §13.4 «Krav»-kolonnen. Overganger som ikke står her krever kun en årsak. */
export const ORG_LIFECYCLE_REQUIREMENTS: Readonly<Record<string, OrgLifecycleRequirement>> = Object.freeze({
  "active>offboarding": Object.freeze({ facts: Object.freeze(["owner_confirmed"] as const), evidence_ref: false }),
  "suspended>offboarding": Object.freeze({ facts: Object.freeze(["owner_confirmed"] as const), evidence_ref: false }),
  "offboarding>archived": Object.freeze({ facts: Object.freeze(["connections_revoked", "export_handled", "retention_evaluated"] as const), evidence_ref: false }),
  "archived>delete_pending": Object.freeze({ facts: Object.freeze(["owner_confirmed", "legal_hold_clear", "retention_evaluated"] as const), evidence_ref: false }),
  "delete_pending>deleted": Object.freeze({ facts: Object.freeze(["owner_confirmed", "cooling_off_elapsed", "legal_hold_clear", "retention_evaluated"] as const), evidence_ref: true })
});

export type OrgLifecycleDenialCode =
  | "unknown_state"
  | "same_state"
  | "illegal_transition"
  | "reason_required"
  | "reason_invalid"
  | "facts_missing"
  | "evidence_ref_required"
  | "evidence_ref_invalid";

export type OrgLifecycleDecision =
  | {
      readonly ok: true;
      readonly from: OrgLifecycleState;
      readonly to: OrgLifecycleState;
      /** Årsaken, trimmet. */
      readonly reason: string;
      readonly evidence_ref?: string;
      /** Faktaene overgangen krevde (alle bekreftet). */
      readonly required_facts: readonly OrgLifecycleFact[];
      readonly capabilities_after: OrgLifecycleCapabilities;
    }
  | { readonly ok: false; readonly code: OrgLifecycleDenialCode; readonly missing_facts?: readonly OrgLifecycleFact[] };

export const ORG_REASON_MAX = 500;
export const ORG_EVIDENCE_REF_MAX = 200;
// Fiks-runde 1 (F4): C0 (U+0000-001F), DEL og C1 (U+007F-009F) - samme sett som databasens `[[:cntrl:]]` i `organizations_legal_name_ck` (tidligere manglet C1, så U+0085 passerte her men ga en rå CHECK-feil i databasen).
// eslint-disable-next-line no-control-regex
const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f<>]/;
const EVIDENCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/** `ok` med den trimmede teksten, eller koden for hvorfor ikke. Felles for årsaker på livssyklus- og medlemskapsendringer. */
export function normalizeOrgReason(raw: unknown): { ok: true; reason: string } | { ok: false; code: "reason_required" | "reason_invalid" } {
  if (typeof raw !== "string") return { ok: false, code: "reason_required" };
  const reason = raw.trim();
  if (reason.length === 0) return { ok: false, code: "reason_required" };
  if (reason.length > ORG_REASON_MAX || FORBIDDEN_TEXT.test(reason)) return { ok: false, code: "reason_invalid" };
  return { ok: true, reason };
}

function normalizeEvidenceRef(raw: unknown): { state: "absent" } | { state: "invalid" } | { state: "ok"; value: string } {
  if (raw === undefined || raw === null) return { state: "absent" };
  if (typeof raw !== "string") return { state: "invalid" };
  const value = raw.trim();
  if (value.length === 0) return { state: "absent" };
  if (value.length > ORG_EVIDENCE_REF_MAX || !EVIDENCE_REF_PATTERN.test(value)) return { state: "invalid" };
  return { state: "ok", value };
}

/**
 * Avgjør en livssyklus-overgang. Rekkefølgen er fast: ukjent tilstand, selv-overgang, ulovlig par, årsak, fakta, evidens - slik at en kaller alltid får den FØRSTE grunnen (og en ulovlig overgang aldri avslører hvilke fakta den ville krevd).
 * Ren funksjon: tjenesten (`OrgLifecycleService`) og databasevaktene bruker nøyaktig de samme parene og kravene.
 */
export function evaluateOrgLifecycleTransition(input: { from: string; to: string; reason?: unknown; facts?: unknown; evidence_ref?: unknown }): OrgLifecycleDecision {
  const { from, to } = input;
  if (!isOrgLifecycleState(from) || !isOrgLifecycleState(to)) return { ok: false, code: "unknown_state" };
  if (from === to) return { ok: false, code: "same_state" };
  if (!orgLifecycleTransitionAllowed(from, to)) return { ok: false, code: "illegal_transition" };
  const reason = normalizeOrgReason(input.reason);
  if (!reason.ok) return { ok: false, code: reason.code };
  const requirement = ORG_LIFECYCLE_REQUIREMENTS[`${from}>${to}`];
  const requiredFacts: readonly OrgLifecycleFact[] = requirement?.facts ?? [];
  const facts = typeof input.facts === "object" && input.facts !== null && !Array.isArray(input.facts) ? (input.facts as Record<string, unknown>) : {};
  const missing = requiredFacts.filter((fact) => !(Object.hasOwn(facts, fact) && facts[fact] === true));
  if (missing.length > 0) return { ok: false, code: "facts_missing", missing_facts: missing };
  const evidence = normalizeEvidenceRef(input.evidence_ref);
  if (evidence.state === "invalid") return { ok: false, code: "evidence_ref_invalid" };
  if (evidence.state === "absent" && requirement?.evidence_ref === true) return { ok: false, code: "evidence_ref_required" };
  return {
    ok: true,
    from,
    to,
    reason: reason.reason,
    ...(evidence.state === "ok" ? { evidence_ref: evidence.value } : {}),
    required_facts: requiredFacts,
    capabilities_after: orgLifecycleCapabilities(to)
  };
}

/** HF3 §13.4 `delete_pending`: karens (cooling-off) før sletting. Standard 30 dager; en kortere verdi enn minimum (7) godtas aldri; en ugyldig verdi gir standarden. Antakelse (A-forslag): jus har ikke vurdert fristen. */
export const DEFAULT_ORG_COOLING_OFF_DAYS = 30;
export const MIN_ORG_COOLING_OFF_DAYS = 7;
const DAY_MS = 86_400_000;

export function orgCoolingOffElapsed(enteredDeletePendingAt: Date, now: Date, days: number = DEFAULT_ORG_COOLING_OFF_DAYS): boolean {
  const entered = enteredDeletePendingAt.getTime();
  const current = now.getTime();
  if (!Number.isFinite(entered) || !Number.isFinite(current)) return false;
  const effectiveDays = Number.isFinite(days) ? Math.max(MIN_ORG_COOLING_OFF_DAYS, days) : DEFAULT_ORG_COOLING_OFF_DAYS;
  return current - entered >= effectiveDays * DAY_MS;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Medlemskap v2 (HF3 §3.1, §17.1): status, gyldighet, roller, grenser
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const MEMBERSHIP_STATUSES = ["invited", "active", "suspended", "revoked"] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];
export const MembershipStatusSchema = z.enum(MEMBERSHIP_STATUSES);

/**
 * `revoked` beholder raden (historikk, FK-ene fra tjue andre tabeller, og epoken): en person som kommer tilbake inviteres PÅ NYTT (`revoked -> invited`) og må akseptere (`invited -> active`). Raden slettes aldri, så epoken
 * fortsetter å telle og et gammelt grant kan aldri bli gyldig igjen.
 */
const MEMBERSHIP_TRANSITIONS: Readonly<Record<MembershipStatus, readonly MembershipStatus[]>> = {
  invited: ["active", "revoked"],
  active: ["suspended", "revoked"],
  suspended: ["active", "revoked"],
  revoked: ["invited"]
};

export const MEMBERSHIP_STATUS_PAIRS: readonly string[] = Object.freeze(MEMBERSHIP_STATUSES.flatMap((from) => MEMBERSHIP_TRANSITIONS[from].map((to) => `${from}>${to}`)));
const MEMBERSHIP_PAIR_SET: ReadonlySet<string> = new Set(MEMBERSHIP_STATUS_PAIRS);

export function isMembershipStatus(value: unknown): value is MembershipStatus {
  return typeof value === "string" && (MEMBERSHIP_STATUSES as readonly string[]).includes(value);
}

export function membershipTransitionAllowed(from: string, to: string): boolean {
  return typeof from === "string" && typeof to === "string" && MEMBERSHIP_PAIR_SET.has(`${from}>${to}`);
}

export type MembershipUnusableDetail =
  | "membership_invited"
  | "membership_suspended"
  | "membership_revoked"
  | "membership_unknown_status"
  | "membership_not_started"
  | "membership_expired"
  | "membership_window_invalid"
  | "membership_time_invalid";

export type MembershipUsability = { readonly usable: true } | { readonly usable: false; readonly detail: MembershipUnusableDetail };

const STATUS_DETAIL: Readonly<Record<string, MembershipUnusableDetail>> = { invited: "membership_invited", suspended: "membership_suspended", revoked: "membership_revoked" };

/**
 * Er medlemskapet brukbart NÅ? Kun status `active` innenfor vinduet `valid_from <= nå < valid_to` (NULL = ubegrenset). `valid_to` er EKSKLUSIV. SQL-uttrykket i `IdentityService.checkAuthorizationOn` (flagg PÅ) har nøyaktig samme grenser;
 * en differensialtest kjører begge mot samme matrise.
 */
export function evaluateMembershipUsability(row: { status: string; valid_from: Date | null; valid_to: Date | null }, now: Date): MembershipUsability {
  const current = now.getTime();
  if (!Number.isFinite(current)) return { usable: false, detail: "membership_time_invalid" };
  if (row.status !== "active") return membershipUsabilityFromWindow(row.status, true, true);
  let started = true;
  let notExpired = true;
  if (row.valid_from !== null) {
    const from = row.valid_from.getTime();
    if (!Number.isFinite(from)) return { usable: false, detail: "membership_window_invalid" };
    started = from <= current;
  }
  if (row.valid_to !== null) {
    const to = row.valid_to.getTime();
    if (!Number.isFinite(to)) return { usable: false, detail: "membership_window_invalid" };
    notExpired = to > current;
  }
  return membershipUsabilityFromWindow("active", started, notExpired);
}

/**
 * Selve avgjørelsen når vinduet allerede er vurdert (av databasen, som er klokken i `IdentityService`: `valid_from <= now()` og `valid_to > now()` på transaksjonstid): kun status `active` som både har startet og ikke er utløpt er brukbart.
 * Status vurderes FØRST (en suspendert person får alltid `membership_suspended`, uansett vindu), deretter `not_started`, deretter `expired`.
 */
export function membershipUsabilityFromWindow(status: string, started: boolean, notExpired: boolean): MembershipUsability {
  if (status !== "active") {
    return { usable: false, detail: (typeof status === "string" && Object.hasOwn(STATUS_DETAIL, status) ? STATUS_DETAIL[status] : undefined) ?? "membership_unknown_status" };
  }
  if (!started) return { usable: false, detail: "membership_not_started" };
  if (!notExpired) return { usable: false, detail: "membership_expired" };
  return { usable: true };
}

/**
 * Lukket rollevokabular (HF3 §10.1/D-MC-21). Alle står i datamodellen (CHECK i databasen), men KUN `ORG_ROLES_DAY1_ACTIVE` kan tildeles nå: Owner, Viewer/Auditor og systemrollen. De seks øvrige er modellert og aktiveres
 * (kode, ikke migrasjon) i en senere pakke, når behovet oppstår. INGEN rolle har atferd i MC-2: autoritetsreglene (hva en rolle får lov til) er WP-MC7.
 */
export const ORG_ROLES = ["owner", "viewer_auditor", "system", "admin", "finance", "marketing", "developer", "support", "operator"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
export const OrgRoleSchema = z.enum(ORG_ROLES);
export const ORG_ROLES_DAY1_ACTIVE = ["owner", "viewer_auditor", "system"] as const satisfies readonly OrgRole[];

export type OrgRoleAssignmentDenialCode = "roles_invalid" | "roles_empty" | "role_unknown" | "role_duplicate" | "role_not_activated";

export type OrgRoleAssignment = { readonly ok: true; readonly roles: readonly OrgRole[] } | { readonly ok: false; readonly code: OrgRoleAssignmentDenialCode; readonly role?: string };

const canonicalRoleOrder = (roles: readonly OrgRole[]): OrgRole[] => [...roles].sort((a, b) => ORG_ROLES.indexOf(a) - ORG_ROLES.indexOf(b));

/** Validerer en rolletildeling: ikke-tom liste, kun kjente og Day-1-aktiverte roller, ingen duplikater; resultatet er i vokabularets rekkefølge (så samme sett aldri gir to ulike lagrede verdier). */
export function validateOrgRoleAssignment(input: unknown): OrgRoleAssignment {
  if (!Array.isArray(input) || input.length > ORG_ROLES.length) return { ok: false, code: "roles_invalid" };
  if (input.length === 0) return { ok: false, code: "roles_empty" };
  const seen = new Set<string>();
  for (const entry of input as unknown[]) {
    if (typeof entry !== "string" || !(ORG_ROLES as readonly string[]).includes(entry)) return { ok: false, code: "role_unknown", role: String(entry).slice(0, 40) };
    if (seen.has(entry)) return { ok: false, code: "role_duplicate", role: entry };
    seen.add(entry);
    if (!(ORG_ROLES_DAY1_ACTIVE as readonly string[]).includes(entry)) return { ok: false, code: "role_not_activated", role: entry };
  }
  return { ok: true, roles: canonicalRoleOrder([...seen] as OrgRole[]) };
}

/**
 * De effektive typede rollene til en medlemskapsrad. Typede roller (`org_roles`) vinner når listen er ikke-tom (verdier utenfor vokabularet filtreres bort, aldri gjettes). Er listen tom/NULL (rader fra før MC-2 eller opprettet av
 * eldre kode) gjelder KUN den eldre fritekst-rollen `owner` (som alltid har vært eier-rollen) som `[owner]`; alle andre eldre verdier (`member`, `delegate`, ...) gir INGEN typet rolle (minste privilegium).
 */
export function effectiveOrgRoles(row: { role: string; org_roles: readonly string[] | null }): readonly OrgRole[] {
  const typed = row.org_roles ?? [];
  if (typed.length > 0) return canonicalRoleOrder([...new Set(typed.filter((r): r is OrgRole => (ORG_ROLES as readonly string[]).includes(r)))]);
  return row.role === "owner" ? ["owner"] : [];
}

/**
 * Grenser per medlemskap (HF3 §17.1 `limits`): MODELLERT, men ikke håndhevet i MC-2 (godkjenningsgrensene bruker WP-MC7/MC10). Beløp i minste valutaenhet og valuta kommer alltid sammen; ukjente nøkler avvises (strengt).
 */
export const MembershipLimitsSchema = z
  .object({
    approval_limit_minor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    approval_currency: z.string().regex(/^[A-Z]{3}$/).optional()
  })
  .strict()
  .refine((v) => (v.approval_limit_minor === undefined) === (v.approval_currency === undefined), { message: "approval_limit_minor og approval_currency kommer sammen" });
export type MembershipLimits = z.infer<typeof MembershipLimitsSchema>;

export function parseMembershipLimits(input: unknown): { ok: true; limits: MembershipLimits } | { ok: false; code: "limits_invalid" } {
  const parsed = MembershipLimitsSchema.safeParse(input);
  return parsed.success ? { ok: true, limits: parsed.data } : { ok: false, code: "limits_invalid" };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Organisasjonsprofil: juridisk identitet, eierskapsrelasjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const ORG_LEGAL_NAME_MAX = 200;
export const ORG_REGISTRATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$/;
export const ORG_JURISDICTION_PATTERN = /^[A-Z]{2}$/;
/** `security_tier` har ingen definerte verdier i planen (D-MC-09 nevner kun at vault-identiteter isoleres etter den): kun et trygt identifikatormønster, verdiene settes av MC-5b. */
export const ORG_SECURITY_TIER_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

export interface OrgLegalIdentity {
  legal_name?: string;
  registration_id?: string;
  jurisdiction?: string;
}

/**
 * Juridisk identitet (alle felt valgfrie): navnet normaliseres (NFC, enkle mellomrom) etter at kontrolltegn og `<` `>` er avvist; registreringsnummeret er et ASCII-mønster og krever jurisdiksjon (et nummer uten land er tvetydig);
 * jurisdiksjon er to store bokstaver. Et enkeltpersonforetak kan identifisere en person: feltene kommer fra eieren og lagres kun i organisasjonsprofilen.
 */
export function parseOrgLegalIdentity(input: unknown): { ok: true; identity: OrgLegalIdentity } | { ok: false; code: "legal_identity_invalid" } {
  const bad = { ok: false, code: "legal_identity_invalid" } as const;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return bad;
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some((k) => k !== "legal_name" && k !== "registration_id" && k !== "jurisdiction")) return bad;
  const identity: OrgLegalIdentity = {};
  if (raw["legal_name"] !== undefined) {
    if (typeof raw["legal_name"] !== "string" || FORBIDDEN_TEXT.test(raw["legal_name"])) return bad;
    const name = raw["legal_name"].normalize("NFC").replace(/\s+/g, " ").trim();
    if (name.length < 1 || name.length > ORG_LEGAL_NAME_MAX) return bad;
    identity.legal_name = name;
  }
  if (raw["jurisdiction"] !== undefined) {
    if (typeof raw["jurisdiction"] !== "string" || !ORG_JURISDICTION_PATTERN.test(raw["jurisdiction"])) return bad;
    identity.jurisdiction = raw["jurisdiction"];
  }
  if (raw["registration_id"] !== undefined) {
    if (typeof raw["registration_id"] !== "string" || identity.jurisdiction === undefined) return bad;
    const id = raw["registration_id"].trim();
    if (!ORG_REGISTRATION_ID_PATTERN.test(id)) return bad;
    identity.registration_id = id;
  }
  return { ok: true, identity };
}

export const ORG_OWNERSHIP_RELATIONS = ["owner_controlled", "external"] as const;
export type OrgOwnershipRelation = (typeof ORG_OWNERSHIP_RELATIONS)[number];

/**
 * `owner_controlled`: en juridisk enhet plattformeieren selv kontrollerer (eieren er suveren der og kan stå i `owner_tenants`). `external`: en uavhengig juridisk enhet der plattformeieren IKKE er suveren (HF3 §16.2) og som
 * aldri kan stå i `owner_tenants`. Relasjonen UTLEDES av hvem som er eier: en ANNEN person enn den som oppretter organisasjonen gir `external`. Sammenligningen er streng (ingen case-folding, en tom streng er ikke «ingen eier»).
 */
export function deriveOrgOwnershipRelation(initiatorPersonId: string, tenantOwnerPersonId: string | undefined): OrgOwnershipRelation {
  return tenantOwnerPersonId === undefined || tenantOwnerPersonId === initiatorPersonId ? "owner_controlled" : "external";
}

export class ExternalTenantInOwnerTenantsError extends Error {
  readonly code = "external_tenant_in_owner_tenants";
  constructor(readonly tenants: readonly string[]) {
    super(
      `external_tenant_in_owner_tenants: ekstern juridisk tenant (${tenants.join(", ")}) står i owner_tenants (JARVIS_TENANT_ID/JARVIS_OWNER_EXTRA_TENANTS). Plattformeieren kan aldri være suveren i en ekstern tenant: fjern den fra JARVIS_OWNER_EXTRA_TENANTS (HF3 §16.2/PC-2).`
    );
    this.name = "ExternalTenantInOwnerTenantsError";
  }
}

/** Tenantene i `owner_tenants` som er ekstern (i `owner_tenants`-rekkefølge, uten duplikater). Id-ene er case-sensitive, som i databasen. */
export function externalOwnerTenantViolations(ownerTenants: readonly string[], externalTenantIds: readonly string[]): string[] {
  const external = new Set(externalTenantIds);
  return [...new Set(ownerTenants)].filter((tenant) => external.has(tenant));
}

/** Kaster `ExternalTenantInOwnerTenantsError` (fail closed, tydelig melding) hvis en ekstern tenant står i `owner_tenants`. */
export function assertNoExternalTenantInOwnerTenants(ownerTenants: readonly string[], externalTenantIds: readonly string[]): void {
  const violations = externalOwnerTenantViolations(ownerTenants, externalTenantIds);
  if (violations.length > 0) throw new ExternalTenantInOwnerTenantsError(violations);
}
