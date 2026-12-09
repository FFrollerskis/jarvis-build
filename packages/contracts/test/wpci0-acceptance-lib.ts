import ts from "typescript";
import { z } from "zod";
import { findSkips } from "../../../ops/acceptance/test/skip-guard.mjs";
import { labelProblem } from "../src/learning-events.ts";
import { evidenceWeaknesses, type EvidenceFacts, type EvidenceWeakness } from "../src/program/evidence-header.ts";
import { normalizeLineEndings } from "../src/program/hash.ts";
import { REPO_PATH } from "../src/program/ids.ts";
import { EvidenceRefSchema } from "../src/program/schema.ts";

/**
 * WP-CI0 K8: verktøyet bak vakten for akseptansekartet (`wpci0-acceptance-map.test.ts`). Kartet (`config/learning/acceptance-map.json`) har én rad pr DoD-rad (`DOD-01..22`) og pr App C-rad (`APPC-01..15`) i læringsplanen, med en
 * EGEN kort etikett (aldri plantekst), eier-WP, port (G-id), test_ref (null til eier-WP har levert en test) og status OPEN|PASS|FAIL. En PASS krever en `test_ref` (en LEVENDE testfil: ingen skip/todo/only, ingen død kode) og evidens etter PGA §6 (`EvidenceRefSchema`): fil under `docs/evidence`,
 * hash som stemmer, ingen svakheter i toppteksten, minst ett bundet komponent-fingeravtrykk, og fingeravtrykkene må fortsatt være de samme (ellers er evidensen foreldet). Fiks-runde 1 (L4) binder evidensen til RADEN så langt PGA-formatet tillater: git-SHA i toppteksten er den
 * registrerte, og kommandoen i toppteksten nevner radens testfil. En rad som ikke er PASS kan ikke eies av en levert WP (`COMPLETED_OWNER_WPS`). `acceptanceProblems` er ren og kaster aldri: alt som kan komme fra filsystemet eller programindeksen ligger i `AcceptanceContext`,
 * så selvtestene kan kjøre mot syntetiske verdener og den virkelige kjøringen mot repoet. ÆRLIG GRENSE: PGA-formatet kan ikke bevise at en evidensfil er ekte (en håndskrevet fil med perfekt topptekst består); vakten er en slurvvakt, ikke en forfalskningsvakt.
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
/**
 * WP-er som er LEVERT og lukket: de kan stå som MEDEIER på en rad, men ikke som EIER av en rad som ikke er PASS (fiks-runde 1, L4: en rad eid av en ferdig WP har ingen ansvarlig som kan lukke den). En ny levert WP legges til her (og i rapporten).
 * Lukket liste, ikke avledet av programindeksen: den har bare `pending_work` for CI-pakkene, ikke for PGA.
 */
export const COMPLETED_OWNER_WPS: ReadonlySet<string> = new Set(["WP-CI0", "WP-PGA"]);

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
  "pass_without_test_ref",
  "owner_wp_completed",
  "fail_without_note",
  "evidence_file_missing",
  "evidence_hash_mismatch",
  "evidence_weak",
  "evidence_git_mismatch",
  "evidence_command_unrelated",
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
  /** Kommandoen i evidensfilens topptekst (`- **Kommando:** ...`, uten omsluttende backticks), eller null hvis filen ikke kan leses, ikke har en kommandolinje eller utdata er innlimt (`(lest fra stdin)`). */
  evidence_command: (path: string) => string | null;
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

const SUITE_ROOTS: ReadonlySet<string> = new Set(["describe", "suite"]);
const isLoop = (node: ts.Node): node is ts.ForStatement | ts.ForOfStatement | ts.ForInStatement => ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node);

/** Står dette uttrykket som en egen setning på toppnivå, i en `describe`-/`suite`-tilbakekalling (også `describe.each(...)(...)`), eller i en løkke i en slik? Betingelser (`if`, `?:`, `&&`), funksjonserklæringer og alt annet er IKKE levende registrering. */
function liveStatementPosition(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isSourceFile(parent)) return true;
  if (ts.isBlock(parent)) return liveBlock(parent);
  return isLoop(parent) && liveStatementPosition(parent);
}
function liveBlock(block: ts.Block): boolean {
  const owner = block.parent;
  if (ts.isArrowFunction(owner) || ts.isFunctionExpression(owner)) return liveCallback(owner);
  return isLoop(owner) && liveStatementPosition(owner);
}
function liveCallback(fn: ts.ArrowFunction | ts.FunctionExpression): boolean {
  const call = fn.parent;
  if (!ts.isCallExpression(call)) return false;
  const root = rootIdentifier(call.expression);
  return root !== null && SUITE_ROOTS.has(root) && ts.isExpressionStatement(call.parent) && liveStatementPosition(call.parent);
}
function liveRegistration(call: ts.CallExpression): boolean {
  const parent = call.parent;
  if (ts.isExpressionStatement(parent)) return liveStatementPosition(parent);
  // `describe("a", () => it("b", () => {}))`: uttrykkskropp.
  return ts.isArrowFunction(parent) && liveCallback(parent);
}

/**
 * Har filen et LEVENDE `it(...)`/`test(...)`-kall (fiks-runde 1, L4)? Funnet med TypeScript-parseren: en omtale i en kommentar eller en streng teller ikke, og det gjør heller ikke `it.skip`/`it.todo`/`it.only`/`x`-varianter eller `skipIf`/`runIf` (selve filen må være fri for dem: samme
 * skanning som meta-vakten, `findSkips`), eller et kall som aldri registreres (inne i `if (false)`, i en funksjon som ingen kaller, i en betingelse eller i en annen `it`). Kallet må stå på toppnivå, i en `describe`/`suite`-tilbakekalling eller i en løkke i en slik.
 */
export function hasTestCalls(text: string): boolean {
  if (findSkips(text, "test-file.ts").length > 0) return false;
  const source = ts.createSourceFile("test-file.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const root = rootIdentifier(node.expression);
      if ((root === "it" || root === "test") && liveRegistration(node)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const COMMAND_LINE = /^- \*\*Kommando:\*\* (.*)$/;
const MAX_HEADER_LINES = 30;

/** Kommandoen i evidensfilens faste topptekst (før «## Utdata», høyst 30 linjer; første linje vinner), uten omsluttende backticks; null uten kommandolinje eller når utdata er innlimt (`(lest fra stdin)`). Utdataene under toppteksten er ubetrodd og leses aldri. */
export function evidenceCommand(text: string): string | null {
  const lines = normalizeLineEndings(text).split("\n");
  const end = lines.findIndex((l) => l.startsWith("## Utdata"));
  const limit = end === -1 ? MAX_HEADER_LINES : Math.min(end, MAX_HEADER_LINES);
  for (const line of lines.slice(0, limit)) {
    const m = COMMAND_LINE.exec(line);
    if (m === null) continue;
    const raw = (m[1] as string).trim();
    if (raw === "(lest fra stdin)" || raw === "") return null;
    return raw.length >= 2 && raw.startsWith("`") && raw.endsWith("`") ? raw.slice(1, -1) : raw;
  }
  return null;
}

/** Nevner kommandoen radens testfil? Et ord (delt på mellomrom og anførselstegn) er filen selv, filen med et prefiks (`./`) eller en hale av stien som starter etter en katalogskille (`test/x.test.ts`, `x.test.ts`): en annen katalog med samme filnavn, en `.bak`-etterfølger eller en lignende fil teller ikke. */
export function commandMentionsTest(command: string, testRef: string): boolean {
  for (const word of command.split(/[\s"'`]+/)) if (word === testRef || word.endsWith(`/${testRef}`) || testRef.endsWith(`/${word}`)) return true;
  return false;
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
    if (r.status !== "PASS" && COMPLETED_OWNER_WPS.has(r.owner_wp)) add("owner_wp_completed", id, `${id}: eieren ${r.owner_wp} er levert og lukket; en rad som ikke er PASS må eies av en ventende WP (den leverte kan stå som medeier)`);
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
        if (!TEST_FILE_PATH.test(r.test_ref) || text === null || !hasTestCalls(text)) add("test_ref_not_a_test", id, `${id}: test_ref ${r.test_ref} er ikke en testfil med levende it()/test()-kall uten skip, todo eller only`);
      }
    }
    if (r.status === "PASS" && r.test_ref === null) add("pass_without_test_ref", id, `${id}: PASS uten test_ref (en PASS peker på testen som beviser den)`);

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
      // Bindingen til RADEN (så langt PGA-formatet tillater; en håndskrevet fil med perfekt topptekst er fortsatt ikke utelukket): header-SHA må være den registrerte, og kommandoen må nevne radens testfil.
      if (facts !== null && facts.git_sha !== null && facts.git_sha !== evidence.git_sha) add("evidence_git_mismatch", id, `${id}: git-SHA i evidensfilens topptekst stemmer ikke med evidence_ref.git_sha`);
      if (r.test_ref !== null) {
        const command = ctx.evidence_command(evidence.path);
        if (command === null || !commandMentionsTest(command, r.test_ref)) add("evidence_command_unrelated", id, `${id}: kommandoen i evidensfilen nevner ikke radens test_ref ${r.test_ref}`);
      }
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
