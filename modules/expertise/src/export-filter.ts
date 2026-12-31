import { lostWithCaveats } from "./caveats.ts";
import { ExpertPackSchema, type ExpertPack, type KnownUnknown, type Source } from "./pack-schema.ts";
import { assertValidNow } from "./primitives.ts";
import { analyzeProvenance, audienceFor, audienceViolations, itemKeyString, itemScopeBelowAudience, taintOfSource, type AudienceRef, type AudienceRefsInput, type ItemKey, type ItemKind } from "./provenance.ts";
import { evaluateSourceRights, type RightsPurpose } from "./rights.ts";
import type { PackScope } from "./scope.ts";

/**
 * WP-EX0a (K6, X23, X37, T10, D-EX-09): rettighetsfiltrert eksport/deling/varig lagring. Prinsippet er FRAVAER, ikke maskering: det som ikke kan eksporteres er IKKE med i resultatet
 * (ingen `[redacted]`, ingen hull som avslorer at noe finnes), og ingenting i resultatet peker paa det som er fjernet. Et element utelukkes naar NOEN av kildene det hviler paa (transitivt
 * gjennom avledede claims) ikke har rett til formaalet, naar kilden/innholdet ikke kan ligge i publikumsscopet (intern klasse), eller naar opphavet ikke er publikums organisasjon
 * (org-isolasjon, samme regel som publiseringsporten), eller naar innholdets DEKLARERTE scope er smalere enn publikumsscopet (`audience:item_scope_below_audience`, samme regel som portens
 * `pack_scope_exceeds_item_scope`). Ukjent rett, utloept lisens og forfalt gjennomgang utelukker (fail-closed). Ugyldig `now` kaster `RangeError("invalid_now")`, ukjent/manglende `purpose` `RangeError("invalid_purpose")`.
 * `excluded` er revisjonsutdata til INTERN logg og skal aldri serialiseres inn i en eksportert pakke.
 */
export type FilterPurpose = "durable" | "share" | "export";

const PURPOSE: Readonly<Record<FilterPurpose, RightsPurpose>> = { durable: "durable_storage", share: "share", export: "export" };

export interface FilterContext {
  now: Date;
  purpose: FilterPurpose;
  /** Hvem innholdet gaar til. Standard: pakkens eget scope. */
  audience_scope?: PackScope;
  /** Opake organisasjonsreferanser for publikum naar de avviker fra pakkens egne (org-isolasjon). Manglende selskapsreferanse for et internt selskapsopphav = utelukket (fail-closed). */
  audience_refs?: AudienceRefsInput;
  /** WP-EX4: kilder og elementer verifikasjonen holder tilbake (`verificationExclusions`); alt som hviler paa dem fjernes transitivt, akkurat som for rettighetene. */
  exclude_sources?: readonly string[];
  exclude_items?: readonly ItemKey[];
}

export interface ExcludedItem {
  kind: ItemKind;
  id: string;
  reasons: string[];
}

export interface FilterResult {
  /** Den filtrerte, validerte pakken. `null` naar ingenting gjenstaar (ingen claims). */
  pack: ExpertPack | null;
  excluded: ExcludedItem[];
}

export function audienceOfContext(pack: ExpertPack, ctx: Pick<FilterContext, "audience_scope" | "audience_refs">): AudienceRef {
  return audienceFor(pack.expert.scope, ctx.audience_scope ?? pack.expert.scope.kind, ctx.audience_refs);
}

export function filterPackByRights(pack: ExpertPack, ctx: FilterContext): FilterResult {
  assertValidNow(ctx.now);
  // Ukjent/manglende formaal kaster (A-D1): `PURPOSE[ukjent]` ville gitt `undefined`/et prototypemedlem og en stille «alt tillatt».
  if (typeof ctx.purpose !== "string" || !Object.hasOwn(PURPOSE, ctx.purpose)) throw new RangeError("invalid_purpose");
  const rightsPurpose = PURPOSE[ctx.purpose];
  const audience = audienceOfContext(pack, ctx);
  const report = analyzeProvenance(pack, ctx.now);
  const excluded: ExcludedItem[] = [];

  const withheld = new Set((ctx.exclude_items ?? []).map((k) => itemKeyString(k)));
  const withheldSources = new Set(ctx.exclude_sources ?? []);

  const badSources = new Map<string, string[]>();
  for (const s of pack.sources) {
    const rights = evaluateSourceRights(s.rights, { purpose: rightsPurpose, now: ctx.now, target_scope: audience.scope });
    const reasons: string[] = [...rights.reasons, ...audienceViolations(taintOfSource(s, ctx.now), audience).map((v) => v.code)];
    if (withheldSources.has(s.source_id) || withheld.has(itemKeyString({ kind: "source", id: s.source_id }))) reasons.push("verification:withheld");
    if (reasons.length > 0) {
      badSources.set(s.source_id, reasons);
      excluded.push({ kind: "source", id: s.source_id, reasons });
    }
  }

  // Et innholdselement utelukkes ogsaa naar DETS effektive taint (deklarert etikett + kilder + avledning) ikke kan vises for publikum, eller naar det deklarerte scopet er smalere enn publikumsscopet.
  const audienceReasons = (kind: ItemKind, id: string): string[] => {
    const held = withheld.has(itemKeyString({ kind, id })) ? ["verification:withheld"] : [];
    const item = report.byKey.get(itemKeyString({ kind, id }));
    if (item === undefined) return held;
    const reasons = [...held, ...audienceViolations(item.effective, audience).map((v) => `audience:${v.code}`)];
    if (itemScopeBelowAudience(item.evidence_scope, audience)) reasons.push("audience:item_scope_below_audience");
    return reasons;
  };

  const claimById = new Map(pack.claims.map((c) => [c.claim_id, c]));
  const claimReasons = new Map<string, string[]>();
  const resolved = new Set<string>();
  const visiting = new Set<string>();
  const claimExcluded = (id: string): string[] => {
    if (resolved.has(id)) return claimReasons.get(id) ?? [];
    const claim = claimById.get(id);
    if (claim === undefined || visiting.has(id)) return [];
    visiting.add(id);
    const reasons: string[] = [];
    for (const s of claim.evidence_refs) if (badSources.has(s)) reasons.push(`source_excluded:${s}`);
    for (const p of claim.derived_from) if (claimExcluded(p).length > 0) reasons.push(`derived_from_excluded:${p}`);
    reasons.push(...audienceReasons("claim", id));
    visiting.delete(id);
    resolved.add(id);
    if (reasons.length > 0) claimReasons.set(id, reasons);
    return reasons;
  };
  for (const c of pack.claims) claimExcluded(c.claim_id);
  // Et omstridt punkt er forbeholdet til claim-ene det peker på: kan punktet eller én av claim-ene i det ikke vises for publikum, utelukkes alle claim-ene i punktet (aldri en claim uten forbeholdet).
  const caveatLost = (u: KnownUnknown): boolean => u.evidence_refs.some((s) => badSources.has(s)) || audienceReasons("known_unknown", u.unknown_id).length > 0;
  for (const [id, reason] of lostWithCaveats(pack, new Set(claimReasons.keys()), caveatLost)) claimReasons.set(id, [reason]);
  for (const c of pack.claims) {
    const r = claimReasons.get(c.claim_id);
    if (r !== undefined) excluded.push({ kind: "claim", id: c.claim_id, reasons: r });
  }

  const refReasons = (kind: ItemKind, id: string, claimRefs: readonly string[], evidenceRefs: readonly string[]): string[] => {
    const reasons: string[] = [];
    for (const c of claimRefs) if (claimReasons.has(c)) reasons.push(`claim_excluded:${c}`);
    for (const s of evidenceRefs) if (badSources.has(s)) reasons.push(`source_excluded:${s}`);
    reasons.push(...audienceReasons(kind, id));
    return reasons;
  };
  const keep = <T>(list: readonly T[], kind: ItemKind, idOf: (v: T) => string, refsOf: (v: T) => [readonly string[], readonly string[]]): T[] =>
    list.filter((v) => {
      const [claimRefs, evidenceRefs] = refsOf(v);
      const reasons = refReasons(kind, idOf(v), claimRefs, evidenceRefs);
      if (reasons.length > 0) excluded.push({ kind, id: idOf(v), reasons });
      return reasons.length === 0;
    });

  const procedures = keep(pack.procedures, "procedure", (p) => p.procedure_id, (p) => [[...p.claim_refs, ...p.steps.flatMap((s) => s.claim_refs)], p.evidence_refs]);
  const decisionTrees = keep(pack.decision_trees, "decision_tree", (t) => t.tree_id, (t) => [t.claim_refs, t.evidence_refs]);
  const examples = keep(pack.examples, "example", (e) => e.example_id, (e) => [e.claim_refs, e.evidence_refs]);
  const checklists = keep(pack.checklists, "checklist", (c) => c.checklist_id, (c) => [[...c.claim_refs, ...c.items.flatMap((i) => i.claim_refs)], c.evidence_refs]);
  const knownUnknowns = keep(pack.known_unknowns, "known_unknown", (k) => k.unknown_id, (k) => [k.claim_refs, k.evidence_refs]);

  const removed = new Set(excluded.map((e) => e.id));
  const claims = pack.claims.filter((c) => !claimReasons.has(c.claim_id));
  if (claims.length === 0) return { pack: null, excluded };

  // Endringsloggen er strukturert (kun id-er, ingen fritekst): id-er som er fjernet strykes, og en oppfoering som KUN pekte paa fjernede id-er utelates helt.
  const trimmed = pack.changelog
    .map((entry) => ({ entry, kept: entry.affected_ids.filter((id) => !removed.has(id)) }))
    .filter(({ entry, kept }) => kept.length > 0 || entry.affected_ids.length === 0)
    .map(({ entry, kept }) => ({ ...entry, affected_ids: kept }));
  const first = pack.changelog[0];
  // En gyldig pakke har minst en oppfoering: blir ingen igjen, beholdes den foerste uten id-er (kun struktur, ingenting som peker paa fjernet innhold).
  const changelog = trimmed.length > 0 || first === undefined ? trimmed : [{ ...first, affected_ids: [] }];

  const candidate = {
    ...pack,
    sources: pack.sources.filter((s) => !badSources.has(s.source_id)),
    claims,
    procedures,
    decision_trees: decisionTrees,
    examples,
    checklists,
    known_unknowns: knownUnknowns,
    changelog
  };
  // Eksportert innhold er alltid en gyldig pakke (ingen hengende referanser). Brister dette er det en feil i filteret og vi kaster hoyt i stedet for aa eksportere noe halvgyldig.
  return { pack: ExpertPackSchema.parse(candidate), excluded };
}

/** Rettighetsfiltrert eksport (menneskelesbar bunt). */
export function exportPack(pack: ExpertPack, ctx: Omit<FilterContext, "purpose">): FilterResult {
  return filterPackByRights(pack, { ...ctx, purpose: "export" });
}

/**
 * Lekkasjekontroll: finnes noe av det utelukkede materialet (id, tittel, lokator, sjekksum, og claim-tekst som ikke ogsaa staar i beholdt innhold) i den serialiserte utdata?
 * Brukes av tester og av scope-/rettighetssuiten (K9). Tom liste = ingen lekkasje.
 */
export function findExportLeaks(original: ExpertPack, filtered: ExpertPack | null, excluded: readonly ExcludedItem[]): string[] {
  if (filtered === null) return [];
  const haystack = JSON.stringify(filtered);
  const leaks = new Set<string>();
  const excludedIds = new Set(excluded.map((e) => e.id));
  const sourceById = new Map<string, Source>(original.sources.map((s) => [s.source_id, s]));
  const retainedTexts = new Set<string>(filtered.claims.map((c) => c.statement));
  // Kildens beskrivende felt (tittel/lokator/sjekksum) soekes i haystack UTEN de beholdte kildenes EGNE felt: en utelukket tittel som tilfeldigvis er et prefiks av en beholdt tittel er ikke en lekkasje.
  const retainedMeta = filtered.sources.flatMap((s) => [s.title, s.locator, s.checksum_sha256]).map((t) => JSON.stringify(t).slice(1, -1));
  const sourceMetaHaystack = retainedMeta.reduce((text, meta) => (meta === "" ? text : text.split(meta).join("<retained-source-field>")), haystack);
  for (const e of excluded) {
    if (haystack.includes(JSON.stringify(e.id))) leaks.add(`id:${e.id}`);
    if (e.kind === "source") {
      const s = sourceById.get(e.id);
      if (s !== undefined) {
        for (const text of [s.title, s.locator, s.checksum_sha256]) if (sourceMetaHaystack.includes(JSON.stringify(text).slice(1, -1))) leaks.add(`source_text:${e.id}`);
      }
    }
    if (e.kind === "claim") {
      const c = original.claims.find((x) => x.claim_id === e.id);
      if (c !== undefined && !retainedTexts.has(c.statement) && haystack.includes(JSON.stringify(c.statement).slice(1, -1))) leaks.add(`claim_text:${e.id}`);
    }
  }
  // Ingen hengende referanser til noe utelukket.
  const refs = [
    ...filtered.claims.flatMap((c) => [...c.evidence_refs, ...c.derived_from]),
    ...filtered.procedures.flatMap((p) => [...p.claim_refs, ...p.evidence_refs, ...p.steps.flatMap((s) => s.claim_refs)]),
    ...filtered.decision_trees.flatMap((t) => [...t.claim_refs, ...t.evidence_refs]),
    ...filtered.examples.flatMap((e) => [...e.claim_refs, ...e.evidence_refs]),
    ...filtered.checklists.flatMap((c) => [...c.claim_refs, ...c.evidence_refs, ...c.items.flatMap((i) => i.claim_refs)]),
    ...filtered.known_unknowns.flatMap((k) => [...k.claim_refs, ...k.evidence_refs]),
    ...filtered.changelog.flatMap((c) => c.affected_ids)
  ];
  for (const r of refs) if (excludedIds.has(r)) leaks.add(`dangling:${r}`);
  return [...leaks].sort();
}
