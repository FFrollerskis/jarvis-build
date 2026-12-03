import ts from "typescript";
import { z } from "zod";
import { labelProblem } from "../src/learning-events.ts";
import { evidenceWeaknesses, type EvidenceFacts, type EvidenceWeakness } from "../src/program/evidence-header.ts";
import { REPO_PATH } from "../src/program/ids.ts";
import { EvidenceRefSchema } from "../src/program/schema.ts";

/**
 * WP-CI0 K8: verktøyet bak vakten for akseptansekartet (`wpci0-acceptance-map.test.ts`). Kartet (`config/learning/acceptance-map.json`) har én rad pr DoD-rad (`DOD-01..22`) og pr App C-rad (`APPC-01..15`) i læringsplanen, med en
 * EGEN kort etikett (aldri plantekst), eier-WP, port (G-id), test_ref (null til eier-WP har levert en test) og status OPEN|PASS|FAIL. En PASS krever evidens etter PGA §6 (`EvidenceRefSchema`): fil under `docs/evidence`, hash som stemmer,
 * ingen svakheter i toppteksten, minst ett bundet komponent-fingeravtrykk, og fingeravtrykkene må fortsatt være de samme (ellers er evidensen foreldet). `acceptanceProblems` er ren og kaster aldri: alt som kan komme fra filsystemet
 * eller programindeksen ligger i `AcceptanceContext`, så selvtestene kan kjøre mot syntetiske verdener og den virkelige kjøringen mot repoet.
 */
export const ACCEPTANCE_MAP_PATH = "config/learning/acceptance-map.json";
export const DOD_COUNT = 22;
export const APPC_COUNT = 15;

const pad2 = (n: number): string => String(n).padStart(2, "0");
const DOD_IDS: readonly string[] = Array.from({ length: DOD_COUNT }, (_, i) => `DOD-${pad2(i + 1)}`);
const APPC_IDS: readonly string[] = Array.from({ length: APPC_COUNT }, (_, i) => `APPC-${pad2(i + 1)}`);
/** Den kanoniske rekkefølgen: alle DoD-radene, deretter alle App C-radene. */
export const ACCEPTANCE_ROW_IDS: readonly string[] = Object.freeze([...DOD_IDS, ...APPC_IDS]);

/**
 * Kjente WP-id-er (eier-WP og medeiere): planens egne pakker (gap-tabellene C) pluss programindeksens `WP-PGA` (PG1 + PG3 + DX0 levert samlet). Lukket liste: en ny WP-id krever en bevisst endring her (og en begrunnelse i rapporten).
 * Familier: CI (læringslaget), DX (diagnostikk), PG (programindeks), EV (evolusjon), JX (kontinuitet) og de tre enkeltpakkene CC (kontrollsenter), FT (fine-tune-port), OR1 (operativ avgangsprøve).
 */
export const OWNER_WP_FAMILIES: readonly RegExp[] = Object.freeze([
  /^WP-CI(?:0|1a|1b|[2-9]|10|11a|11b)$/,
  /^WP-DX(?:0|1|1a|1b|[2-5])$/,
  /^WP-PG(?:[0-3]|A)$/,
  /^WP-EV(?:0|0b|[1-9]|1[0-7]|18|18[abc]|19|2[0-3]|H|D)$/,
  /^WP-JX(?:0|1a|1b|2a|2b|2c|3a|3b|4a|4b|5a|5b|5c|6a|6b|7a|7b|8)$/,
  /^WP-(?:CC|FT|OR1)$/
]);
export const isKnownWp = (id: unknown): id is string => typeof id === "string" && OWNER_WP_FAMILIES.some((family) => family.test(id));
/** CI-WP-er med planlagt arbeid i programindeksen (`pending_work` i en `ci.*`-skjerv). WP-CI0 er levert (bygd) og er ikke «ventende». */
const PENDING_CI_WP = /^WP-CI(?:1a|1b|[2-9]|10|11a|11b)$/;

const LABEL_MIN = 3;
const LABEL_MAX = 60;
/** Merknaden er en kort forklaring (samme tak som en CI-etikett, så `labelProblem` kan brukes direkte): langt innhold hører hjemme i runbooken, ikke i kartet. */
const NOTE_MAX = 120;
/** En testfil ligger under en `test/`-katalog og heter `*.test.ts` (eller `.mts`). */
const TEST_FILE_PATH = /(?:^|\/)test\/(?:[^/]+\/)*[^/]+\.test\.m?ts$/;

const RowSchema = z
  .object({
    id: z.string().regex(/^(?:DOD|APPC)-\d{2}$/),
    label_no: z.string().min(LABEL_MIN).max(LABEL_MAX),
    kind: z.enum(["dod", "appc"]),
    owner_wp: z.string().max(40),
    co_wps: z.array(z.string().max(40)).max(6),
    gate: z.string().regex(/^G\d{2}$/),
    test_ref: z.string().max(200).regex(REPO_PATH).nullable(),
    status: z.enum(["OPEN", "PASS", "FAIL"]),
    evidence_ref: EvidenceRefSchema.nullable(),
    note_no: z.string().min(3).max(NOTE_MAX).nullable()
  })
  .strict();
export const AcceptanceMapSchema = z.object({ schema_version: z.literal("1.0.0"), rows: z.array(RowSchema).max(100) }).strict();
export type AcceptanceMap = z.infer<typeof AcceptanceMapSchema>;
export type AcceptanceRow = z.infer<typeof RowSchema>;

export const ACCEPTANCE_PROBLEM_CODES = [
  "schema",
  "count",
  "id_duplicate",
  "id_unexpected",
  "id_missing",
  "order",
  "kind_mismatch",
  "label_bad",
  "label_duplicate",
  "note_bad",
  "owner_missing",
  "owner_unknown",
  "owner_not_in_index",
  "co_unknown",
  "co_duplicate",
  "co_includes_owner",
  "gate_unknown",
  "test_ref_missing",
  "test_ref_not_a_test",
  "open_with_evidence",
  "pass_without_evidence",
  "fail_without_note",
  "evidence_file_missing",
  "evidence_hash_mismatch",
  "evidence_weak",
  "evidence_unbound",
  "evidence_component_unknown",
  "evidence_stale"
] as const;
export type AcceptanceProblemCode = (typeof ACCEPTANCE_PROBLEM_CODES)[number];

export interface AcceptanceProblem {
  code: AcceptanceProblemCode;
  /** Rad-id (`DOD-07`), eller null for et funn som gjelder hele kartet. */
  row: string | null;
  /** Norsk, kort, og gjengir aldri fritekst fra kartet (kun id-er, WP-id-er, stier og koder). */
  message: string;
}

export interface AcceptanceContext {
  /** G-id-ene som finnes i `config/program/gates`. */
  gate_ids: ReadonlySet<string>;
  path_exists: (path: string) => boolean;
  /** Teksten i en testfil, eller null hvis den ikke kan leses. */
  test_text: (path: string) => string | null;
  /** sha256 over LF-normalisert tekst (som PGA), eller null hvis filen ikke finnes. */
  evidence_sha256: (path: string) => string | null;
  /** Toppteksten i en evidensfil, eller null hvis den ikke kan leses. */
  evidence_facts: (path: string) => EvidenceFacts | null;
  /** Komponentens lagrede kontraktfingeravtrykk; null = komponenten har ingen kontraktfiler; undefined = komponenten finnes ikke. */
  component_fingerprint: (componentId: string) => string | null | undefined;
  /** `wp`-ene som står i `pending_work` i programindeksen, eller null når indeksen ikke er tilgjengelig (regelen hoppes da over). */
  pending_wps: ReadonlySet<string> | null;
}

/** Roten i et kall som `test.each([1])("a", fn)`, `it.skip("a", fn)` eller `it("a", fn)`: navnet på det ytterste identifikatoren. */
function rootIdentifier(expression: ts.Expression): string | null {
  let current: ts.Expression = expression;
  for (let depth = 0; depth < 24; depth += 1) {
    if (ts.isIdentifier(current)) return current.text;
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current) || ts.isCallExpression(current) || ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) current = current.expression;
    else return null;
  }
  return null;
}

/** Har filen et REELT `it(...)`/`test(...)`-kall? Funnet med TypeScript-parseren: en omtale i en kommentar eller en streng teller ikke. */
export function hasTestCalls(text: string): boolean {
  const source = ts.createSourceFile("test-file.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const root = rootIdentifier(node.expression);
      if (root === "it" || root === "test") {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const normalizedLabel = (value: string): string => value.normalize("NFKC").trim().toLowerCase();

/** Alle brudd på akseptansekart-reglene, i fast rekkefølge (rad for rad, så kartregler). Tom liste = kartet holder. Kaster aldri. */
export function acceptanceProblems(raw: unknown, ctx: AcceptanceContext): AcceptanceProblem[] {
  const problems: AcceptanceProblem[] = [];
  const add = (code: AcceptanceProblemCode, row: string | null, message: string): void => {
    problems.push({ code, row, message });
  };

  let parsed: ReturnType<typeof AcceptanceMapSchema.safeParse>;
  try {
    parsed = AcceptanceMapSchema.safeParse(raw);
  } catch {
    return [{ code: "schema", row: null, message: "kartet kunne ikke leses (kaster ved tilgang)" }];
  }
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 10)) add("schema", null, `skjemabrudd ved ${issue.path.length === 0 ? "roten" : issue.path.join(".")}: ${issue.code}`);
    return problems;
  }
  const rows = parsed.data.rows;

  // --- Id-ene: antall pinnet (22 + 15), ingen duplikater, ingen ukjente, ingen manglende, fast rekkefølge.
  const expected = new Set(ACCEPTANCE_ROW_IDS);
  const seen = new Map<string, number>();
  for (const r of rows) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  const dodRows = rows.filter((r) => r.id.startsWith("DOD-")).length;
  const appcRows = rows.filter((r) => r.id.startsWith("APPC-")).length;
  if (dodRows !== DOD_COUNT) add("count", null, `DoD-rader: ${dodRows} (skal være ${DOD_COUNT})`);
  if (appcRows !== APPC_COUNT) add("count", null, `App C-rader: ${appcRows} (skal være ${APPC_COUNT})`);
  for (const [id, n] of seen) {
    if (n > 1) add("id_duplicate", id, `${id} står ${n} ganger`);
    if (!expected.has(id)) add("id_unexpected", id, `${id} er ikke en kjent rad-id`);
  }
  for (const id of ACCEPTANCE_ROW_IDS) if (!seen.has(id)) add("id_missing", id, `${id} mangler`);
  const sameSet = [...seen.keys()].every((id) => expected.has(id)) && seen.size === expected.size && rows.length === expected.size;
  if (sameSet && rows.some((r, i) => r.id !== ACCEPTANCE_ROW_IDS[i])) add("order", null, "radene står ikke i fast rekkefølge (DOD-01..22 deretter APPC-01..15)");

  // --- Rad for rad.
  const labels = new Map<string, string>();
  for (const r of rows) {
    const id = r.id;
    if ((id.startsWith("DOD-") ? "dod" : "appc") !== r.kind) add("kind_mismatch", id, `${id}: kind ${r.kind} stemmer ikke med id-prefikset`);

    if (labelProblem(r.label_no) !== null) add("label_bad", id, `${id}: etiketten har en uakseptabel form (kontrolltegn, e-post, URL eller telefonform)`);
    const norm = normalizedLabel(r.label_no);
    const firstWith = labels.get(norm);
    if (firstWith !== undefined) add("label_duplicate", id, `${id}: samme etikett som ${firstWith}`);
    else labels.set(norm, id);
    if (r.note_no !== null && labelProblem(r.note_no) !== null) add("note_bad", id, `${id}: merknaden har en uakseptabel form (kontrolltegn, e-post, URL eller telefonform)`);

    if (r.owner_wp === "") add("owner_missing", id, `${id}: raden har ingen eier-WP`);
    else if (!isKnownWp(r.owner_wp)) add("owner_unknown", id, `${id}: eier-WP ${r.owner_wp} er ikke en kjent WP-id`);
    else if (ctx.pending_wps !== null && PENDING_CI_WP.test(r.owner_wp) && !ctx.pending_wps.has(r.owner_wp)) add("owner_not_in_index", id, `${id}: ${r.owner_wp} har ikke pending_work i noen skjerv i programindeksen`);
    const co = new Set<string>();
    for (const wp of r.co_wps) {
      if (!isKnownWp(wp)) add("co_unknown", id, `${id}: medeier ${wp} er ikke en kjent WP-id`);
      if (co.has(wp)) add("co_duplicate", id, `${id}: medeier ${wp} står to ganger`);
      co.add(wp);
      if (wp === r.owner_wp) add("co_includes_owner", id, `${id}: eieren ${wp} står også som medeier`);
    }

    if (!ctx.gate_ids.has(r.gate)) add("gate_unknown", id, `${id}: porten ${r.gate} finnes ikke i config/program/gates`);

    if (r.test_ref !== null) {
      if (!ctx.path_exists(r.test_ref)) add("test_ref_missing", id, `${id}: test_ref ${r.test_ref} finnes ikke`);
      else {
        const text = ctx.test_text(r.test_ref);
        if (!TEST_FILE_PATH.test(r.test_ref) || text === null || !hasTestCalls(text)) add("test_ref_not_a_test", id, `${id}: test_ref ${r.test_ref} er ikke en testfil med it()/test()-kall`);
      }
    }

    const evidence = r.evidence_ref;
    if (r.status === "OPEN") {
      if (evidence !== null) add("open_with_evidence", id, `${id}: en OPEN-rad skal ikke bære evidens (en foreldet PASS settes tilbake med evidence_ref null)`);
      continue;
    }
    if (r.status === "FAIL" && r.note_no === null) add("fail_without_note", id, `${id}: en FAIL-rad krever en merknad om hva som feilet`);
    if (evidence === null) {
      if (r.status === "PASS") add("pass_without_evidence", id, `${id}: PASS uten evidens (ingen evidens, ingen PASS)`);
      continue;
    }
    const actual = ctx.evidence_sha256(evidence.path);
    if (actual === null) add("evidence_file_missing", id, `${id}: evidensfilen ${evidence.path} finnes ikke`);
    else {
      if (actual !== evidence.sha256) add("evidence_hash_mismatch", id, `${id}: hashen til ${evidence.path} stemmer ikke med evidence_ref`);
      const facts = ctx.evidence_facts(evidence.path);
      const weaknesses: EvidenceWeakness[] = facts === null ? ["evidence_unreadable"] : evidenceWeaknesses(facts, { external: false, verified_at: evidence.verified_at });
      if (weaknesses.length > 0) add("evidence_weak", id, `${id}: svak evidens (${weaknesses.join(", ")})`);
    }
    const bound = Object.entries(evidence.contract_fingerprints);
    if (bound.length === 0) add("evidence_unbound", id, `${id}: evidensen er ikke bundet til noen komponent (contract_fingerprints er tom), så den kan aldri bli foreldet`);
    for (const [component, snapshot] of bound) {
      const current = ctx.component_fingerprint(component);
      if (current === undefined) add("evidence_component_unknown", id, `${id}: den bundne komponenten ${component} finnes ikke i programindeksen`);
      else if (current !== snapshot) add("evidence_stale", id, `${id}: kontraktfingeravtrykket til ${component} er endret siden evidensen ble registrert`);
    }
  }
  return problems;
}
