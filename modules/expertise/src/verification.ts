import { sha256Hex } from "./canonical.ts";
import { scanQuarantined, type QuarantinedText } from "./injection-port.ts";
import { scanInjectionDeep } from "./injection-scanner.ts";
import type { Claim, ExpertPack, Source } from "./pack-schema.ts";
import { assertValidNow, deepFreeze, isoToMs } from "./primitives.ts";
import type { ItemKey, ItemKind } from "./provenance.ts";
import { evaluateSourceRights } from "./rights.ts";
import { jurisdictionCovers } from "./router.ts";

/**
 * WP-EX4 (HF4 EX-4, X17/X22/X23/T10, D-EX-06/09): VERIFIKASJONEN av en pakke før den kan promoteres. DETERMINISTISK, ren (ingen I/O, ingen klokke, ingen modell) og fail-closed: ett funn = ikke publiserbar.
 *
 *  - kilder: dato (mangler, frem i tid, publisert etter innhenting, eldre enn domenets freshness-vindu), primærhet, etterprøvbar lokator, råtekst i karantene, tom sjekksum,
 *  - rettigheter per kilde (ukjent = nektet): deling i pakkens scope, raw-retention, lisens (mangler, feil klasse, uten utløp/gjennomgang),
 *  - rådata (`captures`): ekte karantenehåndtak, sjekksum lik kildens, ingen injeksjon i råteksten,
 *  - claims: uavhengig støtte (Q-26, injisert som `SupportEvaluator` - uavhengighetsregelen eies av kunnskapsmaskineriet, ikke herfra), avledninger som påstår mer enn foreldrene (sterkere art, nye tall,
 *    bredere jurisdiksjon, nyere `as_of`), omstridte fakta, konflikter, utløpt/ikke ennå gyldig/frem i tid,
 *  - elementer: må hvile på claims; nye tall, bredere jurisdiksjon eller nyere `as_of` er ustøttede konklusjoner,
 *  - injeksjon (`scanInjectionDeep`) i HVERT tekstfelt.
 *
 * Funnene er lukkede regelnavn og id-er; innhold fra pakken eller kilden siteres aldri. Verifikasjonen påstår IKKE at en claim er sann - bare at proveniensen, rettighetene, datoene og sporene i pakken holder mål
 * (en bygger som forfalsker både kilde og råtekst fanges ikke deterministisk).
 */
export const VERIFICATION_RULES = deepFreeze([
  "capture_checksum_mismatch", "capture_duplicate", "capture_injection", "capture_missing", "capture_unknown_handle", "capture_unknown_source",
  "claim_as_of_in_future", "claim_conflict", "claim_disputed", "claim_expired", "claim_newer_than_evidence", "claim_not_yet_valid",
  "conclusion_newer_than_evidence", "conclusion_outside_jurisdiction", "derived_kind_too_strong", "element_without_claim", "injection_detected",
  "license_class_mismatch", "license_missing", "license_review_missing",
  "source_checksum_empty", "source_date_in_future", "source_date_missing", "source_locator_unverifiable", "source_not_captured", "source_primacy_inconsistent", "source_published_after_retrieved",
  "source_retention_not_permitted", "source_retrieved_in_future", "source_rights_unusable", "source_stale",
  "unsupported_claim", "unsupported_figure"
] as const);
export type VerificationRule = (typeof VERIFICATION_RULES)[number];

/** Det uavhengighetsregelen får se av en kilde (aldri råtekst). */
export interface SupportEvidence {
  source_id: string;
  primary: boolean;
  kind: Source["kind"];
  publisher: string | null;
  locator: string;
  checksum_sha256: string;
  published_at: string | null;
  retrieved_at: string;
}

export interface SupportResult {
  met: boolean;
  /** Kort maskinlesbar grunn (ikke fritekst fra kilden). */
  reason: string;
}

/** Uavhengighetsregelen for en claim med direkte kilder (Q-26). Registeret får den injisert; uten den verifiseres ingenting (fail-closed hos kalleren). */
export type SupportEvaluator = (evidence: readonly SupportEvidence[], now: Date) => SupportResult;

export interface VerificationContext {
  now: Date;
  support: SupportEvaluator;
  /** Råtekst-håndtak for kildene (karantene). Oppgitte håndtak kontrolleres alltid. */
  captures?: readonly QuarantinedText[];
  /** Krev et håndtak for HVER kilde (publiseringsveien). */
  require_captures?: boolean;
  /**
   * `publication` (standard): alle reglene. `storage` (registrering): kun det som gjelder VARIG LAGRING - rettigheter for lagring, lisensreglene, oppgitte rådata og injeksjon. Støtte, datoer og konklusjoner er
   * publiseringens krav (en registrert versjon er bare en kandidat).
   */
  stage?: "publication" | "storage";
}

export interface VerificationFinding {
  rule: VerificationRule;
  item_kind: ItemKind | "pack";
  item_id: string;
  path: string;
  detail: string;
}

export interface VerificationReport {
  ok: boolean;
  findings: VerificationFinding[];
  counts: { sources: number; claims: number; elements: number; findings: number };
}

const DAY_MS = 86_400_000;
const INTERNAL_KINDS: ReadonlySet<Source["kind"]> = new Set<Source["kind"]>(["company_internal", "user_provided"]);
/** Arter som påstår noe sikkert. En ren avledning eller et omstridt punkt kan ikke være en av dem. */
const ASSERTIVE_KINDS: readonly Claim["kind"][] = deepFreeze(["fact", "rule", "definition", "metric"]);
const RAW_BLOCKING_FINDINGS: readonly string[] = deepFreeze(["structural:tag_characters", "structural:chat_template_token", "structural:instruction_tag", "scan_error"]);
const rawBlocks = (finding: string): boolean => finding.startsWith("injection:") || RAW_BLOCKING_FINDINGS.includes(finding);

// ------------------------------------------------------------------------------------------------------------------------------------------------------------ tall og utsagnsform

const LIST_MARKER = /^\s*\d{1,2}[.)]\s+/;
/** Tall (og ISO-datoer) som ikke er del av en identifikator (`c-001`, `A4`, `RF-1030`). */
const FIGURE = /(?<![\p{L}\p{N}_.,])(?<![\p{L}\p{N}]-)(?:\d{4}-\d{2}-\d{2}|\d+(?:(?:[ \u00a0.,'’]\d{3})+(?!\d))?(?:[.,]\d+)?)/gu;
/** Ord som gjør tallet etter til en referanse (ikke en verdi). */
const IDENTIFIER_WORD = /(?:\b(?:section|sec\.|paragraph|para\.|class|chapter|article|art\.|category|type|level|step|tier|item|nr\.?|no\.|kapittel|paragraf|klasse|artikkel|punkt|ledd|trinn)|§)\s*$/i;

/** Lik form for samme verdi (`50 000`/`50,000`, `12,5`/`12.5`). Kun til sammenligning, aldri til visning. */
function normalizeFigure(raw: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const compact = raw.replace(/^-/, "").replace(/[ \u00a0'’]/g, "");
  const last = Math.max(compact.lastIndexOf("."), compact.lastIndexOf(","));
  let integer = compact;
  let fraction = "";
  if (last >= 0) {
    const head = compact.slice(0, last);
    const tail = compact.slice(last + 1);
    if (tail.length === 3 && head !== "0") integer = compact;
    else {
      integer = head;
      fraction = tail;
    }
  }
  integer = integer.replace(/[.,]/g, "").replace(/^0+(?=\d)/, "");
  fraction = fraction.replace(/0+$/, "");
  return fraction === "" ? integer : `${integer}.${fraction}`;
}

function figuresOf(text: string): string[] {
  return [...text.replace(LIST_MARKER, "").matchAll(FIGURE)].map((m) => normalizeFigure(m[0]));
}

interface Shape {
  template: string;
  values: string;
  negated: boolean;
}

const NEGATION = /\b(?:not|never|neither|nor|ikke|ingen|aldri|no(?!\.\s*\d))\b/g;

/** Utsagnet uten verdier og nektelser: to claims med samme form og ulike verdier/nektelse motsier hverandre. Referansetall (paragraf/seksjon) beholdes i formen. */
function shapeOf(statement: string): Shape {
  const flat = statement.toLowerCase().replace(/\s+/g, " ").trim().replace(/n['’]t\b/g, " not").replace(/\bcannot\b/g, "can not");
  const negations = flat.match(NEGATION)?.length ?? 0;
  const values: string[] = [];
  const masked = flat.replace(NEGATION, " ").replace(FIGURE, (match, offset: number, whole: string) => {
    if (IDENTIFIER_WORD.test(whole.slice(0, offset))) return match;
    values.push(normalizeFigure(match));
    return "#";
  });
  return { template: masked.replace(/\s+/g, " ").replace(/[ .;:!?]+$/, "").trim(), values: values.join("|"), negated: negations % 2 === 1 };
}

const jurisdictionsOverlap = (a: readonly string[], b: readonly string[]): boolean => a.some((j) => jurisdictionCovers(b, j, true)) || b.some((j) => jurisdictionCovers(a, j, true));
const coveredBy = (wanted: readonly string[], available: readonly string[]): boolean => wanted.every((j) => jurisdictionCovers(available, j, true));

function windowsOverlap(a: Claim, b: Claim): boolean {
  const from = (c: Claim): number => (c.valid_from === null ? Number.NEGATIVE_INFINITY : (isoToMs(c.valid_from) ?? Number.NEGATIVE_INFINITY));
  const until = (c: Claim): number => (c.valid_until === null ? Number.POSITIVE_INFINITY : (isoToMs(c.valid_until) ?? Number.POSITIVE_INFINITY));
  return from(a) <= until(b) && from(b) <= until(a);
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------ lokator

/** Offentlig vertsnavn: ingen IP-literaler, enkeltetiketter eller reserverte/private navnerom. */
function publicHost(locator: string): boolean {
  let host: string;
  try {
    host = new URL(locator).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  if (host.split(".").length < 2) return false;
  return !/\.(?:invalid|test|local|localhost|internal)$/.test(host) && !host.endsWith(".home.arpa");
}

/** Kan en annen (eller kalleren) finne kilden igjen? Fritekstsitater kan ikke etterprøves og aksepteres ikke. */
function verifiableLocator(source: Source): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(source.locator)?.[1]?.toLowerCase();
  const external = scheme === "https" ? publicHost(source.locator) : scheme === "urn" || scheme === "doi";
  if (source.kind === "company_internal") return scheme === "internal";
  if (source.kind === "user_provided") return scheme === "internal" || external;
  return external;
}

function primacyConsistent(source: Source): boolean {
  if (source.kind === "official_primary") return source.primacy === "primary";
  if (source.kind === "standard_body") return source.primacy !== "tertiary";
  if (source.kind === "secondary_publication" || source.kind === "web_other" || source.kind === "licensed_database") return source.primacy !== "primary";
  return true;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------ injeksjon

/** WP-EX4: hvert tekstfelt i en pakke, med hvilket element det tilhører. Delt av den deterministiske verifikasjonen og den modellbaserte kontrollen (samme dekning). */
export interface TextLeaf {
  path: string;
  text: string;
  item_kind: ItemKind | "pack";
  item_id: string;
}

const COLLECTIONS: ReadonlyArray<readonly [string, ItemKind, string]> = deepFreeze([
  ["sources", "source", "source_id"], ["claims", "claim", "claim_id"], ["procedures", "procedure", "procedure_id"], ["decision_trees", "decision_tree", "tree_id"],
  ["examples", "example", "example_id"], ["checklists", "checklist", "checklist_id"], ["known_unknowns", "known_unknown", "unknown_id"]
]);

export function textLeaves(pack: ExpertPack): TextLeaf[] {
  const out: TextLeaf[] = [];
  const walk = (value: unknown, path: string, item_kind: ItemKind | "pack", item_id: string): void => {
    if (typeof value === "string") out.push({ path, text: value, item_kind, item_id });
    else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}.${i}`, item_kind, item_id));
    else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`, item_kind, item_id);
  };
  for (const [key, value] of Object.entries(pack)) {
    const collection = COLLECTIONS.find(([name]) => name === key);
    if (collection === undefined) walk(value, key, "pack", key);
    else {
      const [, kind, idField] = collection;
      (value as ReadonlyArray<Record<string, unknown>>).forEach((item, i) => walk(item, `${key}.${i}`, kind, String(item[idField])));
    }
  }
  return out;
}

function injectionFindings(pack: ExpertPack, now: Date): VerificationFinding[] {
  const out: VerificationFinding[] = [];
  for (const leaf of textLeaves(pack)) {
    const scan = scanInjectionDeep(leaf.text, now);
    if (!scan.clean) out.push({ rule: "injection_detected", item_kind: leaf.item_kind, item_id: leaf.item_id, path: leaf.path, detail: scan.findings[0] ?? "injection" });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------ verifikasjonen

interface Element {
  kind: ItemKind;
  id: string;
  path: string;
  claimRefs: string[];
  texts: string[];
  jurisdictions: readonly string[] | null;
  as_of: string | null;
}

type AddFinding = (rule: VerificationRule, item_kind: ItemKind | "pack", item_id: string, path: string, detail?: string) => void;

/** Publiseringens krav til claims og elementer: datoer, avledninger, uavhengig støtte, omstridte punkter, konflikter og ustøttede konklusjoner. */
function conclusionFindings(pack: ExpertPack, ctx: VerificationContext, base: { nowMs: number; today: string; unusable: ReadonlySet<string> }, add: AddFinding): void {
  const { nowMs, today, unusable } = base;
  const sourceById = new Map(pack.sources.map((s) => [s.source_id, s]));
  const claimById = new Map(pack.claims.map((c) => [c.claim_id, c]));
  const claimFigures = new Map(pack.claims.map((c) => [c.claim_id, figuresOf(c.statement)]));
  const figuresIn = (claimIds: readonly string[]): Set<string> => new Set(claimIds.flatMap((id) => claimFigures.get(id) ?? []));
  const unsupportedIn = (text: string, available: ReadonlySet<string>): boolean => figuresOf(text).some((f) => !available.has(f));

  pack.claims.forEach((claim, i) => {
    const flag = (rule: VerificationRule): void => add(rule, "claim", claim.claim_id, `claims.${i}`);
    if (claim.as_of > today) flag("claim_as_of_in_future");
    if (claim.valid_until !== null && (isoToMs(claim.valid_until) ?? 0) + DAY_MS <= nowMs) flag("claim_expired");
    if (claim.valid_from !== null && (isoToMs(claim.valid_from) ?? Number.POSITIVE_INFINITY) > nowMs) flag("claim_not_yet_valid");
    if (claim.evidence_refs.length > 0) {
      const newestRetrieval = claim.evidence_refs.map((r) => sourceById.get(r)?.retrieved_at.slice(0, 10) ?? "").reduce((a, b) => (a > b ? a : b), "");
      if (claim.as_of > newestRetrieval) flag("claim_newer_than_evidence");
      return;
    }
    const parents = claim.derived_from.flatMap((id) => claimById.get(id) ?? []);
    if (ASSERTIVE_KINDS.includes(claim.kind)) flag("derived_kind_too_strong");
    if (unsupportedIn(claim.statement, figuresIn(claim.derived_from))) flag("unsupported_figure");
    if (!coveredBy(claim.jurisdictions, parents.flatMap((p) => p.jurisdictions))) flag("conclusion_outside_jurisdiction");
    const newestParent = parents.map((p) => p.as_of).reduce((a, b) => (a > b ? a : b), "");
    if (claim.as_of > newestParent) flag("conclusion_newer_than_evidence");
  });

  // Uavhengig støtte (Q-26). Avledninger arver: en ustøttet forelder gjør avledningen ustøttet.
  const supportMemo = new Map<string, string | null>();
  const supportIssue = (id: string, stack: Set<string>): string | null => {
    const known = supportMemo.get(id);
    if (known !== undefined) return known;
    const claim = claimById.get(id);
    if (claim === undefined || stack.has(id)) return "parent_unsupported";
    stack.add(id);
    let issue: string | null = null;
    if (claim.evidence_refs.length > 0) {
      const evidence = claim.evidence_refs.flatMap((ref) => {
        const s = unusable.has(ref) ? undefined : sourceById.get(ref);
        return s === undefined ? [] : [{ source_id: s.source_id, primary: s.primacy === "primary", kind: s.kind, publisher: s.publisher, locator: s.locator, checksum_sha256: s.checksum_sha256, published_at: s.published_at, retrieved_at: s.retrieved_at }];
      });
      const result = ctx.support(evidence, ctx.now);
      if (result.met !== true) issue = result.reason;
    }
    if (issue === null && claim.derived_from.some((parent) => supportIssue(parent, stack) !== null)) issue = "parent_unsupported";
    stack.delete(id);
    supportMemo.set(id, issue);
    return issue;
  };
  pack.claims.forEach((claim, i) => {
    const issue = supportIssue(claim.claim_id, new Set());
    if (issue !== null) add("unsupported_claim", "claim", claim.claim_id, `claims.${i}`, issue);
  });

  const disputed = new Set(pack.known_unknowns.filter((u) => u.kind === "disputed").flatMap((u) => u.claim_refs));
  pack.claims.forEach((claim, i) => {
    if (disputed.has(claim.claim_id) && ASSERTIVE_KINDS.includes(claim.kind)) add("claim_disputed", "claim", claim.claim_id, `claims.${i}`);
  });

  const shapes = pack.claims.map((c) => ({ claim: c, shape: shapeOf(c.statement) }));
  const byTemplate = new Map<string, typeof shapes>();
  for (const entry of shapes) byTemplate.set(entry.shape.template, [...(byTemplate.get(entry.shape.template) ?? []), entry]);
  const conflicting = new Set<string>();
  for (const group of byTemplate.values()) {
    for (let j = 1; j < group.length; j += 1) {
      const b = group[j] as (typeof shapes)[number];
      for (let i = 0; i < j; i += 1) {
        const a = group[i] as (typeof shapes)[number];
        const differs = a.shape.values !== b.shape.values || a.shape.negated !== b.shape.negated;
        if (differs && !conflicting.has(b.claim.claim_id) && jurisdictionsOverlap(a.claim.jurisdictions, b.claim.jurisdictions) && windowsOverlap(a.claim, b.claim)) {
          conflicting.add(b.claim.claim_id);
          add("claim_conflict", "claim", b.claim.claim_id, `claims.${pack.claims.indexOf(b.claim)}`, `conflicts_with:${a.claim.claim_id}`);
        }
      }
    }
  }

  // Elementer: må hvile på claims, og kan ikke påstå mer enn claims-ene (nye tall, bredere jurisdiksjon, nyere dato).
  const elements: Element[] = [
    ...pack.procedures.map((p, i): Element => ({
      kind: "procedure", id: p.procedure_id, path: `procedures.${i}`, claimRefs: [...p.claim_refs, ...p.steps.flatMap((s) => s.claim_refs)],
      texts: [p.title, p.purpose, ...p.preconditions, ...p.steps.map((s) => s.text)], jurisdictions: p.jurisdictions, as_of: p.as_of
    })),
    ...pack.decision_trees.map((t, i): Element => ({
      kind: "decision_tree", id: t.tree_id, path: `decision_trees.${i}`, claimRefs: [...t.claim_refs],
      texts: [
        t.title,
        ...t.nodes.map((n) => n.text),
        ...t.nodes.flatMap((n) => n.branches.flatMap((b) => (Array.isArray(b.when.value) ? b.when.value : [b.when.value]).filter((v) => typeof v === "number").map((v) => String(v))))
      ],
      jurisdictions: t.jurisdictions, as_of: t.as_of
    })),
    ...pack.examples.map((e, i): Element => ({ kind: "example", id: e.example_id, path: `examples.${i}`, claimRefs: [...e.claim_refs], texts: [], jurisdictions: null, as_of: null })),
    ...pack.checklists.map((c, i): Element => ({
      kind: "checklist", id: c.checklist_id, path: `checklists.${i}`, claimRefs: [...c.claim_refs, ...c.items.flatMap((item) => item.claim_refs)],
      texts: [c.title, ...c.items.map((item) => item.text)], jurisdictions: null, as_of: null
    }))
  ];
  for (const element of elements) {
    const flag = (rule: VerificationRule): void => add(rule, element.kind, element.id, element.path);
    if (element.claimRefs.length === 0) {
      flag("element_without_claim");
      continue;
    }
    const available = figuresIn(element.claimRefs);
    if (element.texts.some((text) => unsupportedIn(text, available))) flag("unsupported_figure");
    const cited = element.claimRefs.flatMap((id) => claimById.get(id) ?? []);
    if (element.jurisdictions !== null && !coveredBy(element.jurisdictions, cited.flatMap((c) => c.jurisdictions))) flag("conclusion_outside_jurisdiction");
    const newest = cited.map((c) => c.as_of).reduce((a, b) => (a > b ? a : b), "");
    if (element.as_of !== null && element.as_of > newest) flag("conclusion_newer_than_evidence");
  }
}

export function verifyExpertPack(pack: ExpertPack, ctx: VerificationContext): VerificationReport {
  const nowMs = assertValidNow(ctx.now);
  const publication = ctx.stage !== "storage";
  const findings: VerificationFinding[] = [];
  const add = (rule: VerificationRule, item_kind: ItemKind | "pack", item_id: string, path: string, detail: string = rule): void => {
    findings.push({ rule, item_kind, item_id, path, detail });
  };
  const unusable = new Set<string>();
  const sourceById = new Map(pack.sources.map((s) => [s.source_id, s]));
  const emptyChecksum = sha256Hex("");

  pack.sources.forEach((source, i) => {
    const flag = (rule: VerificationRule, detail: string = rule): void => {
      unusable.add(source.source_id);
      add(rule, "source", source.source_id, `sources.${i}`, detail);
    };
    const published = source.published_at === null ? null : isoToMs(source.published_at);
    const retrieved = isoToMs(source.retrieved_at);
    if (publication) {
      if (source.published_at === null && !INTERNAL_KINDS.has(source.kind)) flag("source_date_missing");
      if (source.published_at !== null && (published === null || published > nowMs)) flag("source_date_in_future");
      if (retrieved === null || retrieved > nowMs) flag("source_retrieved_in_future");
      else if (nowMs - retrieved > pack.expert.freshness_window_days * DAY_MS) flag("source_stale");
      if (published !== null && retrieved !== null && published > retrieved) flag("source_published_after_retrieved");
      if (source.quarantine_ref === null) flag("source_not_captured");
      if (!primacyConsistent(source)) flag("source_primacy_inconsistent");
      if (!verifiableLocator(source)) flag("source_locator_unverifiable");
      if (source.checksum_sha256 === emptyChecksum) flag("source_checksum_empty");
      const retention = evaluateSourceRights(source.rights, { purpose: "raw_retention", now: ctx.now, retrieved_at: source.retrieved_at });
      if (!retention.allowed) flag("source_retention_not_permitted", retention.reasons[0] ?? "source_retention_not_permitted");
    }

    // Lagring krever avledningsrett og kjent videredeling; publisering krever i tillegg at videredelingen dekker pakkens scope.
    const use = publication
      ? evaluateSourceRights(source.rights, { purpose: "share", now: ctx.now, target_scope: pack.expert.scope.kind })
      : evaluateSourceRights(source.rights, { purpose: "durable_storage", now: ctx.now });
    if (!use.allowed) flag("source_rights_unusable", use.reasons[0] ?? "source_rights_unusable");
    if (source.kind === "licensed_database" && source.rights.license_id === null) flag("license_missing");
    if (source.kind === "licensed_database" && source.evidence_class === "public_shareable") flag("license_class_mismatch");
    if (source.rights.license_id !== null && source.rights.license_expires_at === null && source.rights.review_due_at === null) flag("license_review_missing");
  });

  // Rådata: hvert oppgitt håndtak må være ekte og høre til en kilde; publiseringsveien krever ett per kilde.
  const captured = new Map<string, QuarantinedText>();
  for (const handle of ctx.captures ?? []) {
    const id = String(handle.source_id);
    const scan = scanQuarantined(handle, ctx.now);
    const flag = (rule: VerificationRule): void => {
      unusable.add(id);
      add(rule, "source", sourceById.has(id) ? id : "unknown", "captures");
    };
    if (scan.findings.length === 1 && scan.findings[0] === "scan_error") flag("capture_unknown_handle");
    else if (!sourceById.has(id)) flag("capture_unknown_source");
    else if (captured.has(id)) flag("capture_duplicate");
    else {
      captured.set(id, handle);
      if (scan.findings.some(rawBlocks)) flag("capture_injection");
    }
  }
  pack.sources.forEach((source, i) => {
    const handle = captured.get(source.source_id);
    if (handle === undefined) {
      if (ctx.require_captures === true) {
        unusable.add(source.source_id);
        add("capture_missing", "source", source.source_id, `sources.${i}`);
      }
      return;
    }
    if (handle.checksum_sha256 !== source.checksum_sha256) {
      unusable.add(source.source_id);
      add("capture_checksum_mismatch", "source", source.source_id, `sources.${i}`);
    }
  });

  if (publication) conclusionFindings(pack, ctx, { nowMs, today: ctx.now.toISOString().slice(0, 10), unusable }, add);

  findings.push(...injectionFindings(pack, ctx.now));

  return {
    ok: findings.length === 0,
    findings,
    counts: {
      sources: pack.sources.length,
      claims: pack.claims.length,
      elements: pack.procedures.length + pack.decision_trees.length + pack.examples.length + pack.checklists.length + pack.known_unknowns.length,
      findings: findings.length
    }
  };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------ eksport/deling

export interface VerificationExclusions {
  /** Kilder som holdes tilbake (lisensregler eller injeksjon); alt som hviler på dem fjernes transitivt av eksportfilteret. */
  sources: string[];
  items: ItemKey[];
  /** Funn utenfor de navngitte samlingene (f.eks. ekspertens tittel): hele pakken holdes tilbake. */
  pack_blocked: boolean;
}

/** Det eksport/deling må holde tilbake i tillegg til rettighetsfilterets egne regler (versjoner publisert før verifikasjonen kan inneholde det). */
export function verificationExclusions(pack: ExpertPack, now: Date): VerificationExclusions {
  assertValidNow(now);
  const sources = new Set<string>();
  const items = new Map<string, ItemKey>();
  let blocked = false;
  for (const s of pack.sources) {
    if (s.kind === "licensed_database" && (s.rights.license_id === null || s.evidence_class === "public_shareable")) sources.add(s.source_id);
    if (s.rights.license_id !== null && s.rights.license_expires_at === null && s.rights.review_due_at === null) sources.add(s.source_id);
  }
  for (const f of injectionFindings(pack, now)) {
    if (f.item_kind === "pack") blocked = true;
    else if (f.item_kind === "source") sources.add(f.item_id);
    else items.set(`${f.item_kind}:${f.item_id}`, { kind: f.item_kind, id: f.item_id });
  }
  return { sources: [...sources].sort(), items: [...items.values()], pack_blocked: blocked };
}
