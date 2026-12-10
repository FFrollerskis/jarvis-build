import { createHash } from "node:crypto";
import { z } from "zod";
import { APPROVAL_AMOUNT_MAX, APPROVAL_CURRENCY_RE, APPROVAL_V2_MAX_TTL_MS, CrossEntityActionRefSchema, approvalBindingRule } from "./approval-v2.ts";
import { canonicalStringify } from "./canonical.ts";
import type { JsonValue } from "./capability.ts";
import type { ActionRiskClass } from "./device-trust.ts";
import { AuthStrengthSchema, POLICY_VERSION_MAX } from "./identity.ts";
import { ORG_ROLES, ORG_ROLES_DAY1_ACTIVE, OrgRoleSchema, type OrgRole } from "./organization.ts";

/**
 * WP-MC7 (HF3 MC-7, D-497): AUTHORITY V2 - kontrakter og REN logikk (ingen I/O, ingen leverandør, ingen SDK, aldri LLM) for AuthorityResolver, authority-policyene (`authority_policies`), Day-1-rollene, PC-1 og revisjon/signaler.
 * D-64: authority-policyene og approval v2 er `JARVIS_CANONICAL` (Jarvis eier policy, tilstand og håndheving). Alt er DORMANT bak flagget `JARVIS_MC_AUTHORITY_V2` (`off` = main; `observe` beregner og reviderer uten atferdsendring; `enforce`
 * håndhever). v2 er et OVERLEGG: dagens beslutning (SOVEREIGN/SCOPED, mandater, v1-godkjenning) gjelder uendret, og v2 kan kun STRAMME (nekte, kreve en signert v2-godkjenning) - unntatt at en policy eksplisitt kan gi en rolle klasse
 * C-autoritet og si hvem som kan godkjenne klasse D. Fail closed overalt: en ukjent verdi gir aldri mer tillit enn en kjent. Se docs/runbooks/WPMC7_AUTHORITY_V2.md.
 */

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg og konfigurasjon (K9)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** ÉN ny miljøvariabel for hele pakken. Leses ÉN gang per prosess (`apps/api/src/authority-v2-wiring.ts`; api og worker). */
export const MC_AUTHORITY_V2_ENV = "JARVIS_MC_AUTHORITY_V2";

export const AUTHORITY_V2_MODES = ["off", "observe", "enforce"] as const;
export type AuthorityV2Mode = (typeof AUTHORITY_V2_MODES)[number];

/**
 * Modusen fra miljøet. EKSAKT streng (ingen trim, ingen store/små bokstaver): `observe` og `enforce` slår på; usatt og tom streng (compose sender tom streng for en usatt variabel) er `off`. En ukjent verdi gir også `off` HER, men er en
 * OPPSTARTSFEIL: kalleren MÅ først sjekke `authorityV2ConfigProblems` (api og worker nekter å starte; kun koden i meldingen, aldri verdien). En skrivefeil kan dermed aldri ende som en stille `off` eller en stille `enforce`.
 */
export function authorityV2Mode(env: Env = process.env): AuthorityV2Mode {
  const raw = env[MC_AUTHORITY_V2_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

export type AuthorityV2ConfigProblem = "authority_v2_mode_invalid";

/** Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). Meldingene bærer aldri verdien. */
export function authorityV2ConfigProblems(env: Env = process.env): readonly AuthorityV2ConfigProblem[] {
  const raw: unknown = env[MC_AUTHORITY_V2_ENV];
  if (raw === undefined || raw === "" || raw === "off" || raw === "observe" || raw === "enforce") return [];
  return ["authority_v2_mode_invalid"];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Roller (K2, OS8): lukket vokabular = MC-2 (`person_tenants.org_roles`-CHECK)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Det lukkede rollevokabularet: nøyaktig MC-2s (`ORG_ROLES`, speilet av CHECK-en i databasen og av `authority_policies`). Systemrollen er `system`. */
export const AUTHORITY_ROLES = ORG_ROLES;
/** Day-1: AKTIVE roller. De seks øvrige finnes i modellen men har INGEN approval-/klasse C/D-autoritet før en policy eksplisitt gir dem det. */
export const AUTHORITY_ROLES_ACTIVE = ORG_ROLES_DAY1_ACTIVE;
/** Kun-lese-roller: kan aldri godkjenne eller utføre klasse B+ (kun lese/revisjon). Policyen kan ikke gi dem noe (avvises av skjemaet og av databasevakten). */
export const AUTHORITY_READ_ONLY_ROLES = ["viewer_auditor"] as const satisfies readonly OrgRole[];

export function isAuthorityRole(value: unknown): value is OrgRole {
  return typeof value === "string" && (ORG_ROLES as readonly string[]).includes(value);
}

/** Rollene som KAN bære autoritet (alt unntatt kun-lese-rollene). Ukjente verdier filtreres bort (aldri gjettet). */
export function authorityBearingRoles(roles: readonly unknown[]): readonly OrgRole[] {
  const out: OrgRole[] = [];
  for (const role of roles) {
    if (isAuthorityRole(role) && !(AUTHORITY_READ_ONLY_ROLES as readonly string[]).includes(role) && !out.includes(role)) out.push(role);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Sikkerhetsbrytere (fiks-runde 1, B-M2): nødbrytere og selvgjenoppretting har INGEN unntak å tape på i authority v2
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * De åtte kill-switch-handlingene (`<tool_id>:<action>`): sikkerhetsbrytere som MÅ virke også når alt annet er nede (Tool Gateway sin klasse D-pipeline unntar dem: `CLASS_D_EXEMPT_ACTIONS` i `modules/tool-gateway` AVLEDES herfra, så de to listene aldri kan drive fra hverandre).
 * Listen bor i kontraktene fordi policy-modulen ikke kan importere tool-gateway (avhengighetsretningen), og authority v2 må kjenne den.
 */
export const KILL_SWITCH_ACTIONS: readonly string[] = Object.freeze([
  "owner_controls:activate_kill_switch",
  "owner_controls:deactivate_kill_switch",
  "executive:activate_kill_switch",
  "executive:deactivate_kill_switch",
  "executive:enable_finance_kill_switch",
  "executive:disable_finance_kill_switch",
  "finance:enable_kill_switch",
  "finance:disable_kill_switch"
]);

/**
 * Selvgjenopprettingshandlingene (`isSelfRecoveryAction` i `modules/policy`: eierens kontrollpanel under lås, D-166/D-176): lese kontrolltilstanden, deaktivere kill switchen og gjenopprette en tilbakekalt credential. En paritetstest låser at
 * listen er NØYAKTIG det `isSelfRecoveryAction` gir sant for.
 */
export const SELF_RECOVERY_ACTIONS: readonly string[] = Object.freeze([
  "owner_controls:get_control_state",
  "owner_controls:deactivate_kill_switch",
  "owner_controls:restore_credential",
  "executive:get_control_surface_status",
  "executive:deactivate_kill_switch",
  "executive:restore_credential",
  "situations:get_pause_state",
  "finance:get_kill_switch"
]);

/**
 * DIREKTE BREMSERUTER (fiks-runde 2, dB-L2 a): `infra:pause`, `infra:resume` og `infra:degrade` er IKKE registerverktøy (`ToolGateway` kjenner dem ikke); de er direkte policy-ruter i `apps/api/src/server.ts` (`POST /infra/pause|resume|degrade`, klasse B) som kaller
 * `policy.authorize` med akkurat disse (verktøy, handling)-konstantene. Derfor er de en egen, navngitt liste og IKKE en del av paritetstestene mot `CLASS_D_EXEMPT_ACTIONS`/`isSelfRecoveryAction` (som gjelder registerverktøy); en kildevakt i `apps/api/test` låser at de direkte rutene
 * kaller `authorize` med nøyaktig disse. `pause`/`degrade` STRAMMER (infra-modusen går mot stans), `resume` er frigjøringen.
 */
export const DIRECT_ROUTE_BRAKES: readonly string[] = Object.freeze([
  "infra:pause",
  "infra:resume",
  "infra:degrade"
]);

/**
 * CONTAINMENT-FAMILIEN (fiks-runde 2, dB-L2 b): eierens bremser for å begrense Jarvis' egen tilgang og autoritet, med både STRAMMING og FRIGJØRING (som kill switch har begge): frys/opphev frys av en connector, tilbakekall av en credential (gjenoppretting står i `SELF_RECOVERY_ACTIONS`),
 * tilbakekall av én enhet eller alle enheter, pause/opphev pause av situasjonsdomener og eierens kontrollsenter, frys/opphev frys av et kort, og tilbakekall av autonomi-bindinger. `incidents:transition` står BEVISST utenfor (eierens hendelseslivssyklus er reversibel og ingen bryter; føres
 * DELVIS i runbook). Hver nøkkel er `<tool_id>:<action>` fra registeret (en registervakt i `apps/api/test` feller en ny handling med bremse-/frigjøringsnavn som ikke er klassifisert).
 * GJENNOMSLAG (fiks-runde 3, dB2-1): `executive:revoke_autonomy_binding` er et gjennomslag som kaller `situations:list_autonomy_policies` (klasse A) og `situations:clear_autonomy_policy` (klasse C) gjennom Tool Gateway PÅ NYTT, og hvert nøstet kall går gjennom `policy.authorize` på nytt. Derfor står det
 * nøstede `situations:clear_autonomy_policy` OGSÅ i listen (og i stramminger): ellers ville en restriktiv klasse C-policy nektet det indre kallet i `enforce` og dermed bremsen, strengere enn v1. En kjedevakt i `apps/api/test` låser at hvert nøstet kall i pakkene som eier bryterne er en bryter, en klasse A-lesing eller et begrunnet unntak.
 */
export const CONTAINMENT_ACTIONS: readonly string[] = Object.freeze([
  "owner_controls:freeze_connector",
  "owner_controls:unfreeze_connector",
  "owner_controls:revoke_credential",
  "owner_controls:revoke_device",
  "owner_controls:revoke_all_devices",
  "executive:freeze_connector",
  "executive:unfreeze_connector",
  "executive:revoke_credential",
  "executive:revoke_device",
  "executive:revoke_all_devices",
  "executive:pause_domain",
  "executive:resume_domain",
  "executive:revoke_autonomy_binding",
  "situations:pause_domain",
  "situations:unpause_domain",
  "situations:pause_all",
  "situations:unpause_all",
  "situations:clear_autonomy_policy",
  "finance_wallester:freeze_card",
  "finance_wallester:unfreeze_card"
]);

/**
 * SIKKERHETSBRYTERE: kill-switch-handlingene, selvgjenopprettingen, de direkte bremserutene og containment-familien (UNIONEN av de fire navngitte listene; en nøkkel som står i flere lister telles én gang). I `enforce` hopper authority v2 over klassereglene (klasse B/C/D-reglene i policyen:
 * `class_denied_by_policy`, `role_not_permitted`, `policy_approval_only`, kontraktskravet) OG policyfeil (`policy_unreadable`, `no_policy_external_tenant`) for disse handlingene: v2 er aldri STRENGERE enn v1 for en bryter (D-41: ingen kunstig sperre). Det som GJELDER fortsatt: PC-1 (en fremmed
 * mål-tenant nektes også når faktakilden feiler), `invalid_input`, kun-lese-rollen, og alt legacy-regelverket (kill-switch-sjekken, eier/suverenitet, signert godkjenning for ikke-suveren, og step-up slik legacy krever det: i API-rutene og der verktøydefinisjonen har `step_up_required`, se `SAFETY_TIGHTENING_ACTIONS`).
 * Policyens styrkekrav (`min_auth_strength`) gjelder for FRIGJØRING og gjenoppretting, men IKKE for stramming (`SAFETY_TIGHTENING_ACTIONS`). «Aldri nektes av en policy» gjelder dermed klassereglene og policyfeil, ikke PC-1, kun-lese-rollen eller styrkekravet for frigjøring.
 */
export const SAFETY_SWITCH_ACTIONS: readonly string[] = Object.freeze([...new Set([...KILL_SWITCH_ACTIONS, ...SELF_RECOVERY_ACTIONS, ...DIRECT_ROUTE_BRAKES, ...CONTAINMENT_ACTIONS])]);

/**
 * STRAMMING (fiks-runde 2, dB-L3 b): delmengden av `SAFETY_SWITCH_ACTIONS` som STRAMMER (slår en bremse PÅ: kill switch på, infra-modus mot pause/degrade, frys, tilbakekall, pause, autonomi-tilbakekall med det nøstede `situations:clear_autonomy_policy`). Repoets eget bremseprinsipp (`STEP_UP_EXEMPT_ACTIONS` i
 * `apps/api/src/step-up.ts`: «reduserer risiko og må virke selv under stress/redusert autentisering») betyr at policyens `min_auth_strength` ikke kan nekte en slik handling. Frigjøring og gjenoppretting (deaktivere kill switch, opphev frys/pause, gjenopprette en credential, `resume`) står utenfor og følger policyens styrkekrav.
 * STEP-UP (presisert i fiks-runde 3, dB2-4): legacy step-up er IKKE generelt et Tool Gateway-krav for bryterne. Det håndheves i API-rutene som kaller verktøyene (`stepUpDenial`, kalt fra `/executive/mutate` og `/owner-controls/connector-credentials` i `apps/api/src/server.ts`, etter handlingsNAVN mot `STEP_UP_EXEMPT_ACTIONS`), og
 * Tool Gateway har `step_up_required` på selve definisjonen kun for `revoke_all_devices` (begge verktøy) og `revoke_autonomy_binding` blant bryterne. 13 av de 20 stramminger har IKKE et step-up-unntatt navn (en test i `apps/api/test` innrømmer det rad for rad); gjennom disse rutene har unntaket ingen praktisk effekt for dem i dag,
 * fordi rutene krever en signert enhetsøkt først (det virker kun for kall som når Tool Gateway uten om rutene). En paritets-/dekningstest i `apps/api/test` sammenligner listen med `STEP_UP_EXEMPT_ACTIONS`.
 */
export const SAFETY_TIGHTENING_ACTIONS: readonly string[] = Object.freeze([
  "owner_controls:activate_kill_switch",
  "executive:activate_kill_switch",
  "executive:enable_finance_kill_switch",
  "finance:enable_kill_switch",
  "infra:pause",
  "infra:degrade",
  "owner_controls:freeze_connector",
  "executive:freeze_connector",
  "owner_controls:revoke_credential",
  "executive:revoke_credential",
  "owner_controls:revoke_device",
  "executive:revoke_device",
  "owner_controls:revoke_all_devices",
  "executive:revoke_all_devices",
  "executive:pause_domain",
  "situations:pause_domain",
  "situations:pause_all",
  "situations:clear_autonomy_policy",
  "finance_wallester:freeze_card",
  "executive:revoke_autonomy_binding"
]);

/** Er (verktøy, handling) en sikkerhetsbryter? Eksakt treff på `<tool_id>:<action>` (nøklene har nøyaktig ett kolon, så sammenslåingen er entydig). Aldri en prefiks- eller mønstertest. */
export function isSafetySwitchAction(toolId: string, action: string): boolean {
  return typeof toolId === "string" && typeof action === "string" && SAFETY_SWITCH_ACTIONS.includes(`${toolId}:${action}`);
}

/** Er (verktøy, handling) en STRAMMENDE bryter (`SAFETY_TIGHTENING_ACTIONS`)? Eksakt treff som `isSafetySwitchAction`; en strammende handling er alltid også en sikkerhetsbryter. */
export function isSafetyTighteningAction(toolId: string, action: string): boolean {
  return typeof toolId === "string" && typeof action === "string" && SAFETY_TIGHTENING_ACTIONS.includes(`${toolId}:${action}`);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Policyformat (K4): `authority_policies.policy` (jsonb), versjonert og uforanderlig
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const AUTHORITY_POLICY_FORMAT = 1 as const;
/** Øvre grense for den kanoniske policyteksten (speilet av CHECK-en i migrasjon 165). */
export const AUTHORITY_POLICY_MAX_BYTES = 16_384;
export const AUTHORITY_POLICY_MAX_THRESHOLDS = 8;
export const AUTHORITY_POLICY_MAX_EXTRA_ACTIONS = 16;
/** 0 = den implisitte kode-standarden (`OWNER_DEFAULT_POLICY`) for en eier-tenant uten policyrad. Radene starter på 1. */
export const IMPLICIT_POLICY_VERSION = 0;

const uniqueRoles = (roles: readonly string[]): boolean => new Set(roles).size === roles.length;
const noReadOnlyRole = (roles: readonly string[]): boolean => !roles.some((role) => (AUTHORITY_READ_ONLY_ROLES as readonly string[]).includes(role));

/** En rolleliste i en policy: kjente roller, ingen duplikater, ALDRI en kun-lese-rolle (den kan ikke få autoritet av en policy). */
const PolicyRoleListSchema = z
  .array(OrgRoleSchema)
  .max(ORG_ROLES.length)
  .refine(uniqueRoles, { message: "roller_duplikat" })
  .refine(noReadOnlyRole, { message: "kun_lese_rolle_i_autoritetsliste" });

const MinAuthStrengthSchema = AuthStrengthSchema;

// Klasse A (lesing) har ingen policyregel: lesing styres av tenant-RLS, minnerom og medlemskap, og en policy kan aldri gjøre lesing til noe mer (kun PC-1 gjelder en handling uansett klasse). B/C/D har regler under.
const ClassBCRuleSchema = z
  .object({ authority: z.enum(["legacy", "roles", "deny"]), roles: PolicyRoleListSchema, min_auth_strength: MinAuthStrengthSchema })
  .strict()
  .refine((rule) => (rule.authority === "roles") === (rule.roles.length > 0), { message: "roller_kun_for_roles_regelen" });
const ClassDRuleSchema = z.object({ authority: z.enum(["legacy", "approval_only", "deny"]), min_auth_strength: MinAuthStrengthSchema }).strict();

const ThresholdSchema = z
  .object({
    currency: z.string().regex(APPROVAL_CURRENCY_RE),
    at_least_minor: z.number().int().min(1).max(APPROVAL_AMOUNT_MAX),
    approver_roles: PolicyRoleListSchema.refine((roles) => roles.length > 0, { message: "minst_en_rolle" }),
    require_distinct_device: z.boolean()
  })
  .strict();

export const AuthorityPolicySchema = z
  .object({
    policy_format: z.literal(AUTHORITY_POLICY_FORMAT),
    classes: z.object({ B: ClassBCRuleSchema, C: ClassBCRuleSchema, D: ClassDRuleSchema }).strict(),
    approval: z
      .object({
        /** 2 = en v1-godkjenning avvises (nedgraderingsvern): policyen krever kontrakten med policy_version/request_digest-binding. */
        contract_min: z.union([z.literal(1), z.literal(2)]),
        /** Rollene som kan godkjenne klasse D (aldri en kun-lese-rolle). */
        approver_roles: PolicyRoleListSchema.refine((roles) => roles.length > 0, { message: "minst_en_rolle" }),
        /** Policyens tak på godkjenningens levetid (kan kun stramme inn mot `APPROVAL_V2_MAX_TTL_MS`). */
        max_ttl_ms: z.number().int().min(1_000).max(APPROVAL_V2_MAX_TTL_MS),
        /** true = en godkjenner uten satt beløpsgrense kan ikke godkjenne et beløp (trygg standard for eksterne tenants). */
        require_limit_for_amount: z.boolean(),
        /** true = ALLE godkjenninger krever en distinkt enhet (second_device_evidence). Uten en ekte kilde (MC-4b) er svaret DENY. */
        distinct_device_always: z.boolean()
      })
      .strict(),
    thresholds: z.array(ThresholdSchema).max(AUTHORITY_POLICY_MAX_THRESHOLDS),
    cross_entity: z.object({ extra_actions: z.array(CrossEntityActionRefSchema).max(AUTHORITY_POLICY_MAX_EXTRA_ACTIONS), require_distinct_device: z.boolean() }).strict()
  })
  .strict()
  .refine((policy) => new Set(policy.thresholds.map((t) => `${t.currency}:${t.at_least_minor}`)).size === policy.thresholds.length, { message: "terskel_duplikat" })
  .refine((policy) => new Set(policy.cross_entity.extra_actions.map((a) => `${a.tool_id}.${a.action}`)).size === policy.cross_entity.extra_actions.length, { message: "kryss_enhet_duplikat" })
  // En pengehandling (spend-binding) kan ikke også være en kryss-enhet-handling: målet i godkjenningen er enten mottakeren eller mål-tenanten, aldri begge.
  .refine((policy) => policy.cross_entity.extra_actions.every((a) => approvalBindingRule(a.tool_id, a.action)?.kind !== "spend"), { message: "kryss_enhet_kan_ikke_vaere_pengehandling" })
  // En sikkerhetsbryter kan heller ikke være en kryss-enhet-handling (B-M2): PC-1 krever en mål-tenant og en v2-godkjenning, og en nødbryter har ingen av delene, så en slik utvidelse ville låst bryteren. En policy kan aldri nekte en nødbryter.
  .refine((policy) => policy.cross_entity.extra_actions.every((a) => !isSafetySwitchAction(a.tool_id, a.action)), { message: "kryss_enhet_kan_ikke_vaere_sikkerhetsbryter" });
export type AuthorityPolicy = z.infer<typeof AuthorityPolicySchema>;

function freezeDeep<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) freezeDeep(v);
  }
  return value;
}

/**
 * Standardpolicyen for en EIER-tenant: NØYAKTIG dagens oppførsel (`legacy` overalt, v1-godkjenninger godtas, eieren godkjenner) - ingen atferdsendring ved aktivering utenom PC-1. Brukes som den implisitte versjonen 0 når en eier-tenant
 * ikke har en policyrad, og som innholdet i `seed` (versjon 1) når eieren vil begynne å versjonere.
 */
export const OWNER_DEFAULT_POLICY: AuthorityPolicy = freezeDeep<AuthorityPolicy>({
  policy_format: AUTHORITY_POLICY_FORMAT,
  classes: {
    B: { authority: "legacy", roles: [], min_auth_strength: "passive" },
    C: { authority: "legacy", roles: [], min_auth_strength: "passive" },
    D: { authority: "legacy", min_auth_strength: "passive" }
  },
  approval: { contract_min: 1, approver_roles: ["owner"], max_ttl_ms: APPROVAL_V2_MAX_TTL_MS, require_limit_for_amount: false, distinct_device_always: false },
  thresholds: [],
  cross_entity: { extra_actions: [], require_distinct_device: false }
});

/** Utgangspunkt for en EKSTERN organisasjon (eieren tar den i bruk eksplisitt): roller styrer B/C, klasse D krever alltid en signert v2-godkjenning, godkjenneren MÅ ha en satt beløpsgrense. */
export const EXTERNAL_TENANT_POLICY_TEMPLATE: AuthorityPolicy = freezeDeep<AuthorityPolicy>({
  policy_format: AUTHORITY_POLICY_FORMAT,
  classes: {
    B: { authority: "roles", roles: ["owner", "system"], min_auth_strength: "active" },
    C: { authority: "roles", roles: ["owner"], min_auth_strength: "active" },
    D: { authority: "approval_only", min_auth_strength: "active" }
  },
  approval: { contract_min: 2, approver_roles: ["owner"], max_ttl_ms: APPROVAL_V2_MAX_TTL_MS, require_limit_for_amount: true, distinct_device_always: false },
  thresholds: [],
  cross_entity: { extra_actions: [], require_distinct_device: false }
});

export type AuthorityPolicyParse = { readonly ok: true; readonly policy: AuthorityPolicy } | { readonly ok: false; readonly code: "policy_invalid" };

/** Streng parsing (alt eller ingenting; ukjente nøkler avvises). Den kanoniske teksten har et tak (`AUTHORITY_POLICY_MAX_BYTES`). Aldri en stille korreksjon. */
export function parseAuthorityPolicy(input: unknown): AuthorityPolicyParse {
  const parsed = AuthorityPolicySchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "policy_invalid" };
  if (Buffer.byteLength(canonicalStringify(parsed.data as unknown as JsonValue), "utf8") > AUTHORITY_POLICY_MAX_BYTES) return { ok: false, code: "policy_invalid" };
  return { ok: true, policy: parsed.data };
}

/** SHA-256 (hex) av den kanoniske policyteksten: lagres i `authority_policies.policy_digest` og kontrolleres ved HVER lesing (en rad som er rørt utenom tjenesten er uleselig = fail closed). */
export function authorityPolicyDigest(policy: AuthorityPolicy): string {
  return createHash("sha256").update(canonicalStringify(policy as unknown as JsonValue), "utf8").digest("hex");
}

/** En policy slik den står lagret: tenant, versjon (1..`POLICY_VERSION_MAX`), innhold og kontrollsum. */
export interface AuthorityPolicyRecord {
  readonly tenant_id: string;
  readonly version: number;
  readonly policy: AuthorityPolicy;
  readonly policy_digest: string;
}

/** Lesing av en lagret rad: parser innholdet og kontrollerer kontrollsummen. `null` = uleselig (fail closed: kalleren behandler det som `policy_unreadable`). */
export function readAuthorityPolicyRow(row: { tenant_id: unknown; version: unknown; policy: unknown; policy_digest: unknown }): AuthorityPolicyRecord | null {
  if (typeof row.tenant_id !== "string" || row.tenant_id.length === 0) return null;
  const version = typeof row.version === "string" ? Number(row.version) : row.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > POLICY_VERSION_MAX) return null;
  if (typeof row.policy_digest !== "string") return null;
  const parsed = parseAuthorityPolicy(row.policy);
  if (!parsed.ok) return null;
  if (authorityPolicyDigest(parsed.policy) !== row.policy_digest) return null;
  return { tenant_id: row.tenant_id, version, policy: parsed.policy, policy_digest: row.policy_digest };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Beslutninger og lukkede kodelister (K3, K4, K5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const AUTHORITY_DECISIONS = ["allow", "require_approval_v2", "deny"] as const;
export type AuthorityDecisionKind = (typeof AUTHORITY_DECISIONS)[number];

/** `allow`-årsaker: `legacy_default` = v2 har ingen innvending (dagens beslutning gjelder); `policy_role_grant` = policyen ga rollen klasse C-autoritet. */
export const AUTHORITY_ALLOW_REASONS = ["legacy_default", "policy_role_grant"] as const;
/** `require_approval_v2`-årsaker. */
export const AUTHORITY_APPROVAL_REASONS = ["pc1_cross_entity", "policy_approval_only", "policy_requires_contract_v2"] as const;
/** `deny`-årsaker fra resolveren (forespørrer-siden). Hver er en egen, maskinlesbar kode. */
export const AUTHORITY_DENY_REASONS = [
  "invalid_input",
  "policy_unreadable",
  "no_policy_external_tenant",
  "class_denied_by_policy",
  "viewer_auditor_read_only",
  "role_not_permitted",
  "auth_strength_insufficient",
  "cross_entity_target_missing",
  "cross_entity_target_invalid",
  "cross_entity_not_listed",
  "approval_downgrade",
  "binding_unavailable"
] as const;
export const AUTHORITY_REASONS = [...AUTHORITY_ALLOW_REASONS, ...AUTHORITY_APPROVAL_REASONS, ...AUTHORITY_DENY_REASONS] as const;
export type AuthorityReason = (typeof AUTHORITY_REASONS)[number];

export function isAuthorityReason(value: unknown): value is AuthorityReason {
  return typeof value === "string" && (AUTHORITY_REASONS as readonly string[]).includes(value);
}

/**
 * Avslagskodene fra verifikator v2 (godkjenner-siden), i VERIFIKASJONSREKKEFØLGE: struktur -> enhet -> enhetens tillit -> medlemskap -> rolle/grense -> signatur -> binding -> tid -> distinct-device -> (forbruk: nonce og tilstand
 * som endret seg mellom beslutning og forbruk). Hver kode er et eget, lukket avslag; klienten får aldri koden (`clientSafeAuthorityReason`).
 */
export const APPROVAL_V2_DENIAL_CODES = [
  "malformed_approval_v2",
  "unknown_device",
  "device_tenant_mismatch",
  "approver_mismatch",
  "approver_device_limited",
  "approver_device_revoked",
  "approver_device_posture_missing",
  "approver_device_posture_stale",
  "approver_membership_missing",
  "approver_membership_not_active",
  "approver_membership_not_started",
  "approver_membership_expired",
  "approver_org_not_active",
  "approver_role_not_permitted",
  "approver_limit_missing",
  "approver_limit_currency_mismatch",
  "approver_limit_exceeded",
  "invalid_signature",
  "tenant_mismatch",
  "person_mismatch",
  "tool_mismatch",
  "action_mismatch",
  "parameters_mismatch",
  "request_digest_mismatch",
  "policy_version_mismatch",
  "amount_mismatch",
  "currency_mismatch",
  "target_mismatch",
  "binding_missing",
  "binding_not_applicable",
  "issued_in_future",
  "ttl_exceeded",
  "expired",
  "second_device_required",
  "second_device_unavailable",
  "second_device_invalid",
  "nonce_already_used",
  "nonce_store_error",
  "approver_epoch_changed",
  "approver_device_changed",
  "policy_version_changed"
] as const;
export type ApprovalV2DenialCode = (typeof APPROVAL_V2_DENIAL_CODES)[number];

export function isApprovalV2DenialCode(value: unknown): value is ApprovalV2DenialCode {
  return typeof value === "string" && (APPROVAL_V2_DENIAL_CODES as readonly string[]).includes(value);
}

/** Strengene Policy Gateway lagrer i policy-journalen: resolver-avslag som `authority_v2_<kode>`, godkjenningsavslag (verifikator og forbruk) som `class_d_v2_<kode>` (v1 bruker `class_d_<kode>`). */
export const AUTHORITY_RESOLVE_REASON_PREFIX = "authority_v2_";
export const APPROVAL_V2_REASON_PREFIX = "class_d_v2_";

export function authorityResolveStoredReason(reason: AuthorityReason): string {
  return `${AUTHORITY_RESOLVE_REASON_PREFIX}${reason}`;
}

export function approvalV2StoredReason(code: ApprovalV2DenialCode): string {
  return `${APPROVAL_V2_REASON_PREFIX}${code}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Klientsikre mappinger (K3): ingen orakel
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Det en klient (eller en modell) faktisk kan få vite: fem grove koder. Verken rolle, grense, medlemskapsstatus, enhetens tillit, policyversjon, epoke eller hvilken binding som sviktet lekker. Alle interne koder (resolver og verifikator)
 * mapper til nøyaktig ett medlem av denne listen; en ukjent kode mapper til `action_not_permitted` (den strengeste).
 */
export const AUTHORITY_CLIENT_REASONS = ["approval_required", "approval_invalid", "approval_not_authorized", "reauthorization_required", "action_not_permitted"] as const;
export type AuthorityClientReason = (typeof AUTHORITY_CLIENT_REASONS)[number];
export const AuthorityClientReasonSchema = z.enum(AUTHORITY_CLIENT_REASONS);

const RESOLVE_CLIENT_MAP: Readonly<Record<AuthorityReason, AuthorityClientReason>> = Object.freeze({
  legacy_default: "action_not_permitted",
  policy_role_grant: "action_not_permitted",
  pc1_cross_entity: "approval_required",
  policy_approval_only: "approval_required",
  policy_requires_contract_v2: "approval_required",
  invalid_input: "action_not_permitted",
  policy_unreadable: "action_not_permitted",
  no_policy_external_tenant: "action_not_permitted",
  class_denied_by_policy: "action_not_permitted",
  viewer_auditor_read_only: "action_not_permitted",
  role_not_permitted: "action_not_permitted",
  auth_strength_insufficient: "reauthorization_required",
  cross_entity_target_missing: "action_not_permitted",
  cross_entity_target_invalid: "action_not_permitted",
  cross_entity_not_listed: "action_not_permitted",
  approval_downgrade: "approval_invalid",
  binding_unavailable: "action_not_permitted"
});

const APPROVAL_CLIENT_MAP: Readonly<Record<ApprovalV2DenialCode, AuthorityClientReason>> = Object.freeze({
  malformed_approval_v2: "approval_invalid",
  unknown_device: "approval_not_authorized",
  device_tenant_mismatch: "approval_not_authorized",
  approver_mismatch: "approval_not_authorized",
  approver_device_limited: "approval_not_authorized",
  approver_device_revoked: "approval_not_authorized",
  approver_device_posture_missing: "approval_not_authorized",
  approver_device_posture_stale: "approval_not_authorized",
  approver_membership_missing: "approval_not_authorized",
  approver_membership_not_active: "approval_not_authorized",
  approver_membership_not_started: "approval_not_authorized",
  approver_membership_expired: "approval_not_authorized",
  approver_org_not_active: "approval_not_authorized",
  approver_role_not_permitted: "approval_not_authorized",
  approver_limit_missing: "approval_not_authorized",
  approver_limit_currency_mismatch: "approval_not_authorized",
  approver_limit_exceeded: "approval_not_authorized",
  invalid_signature: "approval_invalid",
  tenant_mismatch: "approval_invalid",
  person_mismatch: "approval_invalid",
  tool_mismatch: "approval_invalid",
  action_mismatch: "approval_invalid",
  parameters_mismatch: "approval_invalid",
  request_digest_mismatch: "approval_invalid",
  policy_version_mismatch: "reauthorization_required",
  amount_mismatch: "approval_invalid",
  currency_mismatch: "approval_invalid",
  target_mismatch: "approval_invalid",
  binding_missing: "approval_invalid",
  binding_not_applicable: "approval_invalid",
  issued_in_future: "approval_invalid",
  ttl_exceeded: "approval_invalid",
  expired: "approval_invalid",
  second_device_required: "approval_required",
  second_device_unavailable: "approval_not_authorized",
  second_device_invalid: "approval_not_authorized",
  nonce_already_used: "approval_invalid",
  nonce_store_error: "approval_invalid",
  approver_epoch_changed: "reauthorization_required",
  approver_device_changed: "reauthorization_required",
  policy_version_changed: "reauthorization_required"
});

/** Intern kode (resolver eller verifikator) -> det klienten kan få. Ukjent kode = `action_not_permitted`. */
export function clientSafeAuthorityReason(code: unknown): AuthorityClientReason {
  if (typeof code !== "string") return "action_not_permitted";
  if (Object.hasOwn(APPROVAL_CLIENT_MAP, code)) return APPROVAL_CLIENT_MAP[code as ApprovalV2DenialCode];
  if (Object.hasOwn(RESOLVE_CLIENT_MAP, code)) return RESOLVE_CLIENT_MAP[code as AuthorityReason];
  return "action_not_permitted";
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Revisjon og signaler (K10, K11)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Faste revisjonstyper. Aldri token, parametre, PII eller beløp i klartekst i nyttelasten. */
export const AUTHORITY_AUDIT_TYPES = Object.freeze({
  would_deny: "authority.would_deny",
  would_require_approval: "authority.would_require_approval",
  denied: "authority.denied",
  policy_published: "authority.policy_published"
} as const);
export type AuthorityAuditType = (typeof AUTHORITY_AUDIT_TYPES)[keyof typeof AUTHORITY_AUDIT_TYPES];

export const AUTHORITY_AUDIT_STAGES = ["resolve", "approval", "consume"] as const;
export type AuthorityAuditStage = (typeof AUTHORITY_AUDIT_STAGES)[number];

export interface AuthorityAuditPayloadInput {
  readonly mode: AuthorityV2Mode;
  readonly stage: AuthorityAuditStage;
  readonly cls: ActionRiskClass | string;
  readonly policy_version: number | null;
  readonly contract: "none" | "v1" | "v2";
  readonly pc1: boolean;
  readonly reasons: readonly string[];
}

const KNOWN_REASONS: readonly string[] = [...AUTHORITY_REASONS, ...APPROVAL_V2_DENIAL_CODES];

/**
 * Nyttelasten i `authority.*`-revisjon: KUN faste koder og tall. Alt som ikke er en kjent kode/modus/klasse blir `unknown` (aldri en rå verdi), og listen kappes (maks 8). Verktøy og handling står i revisjonsradens egne kolonner;
 * parametre, beløp, valuta, mål, personer, enheter og token er aldri med.
 */
export function authorityAuditPayload(input: AuthorityAuditPayloadInput): Record<string, unknown> {
  const version = typeof input.policy_version === "number" && Number.isInteger(input.policy_version) && input.policy_version >= 0 && input.policy_version <= POLICY_VERSION_MAX ? input.policy_version : null;
  return {
    mode: (AUTHORITY_V2_MODES as readonly string[]).includes(input.mode) ? input.mode : "unknown",
    stage: (AUTHORITY_AUDIT_STAGES as readonly string[]).includes(input.stage) ? input.stage : "unknown",
    class: (["A", "B", "C", "D"] as readonly string[]).includes(input.cls) ? input.cls : "unknown",
    policy_version: version,
    contract: input.contract === "none" || input.contract === "v1" || input.contract === "v2" ? input.contract : "unknown",
    pc1: input.pc1 === true,
    reasons: input.reasons.slice(0, 8).map((reason) => (KNOWN_REASONS.includes(reason) ? reason : "unknown"))
  };
}

export const AUTHORITY_SIGNAL_KINDS = ["approval_denied", "approval_replay", "pc1_hit", "policy_version_changed", "class_d_denials_repeated", "external_tenant_in_owner_tenants"] as const;
export type AuthoritySignalKind = (typeof AUTHORITY_SIGNAL_KINDS)[number];

const SIGNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const AuthoritySignalSchema = z
  .object({
    kind: z.enum(AUTHORITY_SIGNAL_KINDS),
    tenant_id: z.string().regex(SIGNAL_ID_RE),
    at_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** Den lukkede avslags-/årsakskoden (aldri fritekst). */
    code: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
    person_id: z.string().regex(SIGNAL_ID_RE).optional(),
    device_id: z.string().regex(SIGNAL_ID_RE).optional(),
    count: z.number().int().min(1).max(1_000_000).optional(),
    correlation: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).optional()
  })
  .strict();
export type AuthoritySignal = z.infer<typeof AuthoritySignalSchema>;

/**
 * Porten sikkerhetshendelser leveres til (gjentatte klasse D-avslag/replay, PC-1-treff, policy-versjonsbytte, ekstern tenant i owner_tenants). INGEN avhengighet til MC-13a (Security Event Plane er ikke merget): produksjonen har ingen
 * mottaker i denne pakken (kobling er MC-13b/hook-pakken, DEFERRED), og testimplementasjonen (`RecordingAuthoritySignalSink`, policy-modulens testhjelpere; ikke eksportert fra `@jarvis/policy`) husker signalene. En sink kan aldri endre en avgjørelse: en feil den kaster telles og ignoreres.
 */
export interface AuthoritySignalSink {
  emit(signal: AuthoritySignal): void | Promise<void>;
}

/** Hvilken handlingsklasse en id i tabellene hører til (hjelper for tester og dokumentasjon). */
export function isActionClass(value: unknown): value is ActionRiskClass {
  return value === "A" || value === "B" || value === "C" || value === "D";
}
