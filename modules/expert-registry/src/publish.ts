import { randomUUID } from "node:crypto";
import type pg from "pg";
import { writeAudit } from "@jarvis/core";
import { ANCHOR_TYPES, anchorRecord, anchorsOf, checkpointMismatch } from "./anchors.ts";
import { evaluatePublication, runInjectionReview, sha256Hex, strengthenPolicy, verifyExpertPack, type EvalDossier, type ExpertPack, type InjectionReviewer, type QuarantinedText, type VerificationReport } from "./expertise-adapter.ts";
import { firstBrokenSeq, stateOf } from "./chain.ts";
import { assertModelsRegistered, assertRefsResolve, assertTaskContent, evaluateWithChain, loadAcceptedChain, parseDossier, parseSubmission, EVAL_ENVELOPE_SCHEMA } from "./evals.ts";
import { RegistryError, isRegistryError } from "./errors.ts";
import { PROFESSIONAL_FAMILIES, professionalVerdict, type DomainFamily } from "./professional.ts";
import type { ConstitutionCheck, ConstitutionGatePort, ModelCatalogPort, PublicationAuthorityPort, PublicationProof, PublicationRequest, RegistryClock, RegistryVerification, ScopeResolver } from "./ports.ts";
import { loadVersion, type LoadedVersion } from "./reader.ts";
import { anchorRows, chainRows, inRegistryTx, insertAcceptedSuite, insertTransition, latestDossierRow, lockExpert, type EvalRow } from "./store.ts";
import { acceptedSuiteEnvelope, type AcceptedSuite, type TaskContentRow } from "./suite-chain.ts";
import { actorMetaOf, assertTenantId, type ActorInput } from "./validate.ts";
import { compileRefusalOf, distinctRules, verificationModeOf } from "./verify-gate.ts";
import { Denial, runWrite, versionPayload, writeAnchoredAudit, type Denied } from "./write-common.ts";

/**
 * WP-EX0b del b (punkt 7, D-Q7 a): den ENE publiseringsveien. ALLTID en enhetssignert v2-godkjenning (også for eieren og uavhengig av api/worker sine innstillinger). Rekkefølgen er FAST og fail-closed, hver nekt har egen kode og revisjon:
 *  (i)   konstitusjonen verifiseres FERSKT i dette kallet (aldri en cachet oppstartsstatus);
 *  (ii)  den lagrede teksten lastes, parses og avtrykket regnes på nytt (og versjonen er hverken tilbakekalt eller allerede publisert);
 *  (iii) `evaluatePublication` for pakkens eget scope (målscopet kan ikke settes til noe annet: scope-utvidelse er en ny pakkeversjon);
 *        med `JARVIS_EXPERT_VERIFY` på (WP-EX4) deretter verifikasjonen av kilder, rettigheter, støtte, konklusjoner og injeksjon med rådata for HVER kilde, og (etter (v)) den valgfrie modellbaserte injeksjonskontrollen;
 *  (iv)  det NYESTE eval-dossieret, med medlemskap og modellkatalog kontrollert på nytt, registerets egen suite-kjede og NÅ-tid;
 *  (v)   fagpersonregelen for høy risiko i jus/skatt/medisin;
 *  (vi)  autoritetsporten verifiserer og FORBRUKER v2-godkjenningen (registeret har ingen signaturkode);
 *  (vii) `published`-overgangen med hele beviset, suite-kjeden og revisjonen i ÉN transaksjon under ekspertlåsen. Feiler (vii) etter forbruket, er godkjenningen BRENT: en ny må signeres.
 * Ingen HTTP-rute, ingen modellverktøy og ingen jobb har noen vei hit.
 */
export interface PublishDeps {
  readonly pool: pg.Pool;
  readonly scopes: ScopeResolver;
  readonly clock: RegistryClock;
  readonly models: ModelCatalogPort;
  readonly constitution: ConstitutionGatePort;
  readonly authority: PublicationAuthorityPort;
  /** WP-EX4: `"off"` (flagget av) = publisering som før; ellers må verifikasjonen bestå før godkjenningen noensinne spørres. */
  readonly verification: RegistryVerification;
}

export interface PublishRequest extends ActorInput {
  readonly tenant_id: string;
  readonly version_id: string;
  /** Standard: pakkens eget scope. Noe annet nektes. */
  readonly target_scope?: string;
  /** WP-EX4: rådata-håndtak for HVER kilde (`quarantineRawText`); kreves når verifikasjonen er på. Teksten lagres aldri. */
  readonly quarantined?: readonly QuarantinedText[];
  /** Den signerte v2-godkjenningen (ubetrodd; autoritetsporten validerer den). */
  readonly approval: unknown;
  /** Kjører (i)-(v) og stopper FØR autoriteten: ingenting forbrukes eller skrives. */
  readonly dry_run?: boolean;
}

export type PreparePublicationRequest = Omit<PublishRequest, "approval" | "dry_run">;

export interface PublicationPlan {
  readonly expert_id: string;
  readonly version_id: string;
  readonly target_scope: string;
  readonly risk_class: string;
  readonly domain: string;
  readonly family: DomainFamily | null;
  /** Jus, skatt eller medisin: fagpersonkravet (LB6) gjelder når pakkens forfatter har erklært risikoklasse `high`. */
  readonly professional_family: boolean;
  /** Tilbakekalte versjoner av samme ekspert som er NYERE enn denne (tom: ingen). Publisering gir da en eldre versjon plassen: et varsel, aldri en sperre. */
  readonly newer_recalled: readonly string[];
  /** Den publiserte, ikke tilbakekalte versjonen ruteren bruker NÅ, når den er NYERE enn denne (null: ingen). Publisering bytter da til en ELDRE versjon: et varsel, aldri en sperre. */
  readonly newer_published: string | null;
  readonly dossier_digest: string;
  readonly constitution_version: number;
  readonly constitution_digest: string;
}

export type PublishResult =
  | { readonly ok: true; readonly outcome: "published"; readonly plan: PublicationPlan; readonly seq: string }
  | { readonly ok: true; readonly outcome: "would_publish"; readonly plan: PublicationPlan }
  | Denied;
export type PreparePublicationResult = { readonly ok: true; readonly publication: PublicationRequest; readonly plan: PublicationPlan } | Denied;

const NONCE_ON_ROW = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const DEVICE_ON_ROW = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[a-f0-9]{64}$/;

/** Et felt fra den ubetrodde godkjenningen, KUN til å velge avslagskode og til å unngå at en godkjenning brennes på en rad databasen ikke kan lagre. */
function peek(approval: unknown, field: "nonce" | "approving_device_id"): string | null {
  if (approval === null || typeof approval !== "object" || !Object.hasOwn(approval, field)) return null;
  const value = (approval as Record<string, unknown>)[field];
  return typeof value === "string" ? value : null;
}

interface Checked {
  readonly loaded: LoadedVersion;
  readonly publication: PublicationRequest;
  readonly plan: PublicationPlan;
  readonly dossier: EvalDossier;
  readonly task_content: readonly TaskContentRow[];
  readonly chain_key: string;
  /** `null` når verifikasjonen er av (revisjonen får da ingen nye felt). */
  readonly verification: { readonly captures: number; readonly model_review: readonly string[] | null } | null;
}

/** WP-EX4: kilder, rettigheter, støtte, konklusjoner og injeksjon; rådata for hver kilde kreves. Et funn nekter med regelnavnene (aldri innhold). */
function assertVerified(pack: ExpertPack, verification: Exclude<RegistryVerification, "off">, now: Date, quarantined: readonly QuarantinedText[] | undefined): void {
  let report: VerificationReport;
  try {
    report = verifyExpertPack(pack, { now, support: verification.support, captures: quarantined ?? [], require_captures: true });
  } catch {
    throw new Denial("verification_unavailable", "error");
  }
  if (report.ok) return;
  const rules = distinctRules(report);
  throw new Denial("verification_rejected", rules[0], { rules: rules.slice(0, 20), finding_count: report.findings.length });
}

/** WP-EX4: den valgfrie modellbaserte injeksjonskontrollen fra en annen leverandør enn byggerens. Alt annet enn et rent, uavhengig svar nekter. */
async function assertReviewed(pack: ExpertPack, reviewer: InjectionReviewer, builderProviders: readonly string[]): Promise<readonly string[]> {
  const result = await runInjectionReview(pack, reviewer, { builder_providers: builderProviders, canary_seed: randomUUID() });
  if (!result.ok) {
    throw new Denial(result.outcome === "flagged" ? "injection_review_rejected" : "injection_review_unavailable", result.outcome, { outcome: result.outcome, flagged_count: result.flagged.length });
  }
  return result.reviewers.map((r) => `${r.provider}/${r.model}`);
}

const chainKey = (chain: readonly AcceptedSuite[]): string => JSON.stringify([...chain].map((c) => [c.suite_id, c.suite_version, c.suite_digest, c.task_content_digest]).sort());

type HistoryRow = { readonly seq: string; readonly kind: string; readonly version_id: string };

/** De tilbakekalte versjonene (rader OG ankre) i ÉN eksperts kjede, og registreringsrekkefølgen. En versjon uten registreringsrad regnes som NYERE (ukjent rekkefølge varsles også). */
function versionHistory(chain: readonly HistoryRow[], anchored: ReadonlySet<string>): { readonly recalled: ReadonlySet<string>; readonly newerThan: (other: string, versionId: string) => boolean } {
  const registeredAt = new Map<string, number>();
  const recalled = new Set<string>(anchored);
  for (const t of chain) {
    if (t.kind === "registered" && !registeredAt.has(t.version_id)) registeredAt.set(t.version_id, Number(t.seq));
    if (t.kind === "recalled") recalled.add(t.version_id);
  }
  return { recalled, newerThan: (other, versionId) => (registeredAt.get(other) ?? Number.POSITIVE_INFINITY) > (registeredAt.get(versionId) ?? 0) };
}

/** Tilbakekalte versjoner av SAMME ekspert som er registrert ETTER `versionId`. Sortert. */
export function newerRecalledVersions(chain: readonly HistoryRow[], anchored: ReadonlySet<string>, versionId: string): string[] {
  const history = versionHistory(chain, anchored);
  return [...history.recalled].filter((id) => id !== versionId && history.newerThan(id, versionId)).sort();
}

/** Den publiserte versjonen ruteren bruker NÅ (nyeste `published`-overgang), når den ikke er tilbakekalt og er registrert ETTER `versionId`: publisering av `versionId` bytter da til en ELDRE versjon. Ellers null. `chain` er sortert på `seq`. */
export function newerPublishedVersion(chain: readonly HistoryRow[], anchored: ReadonlySet<string>, versionId: string): string | null {
  const history = versionHistory(chain, anchored);
  const current = chain.filter((t) => t.kind === "published").at(-1)?.version_id;
  return current !== undefined && !history.recalled.has(current) && history.newerThan(current, versionId) ? current : null;
}

/** (i): konstitusjonen verifiseres nå; en port som kaster er et nekt, aldri «ukjent». */
async function freshConstitution(port: ConstitutionGatePort): Promise<Extract<ConstitutionCheck, { ok: true }>> {
  let result: ConstitutionCheck;
  try {
    result = await port.verify();
  } catch {
    throw new Denial("constitution_not_verified", "error");
  }
  if (!result.ok || !Number.isInteger(result.version) || result.version < 1 || !HEX64.test(result.digest)) throw new Denial("constitution_not_verified");
  return result;
}

/** Konvolutten til det nyeste dossieret, re-validert: avtrykk, skjema og versjon. Alt annet er `integrity_failed`. */
function openEnvelope(row: EvalRow, versionId: string): { dossier: EvalDossier; task_content: readonly TaskContentRow[] } {
  const corrupt = (): never => {
    throw new RegistryError("integrity_failed", "dossier");
  };
  if (sha256Hex(`${EVAL_ENVELOPE_SCHEMA}\n${row.envelope_json}`) !== row.envelope_digest) corrupt();
  let raw: unknown;
  try {
    raw = JSON.parse(row.envelope_json);
  } catch {
    corrupt();
  }
  const envelope = raw as { envelope?: unknown; version_id?: unknown; dossier?: unknown; task_content?: unknown } | null;
  if (envelope === null || typeof envelope !== "object" || envelope.envelope !== EVAL_ENVELOPE_SCHEMA || envelope.version_id !== versionId) corrupt();
  try {
    const submission = parseSubmission({ dossier: envelope!.dossier, task_content: envelope!.task_content });
    const dossier = parseDossier(submission.dossier);
    if (dossier.version_id !== versionId) corrupt();
    return { dossier, task_content: submission.task_content };
  } catch (error) {
    if (isRegistryError(error)) corrupt();
    throw error;
  }
}

/** (i)-(v), felles for `publishVersion` og `preparePublication`. Kaster lukket; skriver ingenting. */
async function checkPublishable(deps: PublishDeps, request: PreparePublicationRequest, approval: unknown): Promise<Checked> {
  assertTenantId(request.tenant_id);
  actorMetaOf(request);
  const verification = verificationModeOf(deps.verification);
  if (verification === "invalid") throw new Denial("verification_unavailable", "config");
  const constitution = await freshConstitution(deps.constitution);

  const loaded = await loadVersion(deps, request.tenant_id, request.version_id);
  if (loaded.state === "recalled") throw new Denial("version_recalled");
  if (loaded.state === "published") {
    // samme godkjenning en gang til er en gjenbrukt engangs-ID; en ny godkjenning brennes ikke på en allerede publisert versjon
    const recorded = loaded.chain.find((t) => t.version_id === loaded.row.version_id && t.kind === "published")?.approval_nonce;
    if (peek(approval, "nonce") !== null && peek(approval, "nonce") === recorded) throw new Denial("authority_denied", "nonce_already_used");
    throw new Denial("already_published");
  }
  const { pack, row } = loaded;

  const target = request.target_scope ?? pack.expert.scope.kind;
  if (target !== pack.expert.scope.kind) throw new Denial("target_scope_mismatch");
  const now = deps.clock.now();
  const eligibility = evaluatePublication(JSON.parse(row.canonical_json), { now, target_scope: pack.expert.scope.kind });
  if (!eligibility.ok) {
    const rules = [...new Set(eligibility.violations.map((v) => v.rule))].sort();
    throw new Denial("publication_rejected", rules[0], { rules: rules.slice(0, 20), violation_count: eligibility.violations.length });
  }
  if (verification !== "off") {
    assertVerified(pack, verification, now, request.quarantined);
    const changed = compileRefusalOf(row, now);
    if (changed !== null) throw new Denial(changed.code, changed.detail, changed.extra);
  }

  const evidence = await inRegistryTx(deps.pool, request.tenant_id, [row.memory_space_id], async (client) => ({
    dossier: await latestDossierRow(client, request.tenant_id, row.version_id),
    chain: await loadAcceptedChain(client, request.tenant_id, row.expert_id)
  }));
  if (evidence.dossier === null) throw new Denial("dossier_missing");
  if (evidence.dossier.gate_ok !== true) throw new Denial("eval_gate_failed", evidence.dossier.gate_codes[0], { gate_codes: evidence.dossier.gate_codes.slice(0, 50) });
  const { dossier, task_content } = openEnvelope(evidence.dossier, row.version_id);
  assertTaskContent(dossier.suites.map((s) => s.definition), task_content);
  await assertRefsResolve(deps.scopes, request.tenant_id, dossier);
  assertModelsRegistered(deps.models, dossier);
  const evaluated = evaluateWithChain(loaded, dossier, task_content, evidence.chain, now);
  if (!evaluated.gate_ok) throw new Denial("eval_gate_failed", evaluated.gate_codes[0], { gate_codes: evaluated.gate_codes.slice(0, 50) });

  const policy = strengthenPolicy(undefined);
  const professional = professionalVerdict(pack, evaluated.dossier, { now, max_age_days: policy.human_review_max_age_days, min_sampled_items: policy.min_human_sampled_items });
  if (!professional.ok) throw new Denial(professional.code, professional.detail);

  const verified = verification === "off" ? null : {
    captures: request.quarantined?.length ?? 0,
    model_review: verification.reviewer === null ? null : await assertReviewed(pack, verification.reviewer, evaluated.dossier.builder.models.map((m) => m.provider))
  };

  const publication: PublicationRequest = {
    tenant_id: request.tenant_id,
    expert_id: row.expert_id,
    version_id: row.version_id,
    target_scope: target,
    dossier_digest: evidence.dossier.envelope_digest,
    constitution_version: constitution.version,
    constitution_digest: constitution.digest
  };
  return {
    loaded,
    publication,
    plan: {
      expert_id: row.expert_id, version_id: row.version_id, target_scope: target, risk_class: row.risk_class, domain: pack.expert.domain, family: professional.family,
      professional_family: professional.family !== null && PROFESSIONAL_FAMILIES.includes(professional.family),
      newer_recalled: newerRecalledVersions(loaded.chain, loaded.anchor_recalled, row.version_id),
      newer_published: newerPublishedVersion(loaded.chain, loaded.anchor_recalled, row.version_id),
      dossier_digest: publication.dossier_digest, constitution_version: constitution.version, constitution_digest: constitution.digest
    },
    dossier: evaluated.dossier,
    task_content,
    chain_key: chainKey(evidence.chain),
    verification: verified
  };
}

/** (vi): porten spørres; en feil eller et ugyldig bevis er et nekt. */
async function authorize(deps: PublishDeps, publication: PublicationRequest, approval: unknown): Promise<PublicationProof> {
  let result;
  try {
    result = await deps.authority.authorize(publication, approval);
  } catch {
    throw new Denial("authority_denied", "error");
  }
  if (!result.ok) throw new Denial("authority_denied", result.code);
  const proof = result.proof;
  if (!NONCE_ON_ROW.test(proof.approval_nonce) || !HEX64.test(proof.request_digest) || !DEVICE_ON_ROW.test(proof.approver_device_id) || !Number.isInteger(proof.policy_version) || proof.policy_version < 0) {
    throw new Denial("authority_denied", "proof");
  }
  return proof;
}

/** (vii): alt under ekspertlåsen i én transaksjon; tilstanden, det nyeste dossieret og kjeden sjekkes PÅ NYTT. */
async function write(deps: PublishDeps, request: PublishRequest, checked: Checked, proof: PublicationProof): Promise<{ seq: string; newer_recalled: string[]; newer_published: string | null }> {
  const meta = actorMetaOf(request);
  const { row } = checked.loaded;
  return inRegistryTx(deps.pool, request.tenant_id, [row.memory_space_id], async (client) => {
    await lockExpert(client, request.tenant_id, row.expert_id);
    // ankrene FØR kjeden (se anchors.ts)
    const anchors = anchorsOf(await anchorRows(client, request.tenant_id, ANCHOR_TYPES, row.expert_id));
    const chain = await chainRows(client, request.tenant_id, row.expert_id);
    if (firstBrokenSeq(chain) !== null) throw new Denial("chain_broken");
    if (checkpointMismatch(anchors, row.expert_id, chain)) throw new Denial("chain_broken", "checkpoint");
    const state = stateOf(chain.filter((t) => t.version_id === row.version_id).map((t) => t.kind));
    if (state === "recalled" || anchors.recalled.has(row.version_id)) throw new Denial("version_recalled");
    if (state === "published") throw new Denial("already_published");
    const latest = await latestDossierRow(client, request.tenant_id, row.version_id);
    if (latest === null || latest.envelope_digest !== checked.publication.dossier_digest) throw new Denial("concurrent_write", "dossier");
    if (chainKey(await loadAcceptedChain(client, request.tenant_id, row.expert_id)) !== checked.chain_key) throw new Denial("concurrent_write", "suite_chain");

    const transition = await insertTransition(client, request.tenant_id, {
      expert_id: row.expert_id,
      version_id: row.version_id,
      space: row.memory_space_id,
      kind: "published",
      idempotency_key: `publish:${row.version_id}`,
      meta,
      proof: { ...proof, dossier_digest: checked.publication.dossier_digest, constitution_version: checked.publication.constitution_version, constitution_digest: checked.publication.constitution_digest, target_scope: checked.publication.target_scope }
    });
    for (const suite of checked.dossier.suites) {
      const link = acceptedSuiteEnvelope(suite.definition, checked.task_content);
      const id = sha256Hex(`${row.version_id}|${suite.definition.suite_id}`).slice(0, 40);
      await insertAcceptedSuite(client, request.tenant_id, {
        eval_id: `suite-${id}`, expert_id: row.expert_id, version_id: row.version_id, space: row.memory_space_id, envelope_json: link.envelope_json, envelope_digest: sha256Hex(`${EVAL_ENVELOPE_SCHEMA}\n${link.envelope_json}`),
        suite_id: suite.definition.suite_id, suite_version: suite.definition.suite_version, suite_digest: link.suite_digest, task_content_digest: link.task_content_digest, idempotency_key: `suite:${id}`, meta
      });
    }
    // `chain` er lest FØR den nye `published`-overgangen: «publisert nå» er versjonen ruteren brukte til nå
    const newer = newerRecalledVersions(chain, anchors.recalled, row.version_id);
    const replaced = newerPublishedVersion(chain, anchors.recalled, row.version_id);
    const anchored = await writeAnchoredAudit(
      client,
      { tenant_id: request.tenant_id, person_id: request.person_id },
      {
        type: "expertise.version_published",
        decision: "allow",
        tool_id: "expertise",
        action: "publish_version",
        capability_class: "D",
        // `subject` (ekspert-id-en) står i et EGET objekt, så skanneren ikke limer den sammen med de andre feltene
        payload: {
          subject: { expert_id: row.expert_id }, version_id: row.version_id, older_than_recalled: newer.length > 0, newer_recalled: newer.slice(0, 20), older_than_published: replaced !== null, newer_published: replaced,
          target_scope: checked.publication.target_scope, risk_class: row.risk_class, dossier_digest: checked.publication.dossier_digest, constitution_version: checked.publication.constitution_version,
          constitution_digest: checked.publication.constitution_digest, policy_version: proof.policy_version, request_digest: proof.request_digest, approver_device_id: proof.approver_device_id,
          ...(checked.verification === null ? {} : { verification: checked.verification })
        },
        ...(meta.task_id === null ? {} : { task_id: meta.task_id })
      },
      anchorRecord({ expert_id: row.expert_id, version_id: row.version_id, seq: transition.seq, entry_hash: transition.entry_hash, genesis_hash: chain[0]?.entry_hash ?? transition.entry_hash })
    );
    // et sjekkpunkt som ikke kan leses tilbake gir ingen publisering: alt rulles tilbake (godkjenningen er forbrukt og meldes som brent)
    if (!anchored) throw new Denial("anchor_unverified");
    return { seq: transition.seq, newer_recalled: newer, newer_published: replaced };
  });
}

const DENIAL_AUDIT = { type: "expertise.publish_denied", action: "publish_version", capability_class: "D" } as const;

/** (i)-(v) uten godkjenning: gir forespørselen enheten skal signere. Skriver ingenting registerdata (nekt revideres). */
export async function preparePublication(deps: PublishDeps, request: PreparePublicationRequest): Promise<PreparePublicationResult> {
  return runWrite(deps.pool, request, { ...DENIAL_AUDIT, payload: { stage: "request", ...versionPayload(request.version_id) } }, async (): Promise<PreparePublicationResult> => {
    const checked = await checkPublishable(deps, request, undefined);
    return { ok: true, publication: checked.publication, plan: checked.plan };
  });
}

export async function publishVersion(deps: PublishDeps, request: PublishRequest): Promise<PublishResult> {
  let consumed = false;
  return runWrite(deps.pool, request, { ...DENIAL_AUDIT, payload: { stage: "publish", ...versionPayload(request.version_id) } }, async (): Promise<PublishResult> => {
    const checked = await checkPublishable(deps, request, request.approval);
    if (request.dry_run === true) return { ok: true, outcome: "would_publish", plan: checked.plan };
    const nonce = peek(request.approval, "nonce");
    if (nonce !== null && !NONCE_ON_ROW.test(nonce)) throw new Denial("approval_nonce_unsupported");
    const device = peek(request.approval, "approving_device_id");
    if (device !== null && !DEVICE_ON_ROW.test(device)) throw new Denial("approval_nonce_unsupported", "device");
    const proof = await authorize(deps, checked.publication, request.approval);
    consumed = true;
    const written = await write(deps, request, checked, proof);
    return { ok: true, outcome: "published", plan: { ...checked.plan, newer_recalled: written.newer_recalled, newer_published: written.newer_published }, seq: written.seq };
  }).then(async (result) => {
    if (!result.ok && consumed) await recordBurnedApproval(deps, request, result.code);
    return result;
  });
}

/** Godkjenningen er forbrukt, men skrivingen feilet: en egen revisjonsrad så eieren ser at en ny må signeres (best effort). */
async function recordBurnedApproval(deps: PublishDeps, request: PublishRequest, code: string): Promise<void> {
  try {
    await inRegistryTx(deps.pool, request.tenant_id, ["personal", "business"], async (client) => {
      await writeAudit(
        client,
        { tenant_id: request.tenant_id, person_id: request.person_id },
        { type: "expertise.approval_burned", decision: "deny", reason: code, tool_id: "expertise", action: "publish_version", capability_class: "D", payload: { version_id: request.version_id, code } }
      );
    });
  } catch {
    /* best effort */
  }
}
