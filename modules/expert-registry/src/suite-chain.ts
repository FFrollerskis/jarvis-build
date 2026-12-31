import { SuiteDefinitionSchema, canonicalJson, sha256Hex, suiteDigest, type EvalDossier, type SuiteDefinition } from "./expertise-adapter.ts";

/**
 * WP-EX0b del b (punkt 6, X09): REGISTERETS EGEN suite-kjede. `previous_accepted` kommer herfra og aldri fra innsenderen: innsenderen kan ikke velge hva en ny suite sammenlignes mot. Et ledd i kjeden er en `suite_accepted`-rad (kun skrevet i publiseringstransaksjonen)
 * med den godkjente definisjonen OG innholdshashen til hver oppgave. Ren modul (ingen DB, ingen klokke).
 *
 * Avvisninger (lukket): akseptert suite borte fra det nye dossieret (et nytt navn kan ikke brukes til å slippe unna sammenligningen), innsendt `previous_accepted` som avviker fra kjeden, påstått historikk eller versjon over 1 uten kjede, versjon
 * som går ned, og endret definisjon eller oppgaveinnhold under samme versjon. Endret innhold i BEHOLDTE oppgaver under en HØYERE versjon er ikke en avvisning, men gir en egen gate-kode uten en gyldig, uavhengig review av den nye definisjonen
 * (definisjonsdiffen i biblioteket ser ikke innhold).
 */
export const ACCEPTED_SUITE_SCHEMA = "jarvis.expertise.accepted-suite/v1";
const TASK_CONTENT_DOMAIN = "jarvis.expertise.task-content/v1\n";

export interface TaskContentRow {
  readonly suite_id: string;
  readonly task_id: string;
  readonly content_sha256: string;
}

/** Ett ledd i kjeden slik det leses fra registeret (allerede re-validert). */
export interface AcceptedSuite {
  readonly suite_id: string;
  readonly suite_version: number;
  readonly suite_digest: string;
  readonly task_content_digest: string;
  readonly definition: SuiteDefinition;
  readonly task_content: ReadonlyArray<{ readonly task_id: string; readonly content_sha256: string }>;
}

export type SuiteChainError = "suite_chain_dropped" | "suite_chain_mismatch" | "suite_chain_missing" | "suite_version_regressed" | "suite_content_changed";
export const TASK_CONTENT_CHANGED_CODE = "task_content_changed_without_review";

const byId = (a: { readonly task_id: string }, b: { readonly task_id: string }): number => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0);

const pairsOf = (suiteId: string, rows: readonly TaskContentRow[]): Array<{ task_id: string; content_sha256: string }> =>
  rows.filter((r) => r.suite_id === suiteId).map((r) => ({ task_id: r.task_id, content_sha256: r.content_sha256 })).sort(byId);

const digestOfPairs = (pairs: ReadonlyArray<{ readonly task_id: string; readonly content_sha256: string }>): string => sha256Hex(`${TASK_CONTENT_DOMAIN}${canonicalJson([...pairs].sort(byId))}`);

/** Avtrykket over oppgaveinnholdet i én suite (oppgavene sortert; rekkefølgen i innsendingen er irrelevant). */
export const taskContentDigest = (suiteId: string, rows: readonly TaskContentRow[]): string => digestOfPairs(pairsOf(suiteId, rows));

/** Kanonisk tekst for et kjedeledd (det publiseringstransaksjonen lagrer i `envelope_json`). */
export function acceptedSuiteEnvelope(definition: SuiteDefinition, rows: readonly TaskContentRow[]): { envelope_json: string; suite_digest: string; task_content_digest: string } {
  const pairs = pairsOf(definition.suite_id, rows);
  return {
    envelope_json: canonicalJson({ envelope: ACCEPTED_SUITE_SCHEMA, definition, task_content: pairs }),
    suite_digest: suiteDigest(definition),
    task_content_digest: digestOfPairs(pairs)
  };
}

/** Re-validerer et lagret kjedeledd: form, definisjonens avtrykk og innholdsavtrykket må stemme med kolonnene, ellers `null` (kalleren avviser lukket). */
export function parseAcceptedSuite(row: { suite_id: string; suite_version: number; suite_digest: string; task_content_digest: string; envelope_json: string }): AcceptedSuite | null {
  let raw: unknown;
  try {
    raw = JSON.parse(row.envelope_json);
  } catch {
    return null;
  }
  const value = raw as { envelope?: unknown; definition?: unknown; task_content?: unknown } | null;
  if (value === null || typeof value !== "object" || value.envelope !== ACCEPTED_SUITE_SCHEMA || !Array.isArray(value.task_content)) return null;
  const definition = SuiteDefinitionSchema.safeParse(value.definition);
  if (!definition.success) return null;
  const pairs: Array<{ task_id: string; content_sha256: string }> = [];
  for (const item of value.task_content as unknown[]) {
    const p = item as { task_id?: unknown; content_sha256?: unknown } | null;
    if (p === null || typeof p !== "object" || typeof p.task_id !== "string" || typeof p.content_sha256 !== "string") return null;
    pairs.push({ task_id: p.task_id, content_sha256: p.content_sha256 });
  }
  const def = definition.data;
  if (def.suite_id !== row.suite_id || def.suite_version !== row.suite_version || suiteDigest(def) !== row.suite_digest || digestOfPairs(pairs) !== row.task_content_digest) return null;
  return { suite_id: row.suite_id, suite_version: row.suite_version, suite_digest: row.suite_digest, task_content_digest: row.task_content_digest, definition: def, task_content: pairs };
}

type Applied = { readonly ok: true; readonly dossier: EvalDossier; readonly codes: readonly string[] } | { readonly ok: false; readonly code: SuiteChainError; readonly suite_id: string };

function reviewIsValid(suite: EvalDossier["suites"][number], builderRefs: readonly string[], nowMs: number): boolean {
  const review = suite.review;
  if (review === null || review.outcome !== "approved" || review.suite_digest !== suiteDigest(suite.definition) || builderRefs.includes(review.reviewer_ref)) return false;
  const at = Date.parse(review.reviewed_at);
  return !Number.isNaN(at) && at <= nowMs;
}

/**
 * Setter registerets `previous_accepted` inn i dossieret og håndhever kjedereglene. `chain` er det NYESTE godkjente leddet per suite for eksperten.
 */
export function applySuiteChain(dossier: EvalDossier, rows: readonly TaskContentRow[], chain: readonly AcceptedSuite[], now: Date): Applied {
  const submitted = new Map(dossier.suites.map((s) => [s.definition.suite_id, s]));
  for (const accepted of [...chain].sort((a, b) => (a.suite_id < b.suite_id ? -1 : 1))) {
    if (!submitted.has(accepted.suite_id)) return { ok: false, code: "suite_chain_dropped", suite_id: accepted.suite_id };
  }
  const bySuite = new Map(chain.map((c) => [c.suite_id, c]));
  const codes = new Set<string>();
  const suites: EvalDossier["suites"] = [];
  for (const suite of dossier.suites) {
    const def = suite.definition;
    const accepted = bySuite.get(def.suite_id);
    if (accepted === undefined) {
      // en versjon over 1 eller en påstått forgjenger uten et ledd i registerets kjede: gjenbruk av en suite-id uten historikk
      if (suite.previous_accepted !== null || def.suite_version > 1) return { ok: false, code: "suite_chain_missing", suite_id: def.suite_id };
      suites.push(suite);
      continue;
    }
    if (suite.previous_accepted !== null && canonicalJson(suite.previous_accepted) !== canonicalJson(accepted.definition)) return { ok: false, code: "suite_chain_mismatch", suite_id: def.suite_id };
    if (def.suite_version < accepted.suite_version) return { ok: false, code: "suite_version_regressed", suite_id: def.suite_id };
    if (def.suite_version === accepted.suite_version) {
      if (suiteDigest(def) !== accepted.suite_digest || taskContentDigest(def.suite_id, rows) !== accepted.task_content_digest) return { ok: false, code: "suite_content_changed", suite_id: def.suite_id };
    } else {
      const before = new Map(accepted.task_content.map((t) => [t.task_id, t.content_sha256]));
      const changed = pairsOf(def.suite_id, rows).some((t) => before.has(t.task_id) && before.get(t.task_id) !== t.content_sha256);
      if (changed && !reviewIsValid(suite, dossier.builder.human_author_refs, now.getTime())) codes.add(TASK_CONTENT_CHANGED_CODE);
    }
    suites.push({ ...suite, previous_accepted: accepted.definition });
  }
  return { ok: true, dossier: { ...dossier, suites }, codes: [...codes].sort() };
}
