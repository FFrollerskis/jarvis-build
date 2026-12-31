import type pg from "pg";
import { writeAudit } from "@jarvis/core";
import { ANCHOR_TYPES, anchorsOf, checkpointMismatch, type Anchors } from "./anchors.ts";
import {
  CatalogEntrySchema, canonicalPackJson, checkPackForUse, deriveMaxPackScope, exportPack, parseExpertPack, routeExperts, versionIdOf,
  type AudienceRefsInput, type CatalogEntry, type ExcludedItem, type ExpertPack, type FreshnessSnapshot, type PackScope, type PackUseCheck, type PackUseWithheld, type RouteDecision, type RouteTask
} from "./expertise-adapter.ts";
import { firstBrokenSeq, stateOf, type FreshnessOutcome, type TransitionKind, type VersionState } from "./chain.ts";
import { RegistryError, isRegistryError } from "./errors.ts";
import { identityDifference, packFacts, projectClaims, projectSources, type ClaimProjection, type SourceProjection } from "./projections.ts";
import type { RegistryClock, RegistryVerification, ScopeResolver } from "./ports.ts";
import {
  allTransitions, anchorRows, chainRows, claimRows, findExpert, findVersion, inRegistryTx, listExpertRows, registryCounts, registryTablesPresent, sourceRows, spaceForScope, verifyInDatabase, versionSummaryRows,
  type ClaimDbRow, type ExpertRow, type RegistryCounts, type RegistrySpace, type SourceDbRow, type TransitionDbRow, type VersionRow, type VersionSummaryRow
} from "./store.ts";
import { actorMetaOf, assertTenantId, safeToken, type ActorInput } from "./validate.ts";
import { compileRefusalOf, distinctRules, verificationModeOf } from "./verify-gate.ts";

/**
 * WP-EX0b: LESESTIEN. Hver lesing er tenant-forfiltrert i SQL (`tenant_id = $1`, RLS og romkontekst), og HVER rad valideres på nytt FØR den returneres: en rad fra feil tenant fjernes, telles og gir en revisjonsrad (aldri returnert) selv om filteret skulle
 * svikte. En versjon lastes aldri uten re-verifisering: pakketeksten parses på nytt, `versionIdOf(canonical_json)` må stemme, teksten må være lik sin egen kanoniske form, kolonnene må stemme med manifestet og projeksjonene (claims, kilder) med teksten.
 * Leseren skriver aldri registerdata. Unntakene er revisjonsrader (avvik fra tenantfilteret, eksport som er en revisjonsført utlevering, og eksport som verifikasjonen avslo).
 * RetrievalGuard (MC8b) er ikke merget i denne grenen: `onlyTenant` er den egne rene hjelperen, og innmeldingen i et gjenfinningsregister er `DEFERRED` til MC8b er inne (se runbook).
 */
export interface RegistryReadDeps {
  readonly pool: pg.Pool;
  readonly clock: RegistryClock;
}

const BOTH_SPACES: readonly RegistrySpace[] = ["personal", "business"];
const VERSION_ID = /^exv1_[a-f0-9]{64}$/;
const EXPERT_ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const MAX_DROPPED_REPORTED = 50;

interface Tally {
  foreign: number;
  readonly dropped: Array<{ readonly expert_id: string; readonly reason: string }>;
}

/** Den rene tenantvakten: kun rader som tilhører `tenantId` slipper gjennom; resten telles. Brukes på ALLE rader fra databasen før noe returneres. */
export function onlyTenant<T extends { readonly tenant_id: string }>(tenantId: string, rows: readonly T[], tally: { foreign: number }): T[] {
  const kept: T[] = [];
  for (const row of rows) {
    if (row.tenant_id === tenantId) kept.push(row);
    else tally.foreign += 1;
  }
  return kept;
}

const drop = (tally: Tally, expertId: string, reason: string): void => {
  tally.dropped.push({ expert_id: safeToken(expertId, 80), reason: safeToken(reason, 60) });
};

/**
 * Kjører en lesing med anomalitelling. Etter transaksjonen (også ved feil) skrives EN revisjonsrad hvis noe ble fjernet: kun tellere og lukkede årsaker, aldri radinnhold. Revisjonen er best effort og kan ikke gjøre en lesing til en feil.
 */
async function readTx<T>(deps: RegistryReadDeps, tenantId: string, fn: (client: pg.PoolClient, tally: Tally) => Promise<T>): Promise<T> {
  const tally: Tally = { foreign: 0, dropped: [] };
  try {
    return await inRegistryTx(deps.pool, tenantId, BOTH_SPACES, (client) => fn(client, tally));
  } finally {
    if (tally.foreign > 0 || tally.dropped.length > 0) await auditAnomalies(deps, tenantId, tally);
  }
}

async function auditAnomalies(deps: RegistryReadDeps, tenantId: string, tally: Tally): Promise<void> {
  try {
    await inRegistryTx(deps.pool, tenantId, BOTH_SPACES, async (client) => {
      await writeAudit(
        client,
        { tenant_id: tenantId, person_id: "system" },
        {
          type: tally.foreign > 0 ? "expertise.read_tenant_mismatch" : "expertise.read_entry_dropped",
          decision: "deny",
          reason: tally.foreign > 0 ? "tenant_mismatch" : "integrity_failed",
          tool_id: "expertise",
          action: "read",
          capability_class: "A",
          payload: { foreign_rows: tally.foreign, dropped_count: tally.dropped.length, dropped: tally.dropped.slice(0, MAX_DROPPED_REPORTED) }
        }
      );
    });
  } catch {
    /* revisjonen av et avvik er best effort */
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Verifisering av én versjon (felles for show/eksport/katalog/verify)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export type IntegrityProblem =
  | "tenant_mismatch" | "pack_not_json" | "pack_shape" | "canonical_mismatch" | "version_id_mismatch" | "column_mismatch" | "space_mismatch" | "identity_mismatch" | "projection_mismatch" | "chain_broken" | "not_registered";

type Verified = { readonly ok: true; readonly pack: ExpertPack } | { readonly ok: false; readonly problem: IntegrityProblem };
const bad = (problem: IntegrityProblem): Verified => ({ ok: false, problem });

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

// Projeksjonsradene sammenlignes på det teksten avgjør: tenant, ekspert, minnerom og innholdskolonnene. Proveniens-kolonnene på radene (aktør, kilde, oppgave, sesjon og opprettelsestid) kontrolleres IKKE her: den autoritative kopien ligger i den hash-bundne `registered`-overgangen.
function claimsMatch(expected: readonly ClaimProjection[], rows: readonly ClaimDbRow[], tenantId: string, expertId: string, space: string): boolean {
  return (
    expected.length === rows.length &&
    expected.every((e, i) => {
      const r = rows[i];
      return (
        r !== undefined && r.tenant_id === tenantId && r.expert_id === expertId && r.memory_space_id === space && r.claim_id === e.claim_id && r.claim_kind === e.claim_kind && r.statement_sha256 === e.statement_sha256 && r.as_of === e.as_of &&
        r.evidence_scope === e.evidence_scope && sameList(r.evidence_refs, e.evidence_refs) && sameList(r.derived_from, e.derived_from)
      );
    })
  );
}

function sourcesMatch(expected: readonly SourceProjection[], rows: readonly SourceDbRow[], tenantId: string, expertId: string, space: string): boolean {
  return (
    expected.length === rows.length &&
    expected.every((e, i) => {
      const r = rows[i];
      return (
        r !== undefined && r.tenant_id === tenantId && r.expert_id === expertId && r.memory_space_id === space && r.source_id === e.source_id && r.source_kind === e.source_kind && r.primacy === e.primacy && r.evidence_class === e.evidence_class &&
        r.checksum_sha256 === e.checksum_sha256 && r.quarantine_ref === e.quarantine_ref && r.rights_export === e.rights_export && r.rights_redistribution === e.rights_redistribution &&
        r.license_expires_at === e.license_expires_at && r.review_due_at === e.review_due_at
      );
    })
  );
}

/**
 * Re-verifiserer en lagret versjon uten å stole på noe i raden: tenant, teksten (JSON, skjema, kanonisk form, `versionIdOf`), kolonnene mot manifestet, minnerommet, ekspertens identitet og projeksjonene mot teksten. Første avvik gir en lukket
 * årsak (aldri tekst fra pakken). Rader fra feil tenant i projeksjonene telles som avvik og gir `projection_mismatch`.
 */
async function verifyContent(client: pg.PoolClient, tenantId: string, row: VersionRow, expert: ExpertRow | undefined, tally: Tally): Promise<Verified> {
  if (row.tenant_id !== tenantId) {
    tally.foreign += 1;
    return bad("tenant_mismatch");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(row.canonical_json);
  } catch {
    return bad("pack_not_json");
  }
  const parsed = parseExpertPack(raw);
  if (!parsed.ok) return bad("pack_shape");
  const pack = parsed.pack;
  let canonical: string;
  let versionId: string;
  try {
    canonical = canonicalPackJson(pack);
    versionId = versionIdOf(pack);
  } catch {
    return bad("pack_shape");
  }
  if (canonical !== row.canonical_json) return bad("canonical_mismatch");
  if (versionId !== row.version_id) return bad("version_id_mismatch");
  const facts = packFacts(pack);
  if (
    facts.expert_id !== row.expert_id || facts.risk_class !== row.risk_class || facts.pack_schema_version !== row.pack_schema_version || facts.freshness_window_days !== row.freshness_window_days ||
    facts.previous_version_id !== row.previous_version_id || facts.claim_count !== row.claim_count || facts.source_count !== row.source_count
  ) {
    return bad("column_mismatch");
  }
  const space = spaceForScope(facts.scope_kind);
  if (row.memory_space_id !== space) return bad("space_mismatch");
  if (expert === undefined || expert.expert_id !== facts.expert_id || identityDifference(expert, facts, space) !== null) return bad("identity_mismatch");
  const claims = await claimRows(client, tenantId, row.version_id);
  const sources = await sourceRows(client, tenantId, row.version_id);
  const keptClaims = onlyTenant(tenantId, claims, tally);
  const keptSources = onlyTenant(tenantId, sources, tally);
  if (keptClaims.length !== claims.length || keptSources.length !== sources.length) return bad("projection_mismatch");
  if (!claimsMatch(projectClaims(pack), keptClaims, tenantId, facts.expert_id, space) || !sourcesMatch(projectSources(pack), keptSources, tenantId, facts.expert_id, space)) return bad("projection_mismatch");
  return { ok: true, pack };
}

export interface TransitionSummary {
  readonly seq: string;
  readonly kind: TransitionKind;
  readonly at: string;
  readonly freshness_outcome: FreshnessOutcome | null;
}

const summarize = (t: TransitionDbRow): TransitionSummary => ({ seq: t.seq, kind: t.kind, at: t.at_text, freshness_outcome: t.freshness_outcome });

interface Loaded {
  readonly row: VersionRow;
  readonly pack: ExpertPack;
  readonly expert: ExpertRow;
  readonly chain: readonly TransitionDbRow[];
  readonly state: VersionState;
  /** Versjons-id-er av denne eksperten med et tilbakekallingsanker (også når radene mangler). */
  readonly anchor_recalled: ReadonlySet<string>;
}

/** En re-verifisert versjon for skrivestiene (del b). Skriveren må likevel sjekke tilstanden på nytt under ekspertlåsen i sin egen transaksjon. */
export type LoadedVersion = Loaded;

export async function loadVersion(deps: RegistryReadDeps, tenantId: string, versionId: string): Promise<LoadedVersion> {
  assertTenantId(tenantId);
  return readTx(deps, tenantId, (client, tally) => loadVerified(client, tenantId, versionId, tally));
}

/** Laster og re-verifiserer EN versjon (kaster en lukket `RegistryError`). En rad fra feil tenant gir `version_unknown` (aldri en orakel-forskjell) og telles. */
async function loadVerified(client: pg.PoolClient, tenantId: string, versionId: string, tally: Tally): Promise<Loaded> {
  if (typeof versionId !== "string" || !VERSION_ID.test(versionId)) throw new RegistryError("invalid_input", "version_id");
  const row = await findVersion(client, tenantId, versionId);
  if (row === null) throw new RegistryError("version_unknown");
  if (row.tenant_id !== tenantId) {
    tally.foreign += 1;
    throw new RegistryError("version_unknown");
  }
  let expert = await findExpert(client, tenantId, row.expert_id);
  if (expert !== null && expert.tenant_id !== tenantId) {
    tally.foreign += 1;
    expert = null;
  }
  // ankrene FØR kjeden (se anchors.ts)
  const anchors = await loadAnchors(client, tenantId, tally, row.expert_id);
  const chain = onlyTenant(tenantId, await chainRows(client, tenantId, row.expert_id), tally);
  if (firstBrokenSeq(chain) !== null) throw new RegistryError("chain_broken");
  if (checkpointMismatch(anchors, row.expert_id, chain)) throw new RegistryError("chain_broken", "checkpoint");
  const verified = await verifyContent(client, tenantId, row, expert ?? undefined, tally);
  if (!verified.ok) throw new RegistryError("integrity_failed", verified.problem);
  const state = effectiveState(anchors, row.version_id, stateOf(chain.filter((t) => t.version_id === row.version_id).map((t) => t.kind)));
  if (state === null || expert === null) throw new RegistryError("integrity_failed", "not_registered");
  return { row, pack: verified.pack, expert, chain, state, anchor_recalled: anchors.recalled };
}

/** Revisjonsankrene (publisering, tilbakekalling, ferskhet) for tenanten eller én ekspert; fremmede rader telles og forkastes. */
async function loadAnchors(client: pg.PoolClient, tenantId: string, tally: Tally, expertId: string | null): Promise<Anchors> {
  return anchorsOf(onlyTenant(tenantId, await anchorRows(client, tenantId, ANCHOR_TYPES, expertId), tally));
}

/** Et tilbakekallingsanker vinner over radene: versjonen er tilbakekalt selv om tilbakekallingsraden mangler. */
const effectiveState = (anchors: Anchors, versionId: string, fromChain: VersionState | null): VersionState | null => (fromChain !== null && anchors.recalled.has(versionId) ? "recalled" : fromChain);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Status, liste, visning
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface RegistryStatus {
  /** Finnes tabellene fra migrasjon 190? */
  readonly migration_applied: boolean;
  readonly counts: RegistryCounts | null;
}

export async function registryStatus(deps: RegistryReadDeps, tenantId: string): Promise<RegistryStatus> {
  assertTenantId(tenantId);
  if (!(await registryTablesPresent(deps.pool))) return { migration_applied: false, counts: null };
  return readTx(deps, tenantId, async (client) => ({ migration_applied: true, counts: await registryCounts(client, tenantId) }));
}

/**
 * Finnes tenanten? RLS gjør kun tenantens EGEN rad synlig i dens egen kontekst, så svaret gjelder alltid akkurat den tenanten som spørres om. Eier-CLI-en bruker det til en tydelig melding i stedet for en fremmednøkkelfeil ved en skrivefeil i tenant-id-en
 * (hver registertabell har `tenant_id REFERENCES tenants`). Ingen rute eller modellverktøy kaller dette: det er ingen tenant-orakel for en kaller som ikke allerede er eieren.
 */
export async function tenantKnown(deps: RegistryReadDeps, tenantId: string): Promise<boolean> {
  assertTenantId(tenantId);
  return inRegistryTx(deps.pool, tenantId, BOTH_SPACES, async (client) => {
    const r = await client.query("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenantId]);
    return (r.rowCount ?? 0) > 0;
  });
}

export interface VersionSummary {
  readonly version_id: string;
  readonly previous_version_id: string | null;
  readonly state: VersionState | null;
  readonly risk_class: string;
  readonly claim_count: number;
  readonly source_count: number;
  readonly registered_at: string | null;
  readonly published_at: string | null;
}

export interface ExpertSummary {
  readonly expert_id: string;
  readonly domain: string;
  readonly jurisdictions: readonly string[];
  readonly scope_kind: string;
  readonly memory_space_id: RegistrySpace;
  readonly versions: readonly VersionSummary[];
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = out.get(key);
    if (list === undefined) out.set(key, [row]);
    else list.push(row);
  }
  return out;
}

interface TenantData {
  readonly experts: readonly ExpertRow[];
  readonly versions: readonly VersionSummaryRow[];
  readonly chains: ReadonlyMap<string, readonly TransitionDbRow[]>;
  readonly anchors: Anchors;
}

async function loadTenantData(client: pg.PoolClient, tenantId: string, tally: Tally): Promise<TenantData> {
  // ankrene FØR kjedene (se anchors.ts)
  const anchors = await loadAnchors(client, tenantId, tally, null);
  const experts = onlyTenant(tenantId, await listExpertRows(client, tenantId), tally);
  const versions = onlyTenant(tenantId, await versionSummaryRows(client, tenantId), tally);
  const transitions = onlyTenant(tenantId, await allTransitions(client, tenantId), tally);
  return { experts, versions, chains: groupBy(transitions, (t) => t.expert_id), anchors };
}

export async function listExperts(deps: RegistryReadDeps, tenantId: string): Promise<ExpertSummary[]> {
  assertTenantId(tenantId);
  return readTx(deps, tenantId, async (client, tally) => {
    const data = await loadTenantData(client, tenantId, tally);
    const versionsByExpert = groupBy(data.versions, (v) => v.expert_id);
    return data.experts.map((expert): ExpertSummary => {
      const chain = data.chains.get(expert.expert_id) ?? [];
      const versions = (versionsByExpert.get(expert.expert_id) ?? []).map((v): VersionSummary => {
        const own = chain.filter((t) => t.version_id === v.version_id);
        return {
          version_id: v.version_id,
          previous_version_id: v.previous_version_id,
          state: effectiveState(data.anchors, v.version_id, stateOf(own.map((t) => t.kind))),
          risk_class: v.risk_class,
          claim_count: v.claim_count,
          source_count: v.source_count,
          registered_at: own.find((t) => t.kind === "registered")?.at_text ?? null,
          published_at: own.filter((t) => t.kind === "published").at(-1)?.at_text ?? null
        };
      });
      return { expert_id: expert.expert_id, domain: expert.domain, jurisdictions: [...expert.jurisdictions], scope_kind: expert.scope_kind, memory_space_id: expert.memory_space_id, versions };
    });
  });
}

export interface VersionDetail {
  readonly expert_id: string;
  readonly version_id: string;
  readonly domain: string;
  readonly jurisdictions: readonly string[];
  readonly scope_kind: string;
  readonly risk_class: string;
  readonly memory_space_id: RegistrySpace;
  readonly state: VersionState;
  readonly previous_version_id: string | null;
  readonly claim_count: number;
  readonly source_count: number;
  readonly freshness_window_days: number;
  readonly canonical_bytes: number;
  readonly compile_report_digest: string;
  readonly transitions: readonly TransitionSummary[];
}

/** Sammendraget av én re-verifisert versjon (aldri pakketeksten selv). */
export async function showVersion(deps: RegistryReadDeps, tenantId: string, versionId: string): Promise<VersionDetail> {
  assertTenantId(tenantId);
  return readTx(deps, tenantId, async (client, tally) => {
    const l = await loadVerified(client, tenantId, versionId, tally);
    return {
      expert_id: l.row.expert_id,
      version_id: l.row.version_id,
      domain: l.expert.domain,
      jurisdictions: [...l.expert.jurisdictions],
      scope_kind: l.expert.scope_kind,
      risk_class: l.row.risk_class,
      memory_space_id: l.row.memory_space_id,
      state: l.state,
      previous_version_id: l.row.previous_version_id,
      claim_count: l.row.claim_count,
      source_count: l.row.source_count,
      freshness_window_days: l.row.freshness_window_days,
      canonical_bytes: Buffer.byteLength(l.row.canonical_json, "utf8"),
      compile_report_digest: l.row.compile_report_digest,
      transitions: l.chain.filter((t) => t.version_id === l.row.version_id).map(summarize)
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Verifisering av hele registeret
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ExpertVerification {
  readonly expert_id: string;
  readonly ok: boolean;
  readonly versions_checked: number;
  readonly problems: readonly string[];
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly experts: readonly ExpertVerification[];
}

/**
 * Verifiserer kjeden (to uavhengige implementasjoner: databasefunksjonen og TypeScript-speilet) og HVER versjon (tekst, id, kolonner, projeksjoner) for én ekspert eller alle i tenanten. Kjeden verifiserer hver ekspert for seg: en
 * ødelagt kjede hos én ekspert påvirker ikke de andre. Skriver ingenting.
 */
export async function verifyRegistry(deps: RegistryReadDeps, tenantId: string, options: { readonly expert_id?: string } = {}): Promise<VerifyResult> {
  assertTenantId(tenantId);
  if (options.expert_id !== undefined && !EXPERT_ID.test(options.expert_id)) throw new RegistryError("invalid_input", "expert_id");
  return readTx(deps, tenantId, async (client, tally) => {
    const data = await loadTenantData(client, tenantId, tally);
    const selected = options.expert_id === undefined ? data.experts : data.experts.filter((e) => e.expert_id === options.expert_id);
    if (options.expert_id !== undefined && selected.length === 0) throw new RegistryError("expert_unknown");
    const versionsByExpert = groupBy(data.versions, (v) => v.expert_id);
    const experts: ExpertVerification[] = [];
    for (const expert of selected) {
      const problems: string[] = [];
      const chain = data.chains.get(expert.expert_id) ?? [];
      const broken = firstBrokenSeq(chain);
      if (broken !== null) problems.push(`chain_broken_ts:${safeToken(broken, 20)}`);
      const brokenInDb = await verifyInDatabase(client, tenantId, expert.expert_id);
      if (brokenInDb !== null) problems.push(`chain_broken_db:${safeToken(brokenInDb, 20)}`);
      if (chain.length === 0 || chain[0]?.kind !== "registered") problems.push("chain_without_registration");
      if (checkpointMismatch(data.anchors, expert.expert_id, chain)) problems.push("chain_checkpoint_mismatch");
      const versions = versionsByExpert.get(expert.expert_id) ?? [];
      for (const summary of versions) {
        const label = summary.version_id.slice(0, 17);
        if (!chain.some((t) => t.version_id === summary.version_id && t.kind === "registered")) problems.push(`${label}:not_registered`);
        if (data.anchors.recalled.has(summary.version_id) && !chain.some((t) => t.version_id === summary.version_id && t.kind === "recalled")) problems.push(`${label}:recall_anchor_without_transition`);
        const row = await findVersion(client, tenantId, summary.version_id);
        if (row === null) {
          problems.push(`${label}:version_unknown`);
          continue;
        }
        const verified = await verifyContent(client, tenantId, row, expert, tally);
        if (!verified.ok) problems.push(`${label}:${verified.problem}`);
      }
      experts.push({ expert_id: expert.expert_id, ok: problems.length === 0, versions_checked: versions.length, problems });
    }
    return { ok: experts.every((e) => e.ok), experts };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Katalog til ruteren
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Ferskhetsgrunnlaget til EN versjon, utledet av dens egne overganger (stigende `seq`). Publisering setter ALDRI `last_verified_at` (LB8): kun en `verified`-kontroll gjør det.
 * En feilet kontroll (`failed`) gjør enhver tidligere verifisering ugyldig: den slår `monitor_failed` på OG nullstiller `last_verified_at`, slik at en gammel dato aldri kan leses som «nylig verifisert» mens kontrollen står i feil. En senere `verified` setter ny dato
 * og slår både `monitor_failed` og `source_changed_since_verified` av. `source_changed` slår kun kildeflagget på (datoen står) og gjelder til neste `verified`. `recalled` er endelig og uavhengig av rekkefølgen.
 */
export function freshnessSnapshotOf(transitions: ReadonlyArray<{ readonly kind: TransitionKind; readonly freshness_outcome: FreshnessOutcome | null; readonly at_text: string }>, windowDays: number): FreshnessSnapshot {
  let recalled = false;
  let lastVerified: string | null = null;
  let monitorFailed = false;
  let sourceChanged = false;
  for (const t of transitions) {
    if (t.kind === "recalled") recalled = true;
    else if (t.kind === "freshness_checked") {
      if (t.freshness_outcome === "verified") {
        lastVerified = t.at_text;
        monitorFailed = false;
        sourceChanged = false;
      } else if (t.freshness_outcome === "failed") {
        monitorFailed = true;
        lastVerified = null;
      } else if (t.freshness_outcome === "source_changed") sourceChanged = true;
    }
  }
  return { recalled, last_verified_at: lastVerified, window_days: windowDays, monitor_failed: monitorFailed, source_changed_since_verified: sourceChanged };
}

/** Tidligste lisensutløp blant kildene (null uten noe): ruteren avviser pakken som `rights_expired` når tidspunktet er passert. */
function earliestExpiry(pack: ExpertPack): string | null {
  let best: string | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const source of pack.sources) {
    const at = source.rights.license_expires_at;
    if (at === null) continue;
    const ms = Date.parse(at);
    // en dato som ikke kan tolkes behandles som allerede utløpt (fail-closed)
    const effective = Number.isNaN(ms) ? 0 : ms;
    if (effective < bestMs) {
      bestMs = effective;
      best = Number.isNaN(ms) ? new Date(0).toISOString() : at;
    }
  }
  return best;
}

function catalogEntryOf(pack: ExpertPack, published: TransitionDbRow, chain: readonly TransitionDbRow[], now: Date, recalledByAnchor: boolean): unknown {
  const own = chain.filter((t) => t.version_id === published.version_id);
  const freshness = freshnessSnapshotOf(own, pack.expert.freshness_window_days);
  return {
    expert_id: pack.expert.expert_id,
    version_id: published.version_id,
    domain: pack.expert.domain,
    jurisdictions: [...pack.expert.jurisdictions],
    risk_class: pack.expert.risk_class,
    scope: pack.expert.scope,
    published: true,
    published_at: published.at_text,
    rights_ceiling: deriveMaxPackScope(pack, now),
    rights_valid_until: earliestExpiry(pack),
    freshness: recalledByAnchor ? { ...freshness, recalled: true } : freshness
  };
}

export interface CatalogResult {
  readonly entries: readonly CatalogEntry[];
  /** Eksperter som ble utelatt fordi noe ikke kunne verifiseres (lukket årsak; aldri tekst). */
  readonly dropped: ReadonlyArray<{ readonly expert_id: string; readonly reason: string }>;
}

/**
 * Katalogen til `routeExperts`: ÉN oppføring per ekspert, for den NYESTE publiserte versjonen (høyeste `seq` blant `published`-overgangene). Ingen reserve: er den nyeste versjonen tilbakekalt, står den i katalogen med `recalled: true` (ruteren avviser den,
 * og en eldre publisert versjon brukes ALDRI i stedet). Eksperter uten publisert versjon er ikke i katalogen. Hver oppføring bygges fra den re-verifiserte pakken og valideres mot `CatalogEntrySchema` FØR retur; kjeder eller versjoner som ikke kan
 * verifiseres utelates (fail closed) og gir en revisjonsrad.
 */
export async function buildCatalog(deps: RegistryReadDeps, tenantId: string): Promise<CatalogResult> {
  assertTenantId(tenantId);
  const now = deps.clock.now();
  return readTx(deps, tenantId, async (client, tally) => {
    const data = await loadTenantData(client, tenantId, tally);
    const entries: CatalogEntry[] = [];
    for (const expert of data.experts) {
      const chain = data.chains.get(expert.expert_id) ?? [];
      if (firstBrokenSeq(chain) !== null) {
        drop(tally, expert.expert_id, "chain_broken");
        continue;
      }
      // fjernet eller erstattet historikk (ankrene): eksperten utelates helt, så en eldre versjon aldri tar plassen
      if (checkpointMismatch(data.anchors, expert.expert_id, chain)) {
        drop(tally, expert.expert_id, "chain_checkpoint");
        continue;
      }
      const newest = chain.filter((t) => t.kind === "published").at(-1);
      if (newest === undefined) continue;
      const row = await findVersion(client, tenantId, newest.version_id);
      if (row === null) {
        drop(tally, expert.expert_id, "version_unknown");
        continue;
      }
      const verified = await verifyContent(client, tenantId, row, expert, tally);
      if (!verified.ok) {
        drop(tally, expert.expert_id, verified.problem);
        continue;
      }
      let candidate: unknown;
      try {
        candidate = catalogEntryOf(verified.pack, newest, chain, now, data.anchors.recalled.has(newest.version_id));
      } catch {
        drop(tally, expert.expert_id, "rights_unresolvable");
        continue;
      }
      const parsed = CatalogEntrySchema.safeParse(candidate);
      if (!parsed.success) {
        drop(tally, expert.expert_id, "invalid_entry");
        continue;
      }
      entries.push(parsed.data);
    }
    return { entries, dropped: [...tally.dropped] };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Tørrvalg (ruting uten pakketekst)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface PreviewRouteDeps extends RegistryReadDeps {
  readonly scopes: ScopeResolver;
}

export interface PreviewRouteRequest {
  readonly tenant_id: string;
  readonly person_id: string;
  /** Et `RouteTask` (ruteren validerer det; en ugyldig oppgave nektes lukket). */
  readonly task: unknown;
  /** Scopet svaret kan vises i (et `PackScope`). */
  readonly output_scope: string;
  readonly max_packs?: number;
}

export type RoutePreview = RouteDecision & { readonly dropped: CatalogResult["dropped"] };

/** Hva ruteren ville valgt for en person: kun id-er og avslagskoder, aldri pakketekst. Skriver ingenting. */
export async function previewRoute(deps: PreviewRouteDeps, request: PreviewRouteRequest): Promise<RoutePreview> {
  assertTenantId(request.tenant_id);
  const caller = await deps.scopes.routerCallerFor(request.tenant_id, request.person_id);
  const catalog = await buildCatalog(deps, request.tenant_id);
  const decision = routeExperts(request.task as RouteTask, catalog.entries, {
    now: deps.clock.now(),
    caller,
    output_scope: request.output_scope as PackScope,
    ...(request.max_packs === undefined ? {} : { max_packs: request.max_packs })
  });
  return { ...decision, dropped: catalog.dropped };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Rettighetsfiltrert eksport
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ExportOptions {
  readonly audience_scope?: PackScope;
  readonly audience_refs?: AudienceRefsInput;
  /** Kun planlegging: samme re-verifisering og filter, men INGEN revisjonsrad (ingenting skrives). Uten dette er eksporten en revisjonsført utlevering. */
  readonly dry_run?: boolean;
}

export interface ExportResult {
  readonly expert_id: string;
  readonly version_id: string;
  readonly state: VersionState;
  /** Den filtrerte pakken, eller `null` når ingenting gjenstår. En kilde uten eksportrett er IKKE med. */
  readonly pack: ExpertPack | null;
  /** Revisjonsutdata til INTERN bruk: serialiseres aldri inn i en eksportert pakke og vises kun som tellere. */
  readonly excluded: readonly ExcludedItem[];
  /** WP-EX4: hva brukskontrollen fant (kun regelnavn fra den lukkede listen og antall, aldri id-er eller innhold); `null` med flagget AV. */
  readonly verification: ExportVerification | null;
}

export interface ExportVerification {
  readonly withheld_rules: readonly string[];
  readonly warnings: Readonly<Record<string, number>>;
}

/** WP-EX4: eksport krever et uttrykkelig valg av verifikasjon (`"off"` eller portene). */
export interface ExportDeps extends RegistryReadDeps {
  readonly verification: RegistryVerification;
}

/**
 * Eksporterer en re-verifisert versjon gjennom rettighetsfilteret (`exportPack`): en kilde (og det som avledes fra den) uten eksportrett mangler i resultatet. En tilbakekalt versjon eksporteres ikke. Eksporten er en revisjonsført utlevering (klasse B):
 * revisjonsraden skrives i SAMME transaksjon som lesingen og bærer kun tellere. Avslår verifikasjonen (flagget PÅ), skrives en egen avslagsrad.
 */
export async function exportVersion(deps: ExportDeps, tenantId: string, versionId: string, actor: ActorInput, options: ExportOptions = {}): Promise<ExportResult> {
  assertTenantId(tenantId);
  actorMetaOf(actor);
  const verification = verificationModeOf(deps.verification);
  try {
    if (verification === "invalid") throw new RegistryError("verification_unavailable", "config");
    return await exportVerified(deps, tenantId, versionId, actor, verification, options);
  } catch (error) {
    const refusedByVerification = isRegistryError(error) && (error.code === "verification_rejected" || error.code === "verification_unavailable");
    if (refusedByVerification && options.dry_run !== true) await auditExportDenied(deps, tenantId, versionId, actor, error);
    throw error;
  }
}

/** WP-EX4: samme kontroll ved bruk som alle andre brukssteder kaller (`checkPackForUse`); kan den ikke kjøres, nektes utleveringen. */
function withheldForUse(pack: ExpertPack, verification: Exclude<RegistryVerification, "off">, now: Date): { held: PackUseWithheld; summary: ExportVerification } {
  let check: PackUseCheck;
  try {
    check = checkPackForUse(pack, { now, support: verification.support });
  } catch {
    throw new RegistryError("verification_unavailable", "error");
  }
  if (check.withheld.pack_blocked) throw new RegistryError("verification_rejected", "pack_injected");
  const warnings: Record<string, number> = {};
  for (const w of check.warnings) warnings[w.rule] = (warnings[w.rule] ?? 0) + 1;
  return { held: check.withheld, summary: { withheld_rules: distinctRules(check), warnings } };
}

/** Best effort: avslaget står uansett, og raden bærer kun koder og versjons-ID-en. */
async function auditExportDenied(deps: RegistryReadDeps, tenantId: string, versionId: string, actor: ActorInput, refusal: RegistryError): Promise<void> {
  try {
    await inRegistryTx(deps.pool, tenantId, BOTH_SPACES, async (client) => {
      await writeAudit(
        client,
        { tenant_id: tenantId, person_id: actor.person_id },
        {
          type: "expertise.export_denied",
          decision: "deny",
          reason: refusal.code,
          tool_id: "expertise",
          action: "export_version",
          capability_class: "B",
          payload: { version_id: VERSION_ID.test(versionId) ? versionId : "invalid", code: refusal.code, detail: refusal.detail },
          ...(actor.task_id === undefined || actor.task_id === null ? {} : { task_id: actor.task_id })
        }
      );
    });
  } catch {
    return;
  }
}

async function exportVerified(deps: ExportDeps, tenantId: string, versionId: string, actor: ActorInput, verification: RegistryVerification, options: ExportOptions): Promise<ExportResult> {
  const now = deps.clock.now();
  return readTx(deps, tenantId, async (client, tally) => {
    const l = await loadVerified(client, tenantId, versionId, tally);
    if (l.state === "recalled") throw new RegistryError("version_recalled");
    // WP-EX4: versjoner registrert uten verifikasjon kan bære materiale porten ville stoppet: det holdes tilbake ved eksport. Fjernet kompileringen noe, kan ord være limt sammen så skanneren ikke ser dem; da leveres ingenting.
    if (verification !== "off") {
      const changed = compileRefusalOf(l.row, now);
      if (changed !== null) throw new RegistryError(changed.code, changed.detail);
    }
    const use = verification === "off" ? null : withheldForUse(l.pack, verification, now);
    const held = use?.held ?? null;
    const filtered = exportPack(l.pack, {
      now,
      ...(options.audience_scope === undefined ? {} : { audience_scope: options.audience_scope }),
      ...(options.audience_refs === undefined ? {} : { audience_refs: options.audience_refs }),
      ...(held === null ? {} : { exclude_sources: held.sources, exclude_items: held.items })
    });
    const byKind: Record<string, number> = {};
    for (const item of filtered.excluded) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
    if (options.dry_run !== true) {
      await writeAudit(
        client,
        { tenant_id: tenantId, person_id: actor.person_id },
        {
          type: "expertise.version_exported",
          decision: "allow",
          tool_id: "expertise",
          action: "export_version",
          capability_class: "B",
          payload: {
            expert_id: l.row.expert_id,
            version_id: l.row.version_id,
            audience_scope: options.audience_scope ?? l.pack.expert.scope.kind,
            included_claims: filtered.pack?.claims.length ?? 0,
            included_sources: filtered.pack?.sources.length ?? 0,
            excluded_count: filtered.excluded.length,
            excluded_by_kind: byKind,
            ...(held === null ? {} : { verification: "on" })
          },
          ...(actor.task_id === undefined || actor.task_id === null ? {} : { task_id: actor.task_id })
        }
      );
    }
    return { expert_id: l.row.expert_id, version_id: l.row.version_id, state: l.state, pack: filtered.pack, excluded: filtered.excluded, verification: use?.summary ?? null };
  });
}
