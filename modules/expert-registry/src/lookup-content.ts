import { analyzeProvenance, filterPackByRights, itemKeyString, lostWithCaveats, neutralizeText, taintOfSource, type ExpertPack, type ItemKind } from "./expertise-adapter.ts";

/**
 * WP-EX1: HVA av en re-verifisert ekspertpakke som kan vises for en bestemt bruker, akkurat nå, på akkurat denne kanalen (ren funksjon: ingen database, ingen klokke, ingen logging).
 * Rekkefølgen er fast og alt feiler lukket: (1) rettighetene (`filterPackByRights`, formål «share», publikum er brukeren selv), (2) claimenes gyldighetsvindu (utløpt eller ikke-gyldig-ennå, og alt som er utledet av eller peker på dem, faller bort),
 * (3) kanalen (beskyttet innhold forsvinner helt på kanaler som ikke viser beskyttede data), (4) nøytralisering per utlevert side (X18/D-EX-06: forsvar i dybden, kompileringsporten har allerede skannet pakken).
 * I ALLE ledd holdes et omstridt punkt (`disputed`) samlet: faller forbeholdet (også når det ikke kan vises) eller én av claim-ene i punktet, faller alle claim-ene det peker på (aldri en claim uten forbeholdet).
 * «Beskyttet» er alt som ikke beviselig er offentlig delbart: en ikke-global pakke i sin helhet, og i en global pakke hver enhet med lisensiert eller intern proveniens (også arvet gjennom avledning). Skyskjermen bruker det samme merket.
 * Pakketekst returneres kun i typede felt (`text`, `detail`, ...): den får aldri gi verktøyrett, budsjett eller legitimasjon (verktøykravene i pakken leveres ikke i det hele tatt).
 */
export const LOOKUP_SECTIONS = Object.freeze(["claims", "procedures", "checklists", "decision_trees", "examples", "known_unknowns", "sources"] as const);
export type LookupSection = (typeof LOOKUP_SECTIONS)[number];

/**
 * Øvre tegnbudsjett for enhetene i ett svar. Den strammeste grensen er ikke verktøyets 20 000 tegn, men den lokale modellen, som får høyst 6000 tegn av hele resultatet (`renderToolResultTextForLocal`): sidene må være så små at
 * merknader, forbehold, ferskhet, pakkeopplysninger OG alle enhetene på siden kommer fram. Resten av en seksjon hentes med `next_offset`.
 */
export const MAX_PAGE_CHARS = 3_500;
export const MAX_PAGE_UNITS = 20;
/** En enkelt enhet som er større enn dette kan ikke vises (en kuttet betingelse eller regel ville villede): gruppen utelates. */
export const MAX_UNIT_CHARS = 3_500;
const MAX_UNIT_REFS = 40;

export type LookupUnitType = "claim" | "procedure" | "precondition" | "step" | "checklist" | "check_item" | "decision_tree" | "node" | "example" | "known_unknown" | "source";

export interface LookupUnit {
  readonly type: LookupUnitType;
  readonly ref: string;
  /** Enheten den hører til (steg -> prosedyre, node -> tre, punkt -> sjekkliste). */
  readonly part_of?: string;
  readonly text: string;
  readonly detail?: string;
  readonly publisher?: string;
  readonly locator?: string;
  readonly as_of?: string;
  readonly valid_until?: string;
  readonly jurisdictions?: readonly string[];
  readonly refs?: readonly string[];
  readonly escalation?: string;
  readonly protected: boolean;
  /** Gruppen enheten hører til står ikke samlet på denne siden (større enn en side, eller lesingen startet midt i den). */
  readonly partial?: true;
  /** Kun sammen med `partial`: lasteren har kontrollert HELE gruppen (se `pageOfSection`), så skyskjermen kan godta delen. */
  readonly group_ok?: true;
}

/** Skyskjermens svar på «kan denne ene enheten gå til en skymodell?», gitt inn av composition root (lasteren kjenner ikke skjermen). Kun eksakt `true` er et ja. */
export type CloudSafeUnit = (unit: LookupUnit) => boolean;

export interface ContentContext {
  readonly now: Date;
  /** Publikum: brukerens egne referanser (fra medlemskapet), aldri fra pakken eller modellen. */
  readonly company_ref: string | null;
  readonly user_ref: string | null;
  /** Viser kanalen beskyttede data? */
  readonly protected_channel: boolean;
  /** Det bruk-tids-porten (`LookupDeps.excludeAtUse`) holder tilbake utover reglene her. */
  readonly exclusions?: UseExclusions;
}

/** Hva en bruk-tids-kontroll holder tilbake: samme form som `withheld` fra verifikasjonens kontroll ved bruk (WP-EX4 `checkPackForUse`), som er koblet på lasteren med `verificationAtUse` (`lookup.ts`, bak `JARVIS_EXPERT_VERIFY`). */
export interface UseExclusions {
  readonly pack_blocked: boolean;
  readonly sources: readonly string[];
  readonly items: readonly { readonly kind: ItemKind; readonly id: string }[];
}

const HELD_KINDS: ReadonlySet<string> = new Set<ItemKind>(["source", "claim", "procedure", "decision_tree", "example", "checklist", "known_unknown"]);

/** Et portsvar vi ikke kan lese er ikke «ingenting å holde tilbake»: lasteren nekter da. */
export function isUseExclusions(value: unknown): value is UseExclusions {
  if (value === null || typeof value !== "object") return false;
  const { pack_blocked, sources, items } = value as Record<string, unknown>;
  return (
    typeof pack_blocked === "boolean" &&
    Array.isArray(sources) && sources.every((s) => typeof s === "string") &&
    Array.isArray(items) && items.every((i: { kind?: unknown; id?: unknown } | null) => i !== null && typeof i === "object" && typeof i.id === "string" && HELD_KINDS.has(String(i.kind)))
  );
}

export interface PackView {
  /** Pakkens tittel, allerede nøytralisert. */
  readonly title: string;
  /** Kun det som kan vises (rettigheter, gyldighet, kanal). Ikke nøytralisert ennå. */
  readonly pack: ExpertPack;
  /** Hele pakken er beskyttet (scopet er ikke `global`). */
  readonly protected_pack: boolean;
  isProtected(kind: ItemKind, id: string): boolean;
}

export type ViewResult = { readonly ok: true; readonly view: PackView } | { readonly ok: false; readonly reason: "rights" | "expired" | "unsafe_content" };

export interface ContentPage {
  readonly units: readonly LookupUnit[];
  /** Antall synlige enheter i seksjonen (etter rettigheter, gyldighet og kanal; før nøytralisering). */
  readonly total_units: number;
  readonly next_offset: number | null;
  /** Enheter på denne siden som ble utelatt fordi teksten var usikker eller for stor (hele gruppen de hører til faller). */
  readonly removed_units: number;
}

export type SectionCounts = Readonly<Record<LookupSection, number>>;

const keyOf = (kind: ItemKind, id: string): string => itemKeyString({ kind, id });

interface Held {
  readonly claims: ReadonlySet<string>;
  readonly sources: ReadonlySet<string>;
  /** Elementer etter `itemKeyString`. */
  readonly items: ReadonlySet<string>;
}

/** Fjerner det som holdes tilbake og ALT som hviler på det (avledede claims, claims i et omstridt punkt der forbeholdet eller en claim faller, så hvert element som peker på en fjernet claim eller kilde). */
function without(pack: ExpertPack, held: Held): ExpertPack {
  const gone = new Set(held.claims);
  for (const c of pack.claims) if (c.evidence_refs.some((s) => held.sources.has(s))) gone.add(c.claim_id);
  const caveatLost = (u: ExpertPack["known_unknowns"][number]): boolean => held.items.has(keyOf("known_unknown", u.unknown_id)) || u.evidence_refs.some((s) => held.sources.has(s));
  for (const id of lostWithCaveats(pack, gone, caveatLost).keys()) gone.add(id);
  const claims = pack.claims.filter((c) => !gone.has(c.claim_id));
  const fine = (kind: ItemKind, id: string, claimRefs: readonly string[], evidenceRefs: readonly string[]): boolean =>
    !held.items.has(keyOf(kind, id)) && !claimRefs.some((r) => gone.has(r)) && !evidenceRefs.some((s) => held.sources.has(s));
  return {
    ...pack,
    claims,
    sources: pack.sources.filter((s) => !held.sources.has(s.source_id)),
    procedures: pack.procedures.filter((p) => fine("procedure", p.procedure_id, [...p.claim_refs, ...p.steps.flatMap((s) => s.claim_refs)], p.evidence_refs)),
    decision_trees: pack.decision_trees.filter((t) => fine("decision_tree", t.tree_id, t.claim_refs, t.evidence_refs)),
    examples: pack.examples.filter((e) => fine("example", e.example_id, e.claim_refs, e.evidence_refs)),
    checklists: pack.checklists.filter((c) => fine("checklist", c.checklist_id, [...c.claim_refs, ...c.items.flatMap((i) => i.claim_refs)], c.evidence_refs)),
    known_unknowns: pack.known_unknowns.filter((k) => fine("known_unknown", k.unknown_id, k.claim_refs, k.evidence_refs))
  };
}

/** Pakkens claims som gjelder på datoen (UTC), og alt som fortsatt kan vises med dem. */
function withinValidity(pack: ExpertPack, now: Date): ExpertPack {
  const today = now.toISOString().slice(0, 10);
  const stale = pack.claims.filter((c) => (c.valid_until !== null && c.valid_until < today) || (c.valid_from !== null && c.valid_from > today)).map((c) => c.claim_id);
  return without(pack, { claims: new Set(stale), sources: new Set(), items: new Set() });
}

/** Det bruk-tids-porten holder tilbake (claims og kilder kan komme som elementer eller, for kilder, i `sources`). */
function withoutExcluded(pack: ExpertPack, x: UseExclusions): ExpertPack {
  const ofKind = (kind: ItemKind): string[] => x.items.filter((i) => i.kind === kind).map((i) => i.id);
  return without(pack, { claims: new Set(ofKind("claim")), sources: new Set([...x.sources, ...ofKind("source")]), items: new Set(x.items.map((i) => keyOf(i.kind, i.id))) });
}

/** Nøklene til alt som BEVISELIG er offentlig delbart (alt utenfor denne mengden er beskyttet: fail closed). Kilder er ikke med i analysen og vurderes hver for seg. */
function publicKeys(pack: ExpertPack, now: Date): ReadonlySet<string> {
  const out = new Set<string>();
  const onlyPublic = (classes: readonly string[]): boolean => classes.length > 0 && classes.every((c) => c === "public_shareable");
  for (const [key, item] of analyzeProvenance(pack, now).byKey) if (onlyPublic(item.effective.classes)) out.add(key);
  for (const source of pack.sources) if (onlyPublic(taintOfSource(source, now).classes)) out.add(keyOf("source", source.source_id));
  return out;
}

export function viewOfPack(pack: ExpertPack, ctx: ContentContext): ViewResult {
  if (ctx.exclusions?.pack_blocked === true) return { ok: false, reason: "unsafe_content" };
  const filtered = filterPackByRights(pack, { now: ctx.now, purpose: "share", audience_scope: "private", audience_refs: { company_ref: ctx.company_ref, user_ref: ctx.user_ref } });
  if (filtered.pack === null) return { ok: false, reason: "rights" };
  const valid = withinValidity(filtered.pack, ctx.now);
  if (valid.claims.length === 0) return { ok: false, reason: "expired" };
  const current = ctx.exclusions === undefined ? valid : withoutExcluded(valid, ctx.exclusions);
  if (current.claims.length === 0) return { ok: false, reason: "unsafe_content" };
  const heading = neutralizeText(pack.expert.title, ctx.now);
  if (heading.action === "rejected" || heading.text === "") return { ok: false, reason: "unsafe_content" };
  const title = heading.text;
  const open = publicKeys(pack, ctx.now);
  const protected_pack = pack.expert.scope.kind !== "global";
  const isProtected = (kind: ItemKind, id: string): boolean => protected_pack || !open.has(keyOf(kind, id));
  // Et omstridt punkt som ikke kan vises (nøytraliseringen avviser det, eller det er for stort), tar claim-ene det gjelder med seg.
  const muted = current.known_unknowns.filter((k) => k.kind === "disputed" && neutralized(unknownUnit(k, isProtected("known_unknown", k.unknown_id)), ctx.now) === null);
  const spoken = without(current, { claims: new Set(), sources: new Set(), items: new Set(muted.map((k) => keyOf("known_unknown", k.unknown_id))) });
  if (spoken.claims.length === 0) return { ok: false, reason: "unsafe_content" };
  if (ctx.protected_channel) return { ok: true, view: { title, pack: spoken, protected_pack, isProtected } };
  // Kanalen viser ikke beskyttet innhold: det holdes tilbake med alt som hviler på det (også et beskyttet forbehold tar claim-ene sine med seg).
  const elements: ReadonlyArray<readonly [ItemKind, string]> = [
    ...spoken.procedures.map((p) => ["procedure", p.procedure_id] as const),
    ...spoken.decision_trees.map((t) => ["decision_tree", t.tree_id] as const),
    ...spoken.examples.map((e) => ["example", e.example_id] as const),
    ...spoken.checklists.map((c) => ["checklist", c.checklist_id] as const),
    ...spoken.known_unknowns.map((k) => ["known_unknown", k.unknown_id] as const)
  ];
  const visible = without(spoken, {
    claims: new Set(spoken.claims.filter((c) => isProtected("claim", c.claim_id)).map((c) => c.claim_id)),
    sources: new Set(),
    items: new Set(elements.filter(([kind, id]) => isProtected(kind, id)).map(([kind, id]) => keyOf(kind, id)))
  });
  const shown: ExpertPack = { ...visible, sources: visible.sources.filter((s) => !isProtected("source", s.source_id)) };
  return { ok: true, view: { title, pack: shown, protected_pack, isProtected } };
}

export function countsOfView(view: PackView): SectionCounts {
  const p = view.pack;
  return { claims: p.claims.length, procedures: p.procedures.length, checklists: p.checklists.length, decision_trees: p.decision_trees.length, examples: p.examples.length, known_unknowns: p.known_unknowns.length, sources: p.sources.length };
}

/** En enhet før nøytralisering. `strictDetail`: detaljen er en strukturert gjengivelse, så en delvis fjerning ville endret meningen. */
interface RawUnit extends LookupUnit {
  readonly strictDetail?: boolean;
}

const refs = (...lists: ReadonlyArray<readonly string[]>): readonly string[] => lists.flat().slice(0, MAX_UNIT_REFS);
const conditionText = (when: { fact: string; op: string; value: unknown }): string =>
  when.op === "exists" ? `${when.fact} exists` : `${when.fact} ${when.op} ${Array.isArray(when.value) ? when.value.join("|") : String(when.value)}`;

/** En kjent usikkerhet (også et omstridt punkt) som enhet. */
function unknownUnit(k: ExpertPack["known_unknowns"][number], guarded: boolean): RawUnit {
  return { type: "known_unknown", ref: k.unknown_id, text: k.description, detail: k.kind, jurisdictions: k.jurisdictions, refs: refs(k.claim_refs, k.evidence_refs), protected: guarded };
}

/** Enhetene i en seksjon, gruppert: en gruppe (hele prosedyren, treet eller sjekklisten) vises aldri halvt når noe i den er usikkert. */
function groupsOf(view: PackView, section: LookupSection): ReadonlyArray<ReadonlyArray<RawUnit>> {
  const p = view.pack;
  switch (section) {
    case "claims":
      return p.claims.map((c) => [
        {
          type: "claim",
          ref: c.claim_id,
          text: c.statement,
          detail: c.kind,
          as_of: c.as_of,
          ...(c.valid_until === null ? {} : { valid_until: c.valid_until }),
          jurisdictions: c.jurisdictions,
          refs: refs(c.evidence_refs, c.derived_from),
          protected: view.isProtected("claim", c.claim_id)
        }
      ]);
    case "procedures":
      return p.procedures.map((pr) => {
        const guarded = view.isProtected("procedure", pr.procedure_id);
        return [
          { type: "procedure" as const, ref: pr.procedure_id, text: pr.title, detail: pr.purpose, as_of: pr.as_of, jurisdictions: pr.jurisdictions, refs: refs(pr.claim_refs, pr.evidence_refs), protected: guarded },
          ...pr.preconditions.map((text, i) => ({ type: "precondition" as const, ref: `pre-${i + 1}`, part_of: pr.procedure_id, text, protected: guarded })),
          ...pr.steps.map((s) => ({ type: "step" as const, ref: s.step_id, part_of: pr.procedure_id, text: s.text, refs: refs(s.claim_refs), protected: guarded }))
        ];
      });
    case "checklists":
      return p.checklists.map((c) => {
        const guarded = view.isProtected("checklist", c.checklist_id);
        return [
          { type: "checklist" as const, ref: c.checklist_id, text: c.title, refs: refs(c.claim_refs, c.evidence_refs), protected: guarded },
          ...c.items.map((i) => ({ type: "check_item" as const, ref: i.item_id, part_of: c.checklist_id, text: i.text, refs: refs(i.claim_refs), protected: guarded }))
        ];
      });
    case "decision_trees":
      return p.decision_trees.map((t) => {
        const guarded = view.isProtected("decision_tree", t.tree_id);
        return [
          { type: "decision_tree" as const, ref: t.tree_id, text: t.title, detail: `start: ${t.root_node_id}`, as_of: t.as_of, jurisdictions: t.jurisdictions, refs: refs(t.claim_refs, t.evidence_refs), protected: guarded },
          ...t.nodes.map((n) => ({
            type: "node" as const,
            ref: n.node_id,
            part_of: t.tree_id,
            text: n.text,
            ...(n.branches.length === 0 ? {} : { detail: n.branches.map((b) => `${conditionText(b.when)} -> ${b.next_node_id}`).join("; "), strictDetail: true }),
            ...(n.escalation === "none" ? {} : { escalation: n.escalation }),
            protected: guarded
          }))
        ];
      });
    case "examples":
      return p.examples.map((e) => [{ type: "example", ref: e.example_id, text: e.title, detail: e.text, refs: refs(e.claim_refs, e.evidence_refs), protected: view.isProtected("example", e.example_id) }]);
    case "known_unknowns":
      return p.known_unknowns.map((k) => [unknownUnit(k, view.isProtected("known_unknown", k.unknown_id))]);
    case "sources":
      return p.sources.map((s) => [
        {
          type: "source",
          ref: s.source_id,
          text: s.title,
          detail: `${s.kind}/${s.primacy}`,
          ...(s.publisher === null ? {} : { publisher: s.publisher }),
          locator: s.locator,
          ...(s.published_at === null ? {} : { as_of: s.published_at }),
          protected: view.isProtected("source", s.source_id)
        }
      ]);
  }
}

/** En nøytralisert enhet; `altered`: minst én setning er fjernet fra teksten eller detaljen. */
interface Cleaned {
  readonly unit: LookupUnit;
  readonly altered: boolean;
}

/** Enheten med nøytralisert tekst, eller null når den ikke kan vises. Adressen vises kun uendret (en delvis adresse er en annen adresse). */
function neutralized(unit: RawUnit, now: Date): Cleaned | null {
  const { strictDetail, publisher, locator, detail, ...rest } = unit;
  const text = neutralizeText(unit.text, now);
  if (text.action === "rejected" || text.text === "") return null;
  let detailText: string | undefined;
  let altered = text.action === "neutralized";
  if (detail !== undefined) {
    const d = neutralizeText(detail, now);
    if (d.action === "rejected" || d.text === "" || (strictDetail === true && d.action !== "clean")) return null;
    detailText = d.text;
    altered ||= d.action === "neutralized";
  }
  const publisherScan = publisher === undefined ? undefined : neutralizeText(publisher, now);
  const locatorScan = locator === undefined ? undefined : neutralizeText(locator, now);
  const out: LookupUnit = {
    ...rest,
    text: text.text,
    ...(detailText === undefined ? {} : { detail: detailText }),
    ...(publisherScan === undefined || publisherScan.action !== "clean" ? {} : { publisher: publisherScan.text }),
    ...(locatorScan === undefined || locatorScan.action !== "clean" || locatorScan.text !== locator ? {} : { locator })
  };
  // målt med `protected: false` (den lengste formen), som sidebudsjettet: ellers kunne en enhet vises når den er merket beskyttet, og fjernes når den ikke er det
  return JSON.stringify({ ...out, protected: false }).length > MAX_UNIT_CHARS ? null : { unit: out, altered };
}

/**
 * Kan delene av en delt gruppe få `group_ok`? Hele gruppen vurderes, ikke bare den delen som står på siden: hver enhet må finnes, være urørt av nøytraliseringen og få ja av predikatet. Alt annet (intet predikat, et kast,
 * et annet svar enn `true`) er nei: da holder skyskjermen delene tilbake.
 */
function wholeGroupIsCloudSafe(cleaned: ReadonlyArray<Cleaned | null>, cloudSafeUnit: CloudSafeUnit | undefined): boolean {
  if (cloudSafeUnit === undefined) return false;
  try {
    return cleaned.every((c) => c !== null && !c.altered && cloudSafeUnit(c.unit) === true);
  } catch {
    return false;
  }
}

/**
 * Et omstridt punkt går samlet til en skymodell: kan forbeholdet eller én av påstandene i punktet ikke gå dit, merkes hele punktet (forbeholdet, påstandene og det som hviler på dem) beskyttet, så skyskjermen holder det
 * tilbake. Den vurderer enhetene hver for seg, så uten dette kunne en skymodell få den ene påstanden uten den andre, eller påstandene uten forbeholdet. Kaster predikatet, regnes enheten som ikke trygg. En påstand
 * nøytraliseringen fjerner helt, går ingen steder og teller ikke (lokalt leveres resten med forbeholdet).
 */
function guardedForCloud(view: PackView, now: Date, cloudSafeUnit: CloudSafeUnit): PackView {
  const refused = (unit: LookupUnit): boolean => {
    try {
      return cloudSafeUnit(unit) !== true;
    } catch {
      return true;
    }
  };
  const members = new Set(view.pack.known_unknowns.flatMap((k) => (k.kind === "disputed" ? k.claim_refs : [])));
  const unsafeClaims = new Set(
    groupsOf(view, "claims")
      .flat()
      .filter((u) => {
        if (!members.has(u.ref)) return false;
        const cleaned = neutralized(u, now);
        return cleaned !== null && refused(cleaned.unit);
      })
      .map((u) => u.ref)
  );
  const held = view.pack.known_unknowns.filter((k) => {
    if (k.kind !== "disputed") return false;
    const caveat = neutralized(unknownUnit(k, view.isProtected("known_unknown", k.unknown_id)), now);
    return caveat === null || refused(caveat.unit) || k.claim_refs.some((r) => unsafeClaims.has(r));
  });
  if (held.length === 0) return view;
  const open = without(view.pack, { claims: new Set(), sources: new Set(), items: new Set(held.map((k) => keyOf("known_unknown", k.unknown_id))) });
  const kept = new Set([
    ...open.claims.map((c) => keyOf("claim", c.claim_id)),
    ...open.sources.map((s) => keyOf("source", s.source_id)),
    ...open.procedures.map((p) => keyOf("procedure", p.procedure_id)),
    ...open.decision_trees.map((t) => keyOf("decision_tree", t.tree_id)),
    ...open.examples.map((e) => keyOf("example", e.example_id)),
    ...open.checklists.map((c) => keyOf("checklist", c.checklist_id)),
    ...open.known_unknowns.map((k) => keyOf("known_unknown", k.unknown_id))
  ]);
  return { ...view, isProtected: (kind, id) => view.isProtected(kind, id) || !kept.has(keyOf(kind, id)) };
}

/** Plassen merkene på en delt enhet tar i budsjettet (se `pageOfSection`): `group_ok` regnes alltid med, så sidene er like med og uten predikatet. */
const PARTIAL_MARK_CHARS = JSON.stringify({ partial: true, group_ok: true }).length;

/**
 * En side av en seksjon. En gruppe (prosedyre, sjekkliste, tre) legges ikke over to sider når den får plass på én: siden stopper heller foran den. Er gruppen større enn en side, deles den, og hver del merkes `partial`.
 * Skyskjermen kan ikke kontrollere en del, så den godtar den bare med `group_ok`, som settes når HELE gruppen består `cloudSafeUnit` (`wholeGroupIsCloudSafe`). Begge merkene har plass i budsjettet, også når `group_ok`
 * ikke settes, så en side holder seg innenfor `MAX_PAGE_CHARS` og når den lokale modellen uavkortet (verste fall er låst av en test i `apps/api`). Usikre grupper utelates i sin helhet.
 */
export function pageOfSection(view: PackView, request: { readonly section: LookupSection; readonly offset: number; readonly limit: number }, now: Date, cloudSafeUnit?: CloudSafeUnit): ContentPage {
  const groups = groupsOf(cloudSafeUnit === undefined ? view : guardedForCloud(view, now, cloudSafeUnit), request.section);
  const total = groups.reduce((n, g) => n + g.length, 0);
  const offset = Math.max(0, Math.floor(request.offset));
  const end = offset + Math.max(1, Math.min(MAX_PAGE_UNITS, Math.floor(request.limit)));
  const units: LookupUnit[] = [];
  let removed = 0;
  let chars = 0;
  let index = 0;
  let consumed = offset;
  page: for (const group of groups) {
    const start = index;
    index += group.length;
    if (index <= offset) continue;
    if (start >= end) break;
    const from = Math.max(0, offset - start);
    const cleaned = group.map((u) => neutralized(u, now));
    const unsafe = cleaned.includes(null);
    const mark = group.length > 1 ? PARTIAL_MARK_CHARS : 0;
    // `protected` måles alltid som `false` (den lengste formen), så sidene er like selv om predikatet har merket en enhet beskyttet
    const sizeOf = (unit: LookupUnit): number => JSON.stringify({ ...unit, protected: false }).length + 1 + mark;
    // noe er allerede lest (også utelatt): får ikke resten av gruppen plass, begynner neste side med den
    if (consumed > offset && group.length > 1) {
      const rest = unsafe ? 0 : (cleaned.slice(from) as Cleaned[]).reduce((n, c) => n + sizeOf(c.unit), 0);
      if (start + group.length > end || chars + rest > MAX_PAGE_CHARS) break;
    }
    const before = units.length;
    for (let i = from; i < group.length && start + i < end; i += 1) {
      const unit = cleaned[i]?.unit;
      if (unsafe || unit === undefined) {
        removed += 1;
      } else {
        if (units.length > 0 && chars + sizeOf(unit) > MAX_PAGE_CHARS) break;
        units.push(unit);
        chars += sizeOf(unit);
      }
      consumed = start + i + 1;
    }
    const shown = units.length - before;
    if (shown > 0 && shown < group.length) {
      const flags = wholeGroupIsCloudSafe(cleaned, cloudSafeUnit) ? { partial: true as const, group_ok: true as const } : { partial: true as const };
      for (let i = before; i < units.length; i += 1) units[i] = { ...units[i]!, ...flags };
    }
    if (consumed < Math.min(index, end)) break page;
  }
  return { units, total_units: total, next_offset: consumed < total ? consumed : null, removed_units: removed };
}
