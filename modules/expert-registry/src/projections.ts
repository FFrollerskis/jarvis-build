import { canonicalJson, sha256Hex, type CompileReport, type ExpertPack } from "./expertise-adapter.ts";

/**
 * WP-EX0b: projeksjonene av en pakke (en ren funksjon av den validerte pakken). `expert_claims` og `expert_sources` er AVLEDET av versjonens tekst: skriveren fyller dem fra denne funksjonen, og leseren regner dem ut på nytt og kontrollerer at databasens rader er
 * nøyaktig like (en projeksjon som ikke stemmer med teksten er et integritetsbrudd, aldri «nesten likt»). Claim-teksten ligger kun i pakkeJSON-en: projeksjonen bærer et avtrykk.
 */
export interface ClaimProjection {
  readonly claim_id: string;
  readonly claim_kind: string;
  readonly statement_sha256: string;
  readonly as_of: string;
  readonly evidence_scope: string;
  readonly evidence_refs: readonly string[];
  readonly derived_from: readonly string[];
}

export interface SourceProjection {
  readonly source_id: string;
  readonly source_kind: string;
  readonly primacy: string;
  readonly evidence_class: string;
  readonly checksum_sha256: string;
  readonly quarantine_ref: string | null;
  readonly rights_export: string;
  readonly rights_redistribution: string;
  readonly license_expires_at: string | null;
  readonly review_due_at: string | null;
}

/** Identiteten og nøkkelfaktaene fra manifestet (kopiert til `experts`/`expert_versions`; databasen binder dem til teksten på nytt). */
export interface PackFacts {
  readonly expert_id: string;
  readonly domain: string;
  readonly jurisdictions: readonly string[];
  readonly scope_kind: string;
  readonly scope_owner_ref: string | null;
  readonly scope_company_ref: string | null;
  readonly scope_access_ref: string | null;
  readonly owner_person_id: string | null;
  readonly acquisition_mode: string;
  readonly risk_class: string;
  readonly pack_schema_version: string;
  readonly freshness_window_days: number;
  readonly previous_version_id: string | null;
  readonly claim_count: number;
  readonly source_count: number;
}

const USER_PREFIX = "user:";
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function packFacts(pack: ExpertPack): PackFacts {
  const m = pack.expert;
  const owner = m.scope.kind === "private" && m.scope.owner_ref !== null && m.scope.owner_ref.startsWith(USER_PREFIX) ? m.scope.owner_ref.slice(USER_PREFIX.length) : null;
  return {
    expert_id: m.expert_id,
    domain: m.domain,
    jurisdictions: [...m.jurisdictions].sort(cmp),
    scope_kind: m.scope.kind,
    scope_owner_ref: m.scope.owner_ref,
    scope_company_ref: m.scope.company_ref,
    scope_access_ref: m.scope.access_ref,
    owner_person_id: owner,
    acquisition_mode: m.acquisition_mode,
    risk_class: m.risk_class,
    pack_schema_version: m.schema_version,
    freshness_window_days: m.freshness_window_days,
    previous_version_id: m.previous_version_id,
    claim_count: pack.claims.length,
    source_count: pack.sources.length
  };
}

export function projectClaims(pack: ExpertPack): ClaimProjection[] {
  return pack.claims
    .map((c) => ({
      claim_id: c.claim_id,
      claim_kind: c.kind,
      statement_sha256: sha256Hex(c.statement),
      as_of: c.as_of,
      evidence_scope: c.evidence_scope,
      evidence_refs: [...c.evidence_refs],
      derived_from: [...c.derived_from]
    }))
    .sort((a, b) => cmp(a.claim_id, b.claim_id));
}

export function projectSources(pack: ExpertPack): SourceProjection[] {
  return pack.sources
    .map((s) => ({
      source_id: s.source_id,
      source_kind: s.kind,
      primacy: s.primacy,
      evidence_class: s.evidence_class,
      checksum_sha256: s.checksum_sha256,
      quarantine_ref: s.quarantine_ref,
      rights_export: s.rights.export,
      rights_redistribution: s.rights.redistribution,
      license_expires_at: s.rights.license_expires_at,
      review_due_at: s.rights.review_due_at
    }))
    .sort((a, b) => cmp(a.source_id, b.source_id));
}

/** Identiteten slik `experts` lagrer den (strukturell: radtypen i `store.ts` oppfyller den). */
export interface ExpertIdentity {
  readonly memory_space_id: string;
  readonly domain: string;
  readonly acquisition_mode: string;
  readonly jurisdictions: readonly string[];
  readonly scope_kind: string;
  readonly scope_owner_ref: string | null;
  readonly scope_company_ref: string | null;
  readonly scope_access_ref: string | null;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort(cmp).join("\n") === [...b].sort(cmp).join("\n");

/** Navnet på første identitetsfelt en versjon avviker i fra ekspertens lagrede identitet (en ny versjon kan aldri endre domene, jurisdiksjoner, scope, anskaffelsesmodus eller minnerom: det er en ny ekspert), ellers null. */
export function identityDifference(expert: ExpertIdentity, facts: PackFacts, space: string): string | null {
  if (expert.memory_space_id !== space) return "memory_space";
  if (expert.domain !== facts.domain) return "domain";
  if (expert.acquisition_mode !== facts.acquisition_mode) return "acquisition_mode";
  if (!sameSet(expert.jurisdictions, facts.jurisdictions)) return "jurisdictions";
  if (expert.scope_kind !== facts.scope_kind || expert.scope_owner_ref !== facts.scope_owner_ref || expert.scope_company_ref !== facts.scope_company_ref || expert.scope_access_ref !== facts.scope_access_ref) return "scope";
  return null;
}

export const COMPILE_REPORT_DOMAIN = "jarvis.expertise.compile-report/v1\n";

/**
 * Avtrykk av registerets EGEN kompilering: kun tellere og flagg (aldri sti eller tekst fra pakken). Beviser at registeret kompilerte selv og hva kompileringen fant; en innsender kan ikke levere et «ferdig kompilert»-avtrykk.
 */
export function compileReportDigest(report: CompileReport): string {
  return sha256Hex(
    COMPILE_REPORT_DOMAIN +
      canonicalJson({
        fields_scanned: report.fields_scanned,
        invisible_stripped: report.invisible_stripped,
        neutralized_fields: report.neutralized.length,
        rejected_fields: report.rejected.length,
        security_event: report.security_event,
        verbatim_checked: report.verbatim_checked
      })
  );
}

/** Så mange flere tekstfelt kan utkastet ha hatt enn den lagrede pakken (like verdier i mengdefelt slås sammen før lagring). Flere enn dette regnes som ukjent og avvises. */
export const MAX_COLLAPSED_FIELDS = 50_000;

/**
 * WP-EX4: er `digest` avtrykket av en kompilering som IKKE fjernet noe (verken usynlige tegn eller setninger)? `stored` er rapporten fra å kompilere den LAGREDE pakken på nytt. Registeret lagrer bare avtrykket, så de
 * to tellerne som kan skille seg uten at noe er fjernet, prøves: antall tekstfelt (utkastet kan ha hatt flere) og om råkildene ble sjekket. Endres tellerne i avtrykket, må denne endres med dem.
 */
export function compiledWithoutRemovals(digest: string, stored: CompileReport): boolean {
  if (stored.invisible_stripped !== 0 || stored.neutralized.length !== 0 || stored.rejected.length !== 0) return false;
  for (let extra = 0; extra <= MAX_COLLAPSED_FIELDS; extra += 1) {
    const counted = { ...stored, fields_scanned: stored.fields_scanned + extra };
    if (compileReportDigest({ ...counted, verbatim_checked: false }) === digest || compileReportDigest({ ...counted, verbatim_checked: true }) === digest) return true;
  }
  return false;
}
