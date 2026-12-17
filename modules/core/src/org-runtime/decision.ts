import type { ConnectionsMode, OrgLifecycleState, OrgOwnershipRelation, SweepExclusionCode, SweepFanoutSpec } from "@jarvis/contracts";

/**
 * WP-MC9 del a (A2, A4): AVGJØRELSEN om en tenant skal tas med i et sveip. REN funksjon (ingen I/O, ingen klokke, ingen tilstand): all lesing skjer i `facts.ts`/`planner.ts`, og avgjørelsen får faktaene som data. Den ENE funksjonen brukes av BEGGE
 * håndhevingspunktene (listen i `sweepTargets` og iterasjonen i `inOrgRuntime`), så de to aldri kan være uenige om reglene.
 *
 * Tabellen (hver celle er testet i `modules/core/test/wpmc9-decision.test.ts`), i prøverekkefølge:
 *  0. fakta utilgjengelige (null)                                    -> `unavailable` (en FEIL, aldri en ekskludering; kroppen kjøres aldri i `enforce`)
 *  1. en ekstern org står i prosessens owner_tenants (PCF-3-02)      -> ekskluder `external_tenant_in_owner_tenants` fra ALLE sveip
 *  2. personlig tenant (`other`) UTEN org-profil eller med NØYAKTIG   -> ta med (uendret, aldri V3). Fiksrunde 1 (F2): en `other`-tenant med enhver ANNEN profilrad (`external` eller en ukjent relasjon: inkonsistente data, ingen kjent vei lager den)
 *     `owner_controlled`                                                følger de eksterne reglene (4) i stedet, med de spesifikke kodene (`org_profile_missing` brukes bare når profilen mangler, og for `other` er det aldri en ekskludering)
 *  3. `owner_controlled` (business)                                  -> ta med som i dag (D-41); unntak (V3): sveip med `connector_ids`, og bare når `JARVIS_MC_CONNECTIONS` er observe/enforce, følger MC6a sin avgjørelse (klasse A, `system`):
 *                                                                       avslag = ekskluder `connection_not_usable`; `legacy`/`allow` = ta med
 *  4. `external` ELLER ingen org-profil (eierskap UKJENT, V4)         -> de eksterne reglene, i fast rekkefølge: `identity = owner` (`external_org_owner_identity`), `audience = owner` (`external_org_owner_audience`), `uses_model`
 *                                                                       (`external_org_model_egress_unsettled`), `credentials = owner_global` (`external_org_shared_credential`), `credentials = per_org` uten en registrert og brukbar EGEN
 *                                                                       rad (`external_org_no_own_connection`); ellers ta med (rene org-interne vedlikeholdssveip). Uten profil står `org_profile_missing` i stedet for den spesifikke koden.
 *
 * Livssyklus (`suspended`/`offboarding`/`delete_pending`) er BEVISST ikke en del av avgjørelsen (A4e): det eksisterende MC2-filteret i business-katalogen står urørt, og alle-katalogen endres ikke for eierkontrollerte org-er (åpent valg, meldt som Q-forslag).
 * Ukjente verdier feiler lukket: kun NØYAKTIG `owner_controlled` får den slappe stien; alt annet behandles som ekstern.
 */
export interface OrgProfileFacts {
  readonly ownership_relation: OrgOwnershipRelation;
  readonly lifecycle_state: OrgLifecycleState;
}

export interface OrgFacts {
  /** `business` = `tenants.kind = 'business'`; alt annet lovlig (personlig tenant) er `other`. En `other` uten profil eller med `owner_controlled` slipper uendret gjennom; en `other` med en annen profil vurderes som en ekstern org (F2). */
  readonly tenant_kind: "business" | "other";
  /** `null` = ingen rad i `organizations` (for en business-tenant: eierskapet er ukjent; for en personlig tenant: uendret, det er normaltilfellet). Profilen leses for alle tenanter. */
  readonly profile: OrgProfileFacts | null;
  /** PCF-3-02: tenanten står i prosessens owner_tenants OG er `external`. */
  readonly external_in_owner_tenants: boolean;
}

/** Hva MC6a-registeret sier om sveipets connectorer for orgen (klasse A, `system`, prosessmiljøet). `not_read` = ikke lest (ikke nødvendig, eller ikke tilgjengelig). */
export type SweepConnectionFacts =
  | { readonly kind: "not_read" }
  | { readonly kind: "legacy" }
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly code: string };

export const CONNECTION_FACTS_NOT_READ: SweepConnectionFacts = Object.freeze({ kind: "not_read" });

/** Hva avgjørelsen trenger å vite om prosessen (leses én gang ved oppstart). */
export interface SweepDecisionEnv {
  readonly connections_mode: ConnectionsMode;
}

export type SweepDecision =
  | { readonly kind: "include" }
  | { readonly kind: "exclude"; readonly code: SweepExclusionCode }
  | { readonly kind: "unavailable"; readonly code: "org_facts_unavailable" };

const INCLUDE: SweepDecision = Object.freeze({ kind: "include" });
const UNAVAILABLE: SweepDecision = Object.freeze({ kind: "unavailable", code: "org_facts_unavailable" });
const exclude = (code: SweepExclusionCode): SweepDecision => Object.freeze({ kind: "exclude", code });

type DecisionSpec = Pick<SweepFanoutSpec, "identity" | "audience" | "uses_model" | "credentials" | "connector_ids">;

/**
 * Regel 2: en personlig tenant som går uendret gjennom (aldri V3, aldri en ekskludering). KUN NØYAKTIG `other` (en ukjent tenant-art behandles som business, fail closed) og KUN uten profilrad eller med NØYAKTIG `owner_controlled`; en `other` med enhver annen profil
 * (`external`, en ukjent relasjon) er inkonsistente data og følger de eksterne reglene. Den ENE definisjonen brukes av både `decideSweepTarget` og `connectionFactsNeeded`, så de to aldri kan bli uenige om hvem som slipper gjennom.
 */
function isPersonalPassThrough(facts: OrgFacts): boolean {
  return facts.tenant_kind === "other" && (facts.profile === null || facts.profile.ownership_relation === "owner_controlled");
}

/**
 * Må tilkoblingsfaktaene leses for denne (sveip, org)? Kalles av planleggeren FØR lesingen, slik at en tenant som ekskluderes av en tidligere regel aldri koster en lesing. `true` bare der avgjørelsen faktisk ville brukt dem: (a) eierkontrollert business-org
 * med `connector_ids` og `JARVIS_MC_CONNECTIONS` på (V3), (b) ekstern/ukjent org (også en personlig tenant med en ikke-eierkontrollert profilrad, F2) der sveipet er `per_org` og ingen tidligere regel ekskluderer.
 */
export function connectionFactsNeeded(spec: DecisionSpec, facts: OrgFacts | null, processEnv: SweepDecisionEnv): boolean {
  if (facts === null || facts.external_in_owner_tenants || isPersonalPassThrough(facts)) return false;
  if (facts.profile !== null && facts.profile.ownership_relation === "owner_controlled") return spec.connector_ids.length > 0 && processEnv.connections_mode !== "off";
  return spec.credentials === "per_org" && spec.identity !== "owner" && spec.audience !== "owner" && !spec.uses_model;
}

export function decideSweepTarget(spec: DecisionSpec, facts: OrgFacts | null, connections: SweepConnectionFacts, processEnv: SweepDecisionEnv): SweepDecision {
  if (facts === null) return UNAVAILABLE;
  if (facts.external_in_owner_tenants) return exclude("external_tenant_in_owner_tenants");
  // Regel 2 (F2): en personlig tenant uten profilrad eller med NØYAKTIG `owner_controlled` slipper gjennom uendret; en `other` med en annen profil faller videre til de eksterne reglene under (med de spesifikke kodene).
  if (isPersonalPassThrough(facts)) return INCLUDE;
  const profile = facts.profile;
  if (profile !== null && profile.ownership_relation === "owner_controlled") {
    if (spec.connector_ids.length > 0 && processEnv.connections_mode !== "off") {
      // Avgjørelsen trengte tilkoblingsfaktaene, men de er ikke lest: en feil i kallekjeden, aldri en stille ta-med eller en stille ekskludering.
      if (connections.kind === "not_read") return UNAVAILABLE;
      if (connections.kind === "deny") return exclude("connection_not_usable");
    }
    return INCLUDE;
  }
  // `external` eller ingen profil (ukjent eierskap): de eksterne reglene. Alt som ikke er NØYAKTIG `owner_controlled` havner her (fail closed).
  const unknownOwnership = profile === null;
  const code = (specific: SweepExclusionCode): SweepDecision => exclude(unknownOwnership ? "org_profile_missing" : specific);
  if (spec.identity === "owner") return code("external_org_owner_identity");
  if (spec.audience === "owner") return code("external_org_owner_audience");
  if (spec.uses_model) return code("external_org_model_egress_unsettled");
  if (spec.credentials === "owner_global") return code("external_org_shared_credential");
  if (spec.credentials === "per_org") return connections.kind === "allow" ? INCLUDE : code("external_org_no_own_connection");
  return INCLUDE;
}
