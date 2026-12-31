import type pg from "pg";
import { containsSecret, scanStructuredForSecrets, writeAudit } from "@jarvis/core";
import {
  CanonicalizationError, canonicalPackJson, compileDraftPack, parseExpertPack, verifyExpertPack, versionIdOf,
  type CompileReport, type ExpertPack, type QuarantinedText, type VerificationReport
} from "./expertise-adapter.ts";
import { isDriverError, isRegistryError, mapDatabaseError, type RegistryErrorCode } from "./errors.ts";
import { compileReportDigest, identityDifference, packFacts, projectClaims, projectSources, type PackFacts } from "./projections.ts";
import type { RegistryClock, RegistryVerification, ScopeResolver } from "./ports.ts";
import {
  findExpert, findExpertSpace, findTransitionByKey, findVersion, inRegistryTx, insertClaims, insertExpert, insertSources, insertTransition, insertVersion, lockExpert, spaceForScope, versionExistsForExpert,
  type RegistrySpace
} from "./store.ts";
import { actorMetaOf, assertIdempotencyKey, assertTenantId, draftLimitExceeded, safeToken, type ActorInput, type DraftLimit } from "./validate.ts";
import { distinctRules, verificationModeOf } from "./verify-gate.ts";

/**
 * WP-EX0b: skrivestien for en ekspertversjon (`registerVersion`). Registeret kompilerer SELV (et «ferdig kompilert»-flagg fra innsenderen finnes ikke), parser med `parseExpertPack`, regner `versionIdOf`, og lagrer `canonicalPackJson` (SAMME bytes som hashes)
 * pluss projeksjonene i ÉN transaksjon sammen med revisjonen. Ingenting overskrives: en ny versjon er en KANDIDAT (X47). Pakketekst er ubetrodd DATA og havner aldri i en feil, en revisjon eller en logg: resultatet bærer kun lukkede koder, tellere
 * og avtrykk. Alle databasefeil kommer ut som lukkede `RegistryError`-koder (aldri databasens tekst).
 */
export interface RegistryWriteDeps {
  readonly pool: pg.Pool;
  readonly scopes: ScopeResolver;
  readonly clock: RegistryClock;
  /** WP-EX4: `"off"` (flagget `JARVIS_EXPERT_VERIFY` av) eller portene. Med verifikasjon på lagres aldri injisert eller rettighetsugyldig materiale. */
  readonly verification: RegistryVerification;
}

export const MAX_PACK_BYTES = 2_097_152;
const EMPIRE_KIND = "empire";

export interface RegisterRequest extends ActorInput {
  readonly tenant_id: string;
  /** Utkastet slik det kom (ubetrodd). Kompileres alltid. */
  readonly draft: unknown;
  /** Karantenekildene pakken er bygget fra: pakken kan ikke inneholde ordrette utdrag av dem. */
  readonly quarantined?: readonly QuarantinedText[];
  /** Valgfri nøkkel for trygg gjentakelse. Standard er `register:<version_id>`. Samme nøkkel med annet innhold er `idempotency_conflict`. */
  readonly idempotency_key?: string;
  /** Kun planlegging: samme kontroller, ingen skriving (heller ikke revisjon). */
  readonly dry_run?: boolean;
}

export interface CompileSummary {
  readonly fields_scanned: number;
  readonly invisible_stripped: number;
  readonly neutralized_fields: number;
  readonly rejected_fields: number;
  readonly security_event: boolean;
  readonly verbatim_checked: boolean;
}

export interface RegistrationPlan {
  readonly expert_id: string;
  readonly version_id: string;
  readonly domain: string;
  readonly new_expert: boolean;
  readonly previous_version_id: string | null;
  readonly claim_count: number;
  readonly source_count: number;
  readonly scope_kind: string;
  readonly risk_class: string;
  readonly memory_space_id: RegistrySpace;
  readonly canonical_bytes: number;
  readonly compile: CompileSummary;
}

export interface ViolationSummary {
  readonly stage: string;
  readonly path: string;
  readonly detail: string;
}

export type RegisterResult =
  | { readonly ok: true; readonly outcome: "would_register" | "registered" | "already_registered"; readonly plan: RegistrationPlan }
  | { readonly ok: false; readonly code: RegistryErrorCode; readonly detail: string | null; readonly violations: readonly ViolationSummary[]; readonly security_event: boolean };

const MAX_VIOLATIONS_REPORTED = 50;

const compileSummary = (report: CompileReport): CompileSummary => ({
  fields_scanned: report.fields_scanned,
  invisible_stripped: report.invisible_stripped,
  neutralized_fields: report.neutralized.length,
  rejected_fields: report.rejected.length,
  security_event: report.security_event,
  verbatim_checked: report.verbatim_checked
});

/** Intern avvisning. Feltet heter bevisst IKKE `code`: `inRegistryTx` tolker ethvert unntak med en `code`-streng som en databasefeil. */
class Rejection extends Error {
  constructor(readonly reason: RegistryErrorCode, readonly detail: string | null, readonly violations: readonly ViolationSummary[] = [], readonly securityEvent = false) {
    super(reason);
  }
}

const reject = (reason: RegistryErrorCode, detail?: string): never => {
  throw new Rejection(reason, detail === undefined ? null : detail);
};

interface Prepared {
  readonly pack: ExpertPack;
  readonly canonical: string;
  readonly version_id: string;
  readonly facts: PackFacts;
  readonly space: RegistrySpace;
  readonly report: CompileReport;
}

/**
 * En pakke som ikke lar seg kanonisere (f.eks. et enslig surrogat i en tekst, som ikke har noen entydig UTF-8-form) er et innholdsproblem i pakken: lukket avvisning, ikke en lagringsfeil og ikke en kastet feil. Alt annet kastes videre (en programmeringsfeil skal
 * komme høylytt frem).
 */
function canonicalized<T>(compute: () => T): T {
  try {
    return compute();
  } catch (error) {
    if (error instanceof CanonicalizationError) return reject("compile_rejected", "canonical");
    throw error;
  }
}

/**
 * WP-EX4: varig lagring av injisert eller rettighetsugyldig materiale (eller med rådata som ikke stemmer) nektes; uavhengig støtte, datoer og konklusjoner er publiseringens krav. Kompileringen FJERNER instruksjonslignende setninger og usynlige
 * tegn før den strenge kontrollen; med verifikasjonen på avvises utkastet da i stedet for å lagre en «renset» versjon, med feltstiene (aldri teksten).
 */
function verifyStorage(pack: ExpertPack, verification: Exclude<RegistryVerification, "off">, now: Date, quarantined: readonly QuarantinedText[] | undefined, compile: CompileReport): void {
  let report: VerificationReport;
  try {
    report = verifyExpertPack(pack, { now, support: verification.support, stage: "storage", ...(quarantined === undefined ? {} : { captures: quarantined }) });
  } catch {
    return reject("verification_unavailable", "error");
  }
  const violation = (path: string, detail: string): ViolationSummary => ({ stage: "verification", path: safeToken(path, 120), detail: safeToken(detail, 80) });
  const violations = [
    ...compile.neutralized.map((n) => violation(n.path, n.findings[0] ?? "injection")),
    ...compile.stripped_paths.map((path) => violation(path, "invisible_characters")),
    ...report.findings.map((f) => violation(f.path, f.rule))
  ].slice(0, MAX_VIOLATIONS_REPORTED);
  if (violations.length === 0) return;
  const injected = compile.security_event || report.findings.some((f) => f.rule === "injection_detected" || f.rule === "capture_injection");
  const detail = compile.security_event ? "security_event" : compile.stripped_paths.length > 0 ? "invisible_characters" : (distinctRules(report)[0] ?? null);
  throw new Rejection("verification_rejected", detail, violations, injected);
}

/** Ren del (ingen database): strukturgrenser, hemmelighetsvakt, egen kompilering, parsing, kanonisk tekst, avtrykk og de strukturelle avvisningene. */
function prepare(draft: unknown, now: Date, quarantined: readonly QuarantinedText[] | undefined, verification: RegistryVerification): Prepared {
  // FØRST: de strukturelle grensene (liste- og tellergrenser, nodetak, dybde). De er billige og avbrytes ved første brudd, så hverken skanneren eller kompileringen kan påføres arbeid som avhenger av utkastets størrelse.
  let exceeded: DraftLimit | null;
  try {
    exceeded = draftLimitExceeded(draft);
  } catch {
    // et utkast som ikke lar seg lese (kastende egenskap, tilbakekalt proxy) kan ikke vurderes: lukket avvisning
    return reject("invalid_input", "scan_failed");
  }
  if (exceeded !== null) return reject("pack_too_large", exceeded);

  let secretFindings: number;
  try {
    secretFindings = scanStructuredForSecrets(draft).findings.length;
  } catch {
    return reject("invalid_input", "scan_failed");
  }
  // Lag 1 av hemmelighetsvakten (utkastet FØR kompilering; lag 2 står under, lag 3 i `store.insertVersion`). Funnet gjengis aldri (hverken type, sti eller verdi): kun at pakken ble avvist.
  if (secretFindings > 0) return reject("secret_in_pack");

  const compiled = compileDraftPack(draft, quarantined === undefined ? { now } : { now, quarantined });
  if (!compiled.ok) {
    const violations = compiled.violations.slice(0, MAX_VIOLATIONS_REPORTED).map((v) => ({ stage: safeToken(v.stage, 24), path: safeToken(v.path, 120), detail: safeToken(v.detail, 80) }));
    throw new Rejection("compile_rejected", null, violations, compiled.report.security_event);
  }
  const parsed = parseExpertPack(compiled.pack);
  if (!parsed.ok) return reject("compile_rejected", "schema");
  const pack = parsed.pack;
  // kanonisk tekst og versjons-ID under ÉN vakt (versjons-ID-en kanoniserer den samme pakken på nytt og kan ikke feile når den første lyktes, men hører likevel hjemme under samme vakt)
  const { canonical, versionId } = canonicalized(() => ({ canonical: canonicalPackJson(pack), versionId: versionIdOf(pack) }));
  if (Buffer.byteLength(canonical, "utf8") > MAX_PACK_BYTES) return reject("pack_too_large");
  // Lag 2 av hemmelighetsvakten: IKKE overflødig. Det fanger tekst som først blir sammenhengende etter kompileringen, og dry-run når aldri lag 3. Samme lukkede svar som lag 1 (ingen detalj).
  if (containsSecret(canonical)) return reject("secret_in_pack");
  // `empire` har ingen id-kilde før MCE1/MCE2, og en kilde med `share_ref` er en kryss-organisasjonsdeling som ikke kan løses her: begge avvises lukket (aldri en stille lagring av en referanse som ikke kan bevises).
  if (pack.expert.scope.kind === EMPIRE_KIND) return reject("scope_unresolvable", "unsupported_kind");
  if (pack.sources.some((s) => s.share_ref !== null)) return reject("scope_unresolvable", "share_ref");
  if (verification !== "off") verifyStorage(pack, verification, now, quarantined, compiled.report);
  const facts = packFacts(pack);
  return { pack, canonical, version_id: versionId, facts, space: spaceForScope(facts.scope_kind), report: compiled.report };
}

const planOf = (p: Prepared, newExpert: boolean): RegistrationPlan => ({
  expert_id: p.facts.expert_id,
  version_id: p.version_id,
  domain: p.facts.domain,
  new_expert: newExpert,
  previous_version_id: p.facts.previous_version_id,
  claim_count: p.facts.claim_count,
  source_count: p.facts.source_count,
  scope_kind: p.facts.scope_kind,
  risk_class: p.facts.risk_class,
  memory_space_id: p.space,
  canonical_bytes: Buffer.byteLength(p.canonical, "utf8"),
  compile: compileSummary(p.report)
});

const registerKey = (versionId: string): string => `register:${versionId}`;

/**
 * Registrerer (eller planlegger) en ny ekspertversjon. Rekkefølgen er bevisst: hemmelighetsvakt og kompilering FØR databasen, deretter identitet/forrige-versjon/idempotens under ekspertlåsen, deretter innsettingene og revisjonen i samme transaksjon.
 * Resultatet er alltid et lukket objekt: forventede avvisninger OG databasefeil gir `ok: false` med en kode fra den lukkede listen (programmeringsfeil kastes).
 */
export async function registerVersion(deps: RegistryWriteDeps, request: RegisterRequest): Promise<RegisterResult> {
  let denied: Rejection;
  try {
    assertTenantId(request.tenant_id);
    const meta = actorMetaOf(request);
    if (request.idempotency_key !== undefined) assertIdempotencyKey(request.idempotency_key);
    const verification = verificationModeOf(deps.verification);
    if (verification === "invalid") return reject("verification_unavailable", "config");
    const prepared = prepare(request.draft, deps.clock.now(), request.quarantined, verification);
    const scope = await deps.scopes.resolve(request.tenant_id, prepared.pack.expert.scope);
    if (!scope.ok) return reject("scope_unresolvable");
    const key = request.idempotency_key ?? registerKey(prepared.version_id);

    // Identiteten gjelder på tvers av de to minnerommene. Skrivetransaksjonen under er smal (kun pakkens eget rom) og ser ikke en ekspert med samme id i det ANDRE rommet; derfor slås eksperten opp i en egen, liten lesetransaksjon med begge rom,
    // FØR skrivingen og FØR dry-run-grenen: dry-run og ekte kjøring gir samme lukkede svar, og ingenting skrives. Primærnøkkelen på `experts` er siste skanse (`mapDatabaseError`) for en registrering i det andre rommet mellom oppslaget og skrivingen.
    const existingSpace = await findExpertSpace(deps.pool, request.tenant_id, prepared.facts.expert_id);
    if (existingSpace !== null && existingSpace !== prepared.space) return reject("expert_identity_mismatch", "space");

    return await inRegistryTx(deps.pool, request.tenant_id, [prepared.space], async (client): Promise<RegisterResult> => {
      const f = prepared.facts;
      await lockExpert(client, request.tenant_id, f.expert_id);

      // samme nøkkel brukt for annet innhold: konflikt. Samme innhold = samme rad (versjons-ID-en er innholdsadressert), uansett nøkkel.
      const byKey = await findTransitionByKey(client, request.tenant_id, key);
      if (byKey !== null && byKey.version_id !== prepared.version_id) return reject("idempotency_conflict");
      if ((await findVersion(client, request.tenant_id, prepared.version_id)) !== null) return { ok: true, outcome: "already_registered", plan: planOf(prepared, false) };

      const expert = await findExpert(client, request.tenant_id, f.expert_id);
      if (expert === null) {
        // første versjon: ingen forgjenger kan finnes
        if (f.previous_version_id !== null) return reject("previous_not_found");
      } else {
        const difference = identityDifference(expert, f, prepared.space);
        if (difference !== null) return reject("expert_identity_mismatch", difference);
        if (f.previous_version_id === null) return reject("previous_required");
        if (!(await versionExistsForExpert(client, request.tenant_id, f.expert_id, f.previous_version_id))) return reject("previous_not_found");
      }
      const plan = planOf(prepared, expert === null);
      if (request.dry_run === true) return { ok: true, outcome: "would_register", plan };

      if (expert === null) await insertExpert(client, request.tenant_id, f, prepared.space, meta);
      await insertVersion(client, request.tenant_id, { facts: f, version_id: prepared.version_id, canonical_json: prepared.canonical, space: prepared.space, compile_report_digest: compileReportDigest(prepared.report), meta });
      await insertClaims(client, request.tenant_id, { version_id: prepared.version_id, expert_id: f.expert_id, space: prepared.space, claims: projectClaims(prepared.pack), meta });
      await insertSources(client, request.tenant_id, { version_id: prepared.version_id, expert_id: f.expert_id, space: prepared.space, sources: projectSources(prepared.pack), meta });
      const transition = await insertTransition(client, request.tenant_id, { expert_id: f.expert_id, version_id: prepared.version_id, space: prepared.space, kind: "registered", idempotency_key: key, meta });
      await writeAudit(
        client,
        { tenant_id: request.tenant_id, person_id: request.person_id },
        {
          type: "expertise.version_registered",
          decision: "allow",
          tool_id: "expertise",
          action: "register_version",
          capability_class: "B",
          payload: {
            expert_id: f.expert_id,
            version_id: prepared.version_id,
            previous_version_id: f.previous_version_id,
            new_expert: expert === null,
            claim_count: f.claim_count,
            source_count: f.source_count,
            scope_kind: f.scope_kind,
            risk_class: f.risk_class,
            memory_space_id: prepared.space,
            compile_report_digest: compileReportDigest(prepared.report),
            neutralized_fields: prepared.report.neutralized.length,
            security_event: prepared.report.security_event,
            transition_seq: transition.seq,
            entry_hash: transition.entry_hash
          },
          ...(meta.task_id === null ? {} : { task_id: meta.task_id })
        }
      );
      return { ok: true, outcome: "registered", plan };
    });
  } catch (error) {
    // en databasefeil fra et port-kall utenfor transaksjonen (f.eks. scope-oppslaget) oversettes også: databasens tekst gjengis aldri
    const mapped = isDriverError(error) ? mapDatabaseError(error) : error;
    if (mapped instanceof Rejection) denied = mapped;
    else if (isRegistryError(mapped)) denied = new Rejection(mapped.code, mapped.detail);
    else throw error;
  }
  if (request.dry_run !== true) await auditDenied(deps, request, denied);
  return { ok: false, code: denied.reason, detail: denied.detail, violations: denied.violations, security_event: denied.securityEvent };
}

/**
 * Revisjon av en avvisning (best effort: en feil i revisjonen skjuler aldri avvisningen). Bærer KUN den lukkede koden, tellere og ev. sikkerhetshendelsesflagget (aldri pakketekst eller funn). Et avslag fra verifikasjonen har i tillegg
 * feltstiene (lukkede token fra pakkens faste struktur, høyst 20). Ugyldig tenant/aktør gir ingen revisjon (det er input som ikke kan merkes), og et funn av hemmelighet gir en revisjon uten noe fra pakken.
 */
async function auditDenied(deps: RegistryWriteDeps, request: RegisterRequest, denied: Rejection): Promise<void> {
  try {
    assertTenantId(request.tenant_id);
    actorMetaOf(request);
    await inRegistryTx(deps.pool, request.tenant_id, ["personal", "business"], async (client) => {
      await writeAudit(
        client,
        { tenant_id: request.tenant_id, person_id: request.person_id },
        {
          type: "expertise.import_denied",
          decision: "deny",
          reason: denied.reason,
          tool_id: "expertise",
          action: "register_version",
          capability_class: "B",
          payload: {
            code: denied.reason,
            detail: denied.detail,
            violation_count: denied.violations.length,
            security_event: denied.securityEvent,
            ...(denied.reason === "verification_rejected" ? { fields: [...new Set(denied.violations.map((v) => v.path))].slice(0, 20) } : {})
          }
        }
      );
    });
  } catch {
    /* revisjonen av en avvisning er best effort */
  }
}
