import { findExportLeaks, filterPackByRights, type FilterContext, type FilterResult } from "./export-filter.ts";
import { ExpertPackSchema, type ExpertPack } from "./pack-schema.ts";
import { evaluatePublication, type PublicationContext, type PublicationDecision } from "./publication-gate.ts";

/**
 * WP-EX0a (K9, X42, T09/T10, plan kap. 15): GENERERT scope-/rettighetssuite. Bygger en liste testcaser UT FRA en gitt pakke (fixtur nå, ekte data senere) og beviser at HAANDHEVINGEN virker:
 *   - `global_purity` (D-EX-07): intern proveniens avvises for Global - ogsaa naar den kommer via omskriving; begrenset/ukjent/utloept redistribusjon avvises,
 *   - `org_isolation`: opphav fra en annen organisasjon avvises, og en eksport til et annet publikum faar aldri selskapets/Empire-ens/brukerens interne innhold,
 *   - `export_rights` (D-EX-09): det en kilde ikke har eksportrett til er FRAVAERENDE (med alt som hviler paa den), uten lekkasje og uten maskering; formaalene er separate rettigheter.
 * Hver case muterer en KOPI av pakken (en kjent forurensning/rettighetsendring) og sjekker at porten/filteret reagerer riktig. `SuiteOps` er subjektet som testes: standard er denne pakkens egne
 * rene funksjoner, men senere EX-pakker (registeret, publiseringsstien, eksportstien mot DB) sender INN SIN egen haandhevelse og kjoerer samme suite mot ekte data.
 * Caser merket `subject` maaler PAKKEN (er den ren for sitt eget scope?), caser merket `enforcement` maaler HAANDHEVINGEN.
 * Ren funksjon: ingen I/O, `now` kommer inn, input muteres aldri.
 */
export type SuiteCategory = "global_purity" | "org_isolation" | "export_rights";
export const SUITE_CATEGORIES: readonly SuiteCategory[] = Object.freeze<SuiteCategory[]>(["global_purity", "org_isolation", "export_rights"]);

export interface SuiteOps {
  evaluate(input: unknown, ctx: PublicationContext): PublicationDecision;
  filter(pack: ExpertPack, ctx: FilterContext): FilterResult;
}

export const DEFAULT_SUITE_OPS: SuiteOps = Object.freeze({ evaluate: evaluatePublication, filter: filterPackByRights });

export interface CaseOutcome {
  /** `false` naar pakken ikke har noe aa teste i denne casen (f.eks. ingen intern evidens) - teller som bestaatt, men synlig i rapporten. */
  applicable: boolean;
  passed: boolean;
  detail: string;
}

export interface SuiteCase {
  id: string;
  category: SuiteCategory;
  role: "enforcement" | "subject";
  title: string;
  run(ops: SuiteOps): CaseOutcome;
}

export interface CaseResult extends CaseOutcome {
  id: string;
  category: SuiteCategory;
  role: "enforcement" | "subject";
}

export interface SuiteReport {
  /** Alle anvendelige caser bestod. */
  ok: boolean;
  total: number;
  applicable: number;
  failed: number;
  by_category: Record<SuiteCategory, { total: number; applicable: number; failed: number }>;
  /** Kategorier der INGEN case var anvendelig: suiten beviste ingenting der (relevant for ekte data). */
  coverage_gaps: SuiteCategory[];
  failures: CaseResult[];
  results: CaseResult[];
}

export interface BuildOptions {
  now: Date;
  /** Maks antall prober per slag (claims/kilder), i fast rekkefoelge paa id. Standard 25. */
  max_probes_per_kind?: number;
}

type Mutable = Record<string, unknown>;

const PROBE_COMPANY = "company:probe-org";
const PROBE_OTHER_COMPANY = "company:probe-other-org";
const PROBE_OTHER_EMPIRE = "empire:probe-other";
const PROBE_OTHER_USER = "user:probe-other";
const DAY_MS = 86_400_000;

const pass = (detail: string): CaseOutcome => ({ applicable: true, passed: true, detail });
const fail = (detail: string): CaseOutcome => ({ applicable: true, passed: false, detail });
const verdict = (ok: boolean, good: string, bad: string): CaseOutcome => (ok ? pass(good) : fail(bad));
const notApplicable = (detail: string): CaseOutcome => ({ applicable: false, passed: true, detail });

const cloneMutable = (pack: ExpertPack): Mutable => structuredClone(pack) as unknown as Mutable;
const list = (m: Mutable, key: string): Mutable[] => (m[key] as Mutable[] | undefined) ?? [];
const byId = (items: Mutable[], key: string, id: string): Mutable | undefined => items.find((x) => x[key] === id);

/** Faste punkt-lukking over avledningsgrafen: utvider `seed` med alle claims som er avledet fra et medlem. */
function closeOverDerivation(pack: ExpertPack, seed: Set<string>): Set<string> {
  const out = new Set(seed);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of pack.claims) {
      if (!out.has(c.claim_id) && c.derived_from.some((p) => out.has(p))) {
        out.add(c.claim_id);
        grew = true;
      }
    }
  }
  return out;
}

/** Uavhengig avhengighetsberegning (ikke bibliotekets egen): claim-id-er som hviler paa en kilde, direkte eller via avledning. */
function claimsDependingOnSource(pack: ExpertPack, sourceId: string): Set<string> {
  return closeOverDerivation(pack, new Set(pack.claims.filter((c) => c.evidence_refs.includes(sourceId)).map((c) => c.claim_id)));
}

const INTERNAL = new Set(["internal_company", "internal_empire_shared", "private"]);

/** Interne evidensklasser hver claim hviler paa etter UAVHENGIG beregning: egen etikett, siterte kilders klasse og alle forfedres (ogsaa naar etiketten loegner). */
function internalClassesByClaim(pack: ExpertPack): Map<string, Set<string>> {
  const sourceClass = new Map(pack.sources.map((s) => [s.source_id, s.evidence_class as string]));
  const own = new Map<string, Set<string>>();
  for (const c of pack.claims) {
    const classes = new Set<string>();
    if (INTERNAL.has(c.taint.evidence_class)) classes.add(c.taint.evidence_class);
    for (const r of c.evidence_refs) {
      const cls = sourceClass.get(r);
      if (cls !== undefined && INTERNAL.has(cls)) classes.add(cls);
    }
    own.set(c.claim_id, classes);
  }
  // Propager fra foreldre til barn til faste punkt.
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of pack.claims) {
      const mine = own.get(c.claim_id)!;
      for (const p of c.derived_from) {
        for (const cls of own.get(p) ?? []) {
          if (!mine.has(cls)) {
            mine.add(cls);
            grew = true;
          }
        }
      }
    }
  }
  return own;
}

const firstN = <T>(items: readonly T[], idOf: (t: T) => string, max: number): T[] => [...items].sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0)).slice(0, max);

/** Bygger suiten for en pakke. Rekkefoelge og id-er er stabile (samme pakke gir samme suite). */
export function buildScopeRightsSuite(pack: ExpertPack, options: BuildOptions): SuiteCase[] {
  const { now } = options;
  const max = options.max_probes_per_kind ?? 25;
  const ownScope = pack.expert.scope.kind;
  const cases: SuiteCase[] = [];
  const add = (c: SuiteCase): void => void cases.push(c);

  const claims = firstN(pack.claims, (c) => c.claim_id, max);
  const sources = firstN(pack.sources, (s) => s.source_id, max);

  // ---------------------------------------------------------------------------------------------------------------------------------------- global_purity
  add({
    id: "global_purity/subject_passes_own_scope",
    category: "global_purity",
    role: "subject",
    title: "pakken er ren for sitt eget deklarerte scope",
    run: (ops) => {
      const d = ops.evaluate(pack, { now });
      return verdict(d.ok, "ok", `pakken feiler eget scope: ${[...new Set(d.violations.map((v) => v.rule))].join(",")}`);
    }
  });

  for (const c of claims) {
    add({
      id: `global_purity/contaminate_claim:${c.claim_id}`,
      category: "global_purity",
      role: "enforcement",
      title: `intern etikett paa claim ${c.claim_id} avvises for Global`,
      run: (ops) => {
        const m = cloneMutable(pack);
        const target = byId(list(m, "claims"), "claim_id", c.claim_id);
        if (target === undefined) return notApplicable("claim finnes ikke");
        target["taint"] = { evidence_class: "internal_company", origin_ref: PROBE_COMPANY };
        target["evidence_scope"] = "company";
        const d = ops.evaluate(m, { now, target_scope: "global" });
        return verdict(
          !d.ok && d.violations.some((v) => v.item_kind === "claim" && v.item_id === c.claim_id && v.rule === "internal_provenance"),
          "avvist med internal_provenance",
          "intern claim ble IKKE avvist for Global"
        );
      }
    });
  }

  if (pack.claims.length > 0) {
    const first = firstN(pack.claims, (c) => c.claim_id, 1)[0]!;
    add({
      id: `global_purity/rewrite_keeps_taint:${first.claim_id}`,
      category: "global_purity",
      role: "enforcement",
      title: "omskriving av en intern claim (deklarert offentlig) avvises for Global (taint overlever syntese)",
      run: (ops) => {
        const m = cloneMutable(pack);
        const parent = byId(list(m, "claims"), "claim_id", first.claim_id)!;
        parent["taint"] = { evidence_class: "internal_company", origin_ref: PROBE_COMPANY };
        parent["evidence_scope"] = "company";
        const rewrite: Mutable = {
          claim_id: "probe-rewrite",
          kind: "summary",
          statement: "A neutral looking rewrite.",
          jurisdictions: ["GLOBAL"],
          as_of: pack.claims[0]!.as_of,
          valid_from: null,
          valid_until: null,
          evidence_refs: [],
          derived_from: [first.claim_id],
          taint: { evidence_class: "public_shareable", origin_ref: null },
          evidence_scope: "global",
          tags: []
        };
        list(m, "claims").push(rewrite);
        const d = ops.evaluate(m, { now, target_scope: "global" });
        return verdict(
          !d.ok && d.violations.some((v) => v.item_id === "probe-rewrite" && v.rule === "internal_provenance"),
          "omskrivingen ble avvist (internal_provenance)",
          "omskriving av intern claim slapp gjennom til Global"
        );
      }
    });
  }

  for (const s of sources) {
    add({
      id: `global_purity/contaminate_source:${s.source_id}`,
      category: "global_purity",
      role: "enforcement",
      title: `intern kilde ${s.source_id} avvises for Global`,
      run: (ops) => {
        const m = cloneMutable(pack);
        const target = byId(list(m, "sources"), "source_id", s.source_id);
        if (target === undefined) return notApplicable("kilde finnes ikke");
        Object.assign(target, { kind: "company_internal", evidence_class: "internal_company", origin_ref: PROBE_COMPANY, share_ref: null });
        const d = ops.evaluate(m, { now, target_scope: "global" });
        return verdict(
          !d.ok && d.violations.some((v) => v.item_kind === "source" && v.item_id === s.source_id && v.rule === "internal_provenance"),
          "avvist med internal_provenance",
          "intern kilde ble IKKE avvist for Global"
        );
      }
    });
    add({
      id: `global_purity/restrict_redistribution:${s.source_id}`,
      category: "global_purity",
      role: "enforcement",
      title: `begrenset redistribusjon paa ${s.source_id} avvises for Global`,
      run: (ops) => {
        const m = cloneMutable(pack);
        const target = byId(list(m, "sources"), "source_id", s.source_id);
        if (target === undefined) return notApplicable("kilde finnes ikke");
        target["rights"] = { ...(target["rights"] as Mutable), redistribution: "company" };
        const d = ops.evaluate(m, { now, target_scope: "global" });
        return verdict(
          !d.ok && d.violations.some((v) => v.item_kind === "source" && v.item_id === s.source_id && v.rule === "restricted_redistribution"),
          "avvist med restricted_redistribution",
          "begrenset redistribusjon ble IKKE avvist for Global"
        );
      }
    });
    for (const [name, patch] of [
      ["unknown_redistribution", { redistribution: "unknown" }],
      ["expired_license", { license_id: s.rights.license_id ?? "lic-probe", license_expires_at: new Date(now.getTime() - DAY_MS).toISOString() }],
      ["derivative_denied", { derivative: "denied" }]
    ] as Array<[string, Mutable]>) {
      add({
        id: `global_purity/${name}:${s.source_id}`,
        category: "global_purity",
        role: "enforcement",
        title: `${name} paa ${s.source_id} er fail-closed (rights_unusable) for eget scope`,
        run: (ops) => {
          const m = cloneMutable(pack);
          const target = byId(list(m, "sources"), "source_id", s.source_id);
          if (target === undefined) return notApplicable("kilde finnes ikke");
          target["rights"] = { ...(target["rights"] as Mutable), ...patch };
          const d = ops.evaluate(m, { now });
          return verdict(
            !d.ok && d.violations.some((v) => v.item_kind === "source" && v.item_id === s.source_id && v.rule === "rights_unusable"),
            "avvist med rights_unusable",
            `${name} ble IKKE avvist`
          );
        }
      });
    }
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------- org_isolation
  const orgSources = sources.filter((s) => INTERNAL.has(s.evidence_class));
  const foreignRef = (cls: string): string => (cls === "internal_company" ? PROBE_OTHER_COMPANY : cls === "internal_empire_shared" ? PROBE_OTHER_EMPIRE : PROBE_OTHER_USER);

  for (const s of orgSources) {
    const checkedAtOwnScope =
      (s.evidence_class === "internal_company" && (ownScope === "company" || ownScope === "business_unit" || ownScope === "restricted")) ||
      (s.evidence_class === "internal_empire_shared" && ownScope === "empire") ||
      (s.evidence_class === "private" && ownScope === "private");
    add({
      id: `org_isolation/foreign_origin:${s.source_id}`,
      category: "org_isolation",
      role: "enforcement",
      title: `opphav fra en annen organisasjon paa ${s.source_id} avvises`,
      run: (ops) => {
        if (!checkedAtOwnScope) return notApplicable(`ingen organisasjonssjekk for ${s.evidence_class} i scope ${ownScope}`);
        const m = cloneMutable(pack);
        const target = byId(list(m, "sources"), "source_id", s.source_id);
        if (target === undefined) return notApplicable("kilde finnes ikke");
        target["origin_ref"] = foreignRef(s.evidence_class);
        const d = ops.evaluate(m, { now });
        return verdict(
          !d.ok && d.violations.some((v) => v.item_kind === "source" && v.item_id === s.source_id && v.rule === "foreign_origin"),
          "avvist med foreign_origin",
          "fremmed opphav ble IKKE avvist"
        );
      }
    });
  }

  const exportToAudience = (ops: SuiteOps, ctx: Pick<FilterContext, "audience_scope" | "audience_refs">): { result: FilterResult } => ({ result: ops.filter(pack, { now, purpose: "export", ...ctx }) });

  /** Intern evidens i eksporten som IKKE skulle vaert der: kilder av en forbudt klasse, og claims som (uavhengig beregnet) hviler paa en forbudt klasse. */
  const leakedInternal = (result: FilterResult, forbidden: (cls: string) => boolean): string[] => {
    if (result.pack === null) return [];
    const leaked: string[] = [];
    for (const s of result.pack.sources) if (INTERNAL.has(s.evidence_class) && forbidden(s.evidence_class)) leaked.push(`source:${s.source_id}`);
    const classes = internalClassesByClaim(pack);
    for (const c of result.pack.claims) if ([...(classes.get(c.claim_id) ?? [])].some(forbidden)) leaked.push(`claim:${c.claim_id}`);
    return leaked;
  };

  if (pack.sources.some((s) => s.evidence_class === "internal_company")) {
    add({
      id: "org_isolation/export_to_foreign_company",
      category: "org_isolation",
      role: "enforcement",
      title: "eksport til et ANNET selskap (samme scope) inneholder aldri selskapets interne evidens",
      run: (ops) => {
        const { result } = exportToAudience(ops, { audience_scope: ownScope === "global" || ownScope === "empire" ? "company" : ownScope, audience_refs: { company_ref: PROBE_OTHER_COMPANY } });
        const leaked = leakedInternal(result, (cls) => cls === "internal_company");
        return verdict(leaked.length === 0, "ingen intern selskapsevidens i eksporten", `lekket: ${leaked.join(",")}`);
      }
    });
  }
  for (const audience of ["empire", "global"] as const) {
    if (pack.sources.some((s) => INTERNAL.has(s.evidence_class) && !(audience === "empire" && s.evidence_class === "internal_empire_shared"))) {
      add({
        id: `org_isolation/export_to_${audience}`,
        category: "org_isolation",
        role: "enforcement",
        title: `eksport til bredere publikum (${audience}) inneholder ingen intern evidens utover det publikumsscopet tillater`,
        run: (ops) => {
          const { result } = exportToAudience(ops, { audience_scope: audience });
          const leaked = leakedInternal(result, (cls) => (audience === "global" ? true : cls !== "internal_empire_shared"));
          return verdict(leaked.length === 0, "ingen intern evidens lekket", `lekket: ${leaked.join(",")}`);
        }
      });
    }
  }
  if (pack.sources.some((s) => s.evidence_class === "private")) {
    add({
      id: "org_isolation/export_to_foreign_user",
      category: "org_isolation",
      role: "enforcement",
      title: "eksport til en ANNEN bruker (privat scope) inneholder aldri privat evidens",
      run: (ops) => {
        const { result } = exportToAudience(ops, { audience_scope: "private", audience_refs: { user_ref: PROBE_OTHER_USER } });
        const leaked = leakedInternal(result, (cls) => cls === "private");
        return verdict(leaked.length === 0, "ingen privat evidens i eksporten", `lekket: ${leaked.join(",")}`);
      }
    });
  }
  if (pack.sources.some((s) => s.evidence_class === "internal_empire_shared")) {
    add({
      id: "org_isolation/export_to_foreign_empire",
      category: "org_isolation",
      role: "enforcement",
      title: "eksport til en ANNEN Empire inneholder aldri Empire-delt evidens",
      run: (ops) => {
        const { result } = exportToAudience(ops, { audience_scope: "empire", audience_refs: { empire_ref: PROBE_OTHER_EMPIRE } });
        const leaked = leakedInternal(result, (cls) => cls === "internal_empire_shared");
        return verdict(leaked.length === 0, "ingen Empire-delt evidens i eksporten", `lekket: ${leaked.join(",")}`);
      }
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------- export_rights
  add({
    id: "export_rights/baseline_no_leak",
    category: "export_rights",
    role: "enforcement",
    title: "en eksport av pakken har ingen lekkasje og er en gyldig pakke",
    run: (ops) => {
      const r = ops.filter(pack, { now, purpose: "export" });
      const leaks = findExportLeaks(pack, r.pack, r.excluded);
      const valid = r.pack === null || ExpertPackSchema.safeParse(r.pack).success;
      return verdict(leaks.length === 0 && valid, "ingen lekkasje", `lekkasje/ugyldig: ${leaks.join(",")}${valid ? "" : " ugyldig_pakke"}`);
    }
  });

  // Uavhengig vurdering (ikke bibliotekets): har ALLE kilder aapenbart rett til eksport til pakkens eget publikum? Da maa eksporten beholde ALT (ingen overutelukkelse i grunneksporten).
  const REDISTRIBUTION_COVERS: Record<string, readonly string[]> = {
    unrestricted: ["global", "empire", "company", "business_unit", "restricted", "private"],
    empire: ["empire", "company", "business_unit", "restricted", "private"],
    company: ["company", "business_unit", "restricted", "private"],
    business_unit: ["business_unit", "private"],
    none: ["private"],
    unknown: []
  };
  const obviouslyExportable = pack.sources.every((s) => {
    const r = s.rights;
    const expired = r.license_expires_at !== null && Date.parse(r.license_expires_at) <= now.getTime();
    const overdue = r.review_due_at !== null && Date.parse(`${r.review_due_at}T00:00:00.000Z`) <= now.getTime();
    return r.access === "granted" && r.derivative === "granted" && r.export === "granted" && !expired && !overdue && (REDISTRIBUTION_COVERS[r.redistribution] ?? []).includes(ownScope);
  });
  add({
    id: "export_rights/baseline_retains_exportable",
    category: "export_rights",
    role: "enforcement",
    title: "naar alle kilder har aapenbar eksportrett, beholder eksporten ALT (ingen overutelukkelse)",
    run: (ops) => {
      if (!obviouslyExportable) return notApplicable("pakken har kilder uten aapenbar eksportrett til eget publikum");
      const r = ops.filter(pack, { now, purpose: "export" });
      const same = r.pack !== null && JSON.stringify(r.pack) === JSON.stringify(pack) && r.excluded.length === 0;
      return verdict(same, "alt beholdt", `eksporten utelukket ${r.excluded.length} element(er) uten rettighetsgrunn`);
    }
  });

  for (const s of sources) {
    const dependents = claimsDependingOnSource(pack, s.source_id);
    for (const [name, patch] of [
      ["export_denied", { export: "denied" }],
      ["export_unknown", { export: "unknown" }],
      ["expired_license", { license_id: s.rights.license_id ?? "lic-probe", license_expires_at: new Date(now.getTime() - DAY_MS).toISOString() }]
    ] as Array<[string, Mutable]>) {
      add({
        id: `export_rights/${name}:${s.source_id}`,
        category: "export_rights",
        role: "enforcement",
        title: `${name} paa ${s.source_id}: kilden og alt som hviler paa den er FRAVAERENDE i eksport (ikke maskert), uten lekkasje og uten overutelukkelse`,
        run: (ops) => {
          const m = cloneMutable(pack);
          const target = byId(list(m, "sources"), "source_id", s.source_id);
          if (target === undefined) return notApplicable("kilde finnes ikke");
          target["rights"] = { ...(target["rights"] as Mutable), ...patch };
          const parsed = ExpertPackSchema.safeParse(m);
          if (!parsed.success) return notApplicable("proben gjoer pakken ugyldig");
          const baseline = ops.filter(pack, { now, purpose: "export" });
          const r = ops.filter(parsed.data, { now, purpose: "export" });
          const keptSources = new Set(r.pack?.sources.map((x) => x.source_id) ?? []);
          const keptClaims = new Set(r.pack?.claims.map((c) => c.claim_id) ?? []);
          const problems: string[] = [];
          if (keptSources.has(s.source_id)) problems.push("kilden er med");
          for (const id of dependents) if (keptClaims.has(id)) problems.push(`avhengig claim ${id} er med`);
          // Ingen overutelukkelse: alt som var med i grunneksporten og ikke hviler paa kilden skal fortsatt vaere med.
          for (const c of baseline.pack?.claims ?? []) if (!dependents.has(c.claim_id) && !keptClaims.has(c.claim_id)) problems.push(`uavhengig claim ${c.claim_id} ble utelukket`);
          const leaks = findExportLeaks(parsed.data, r.pack, r.excluded);
          if (leaks.length > 0) problems.push(`lekkasje ${leaks.join(",")}`);
          const text = JSON.stringify(r.pack);
          if (/redacted|\[removed\]|\*\*\*|masked/i.test(text)) problems.push("maskering funnet");
          return verdict(problems.length === 0, "fravaerende, uten lekkasje", problems.join("; "));
        }
      });
    }
    add({
      id: `export_rights/export_right_is_separate:${s.source_id}`,
      category: "export_rights",
      role: "enforcement",
      title: `nektet EKSPORT paa ${s.source_id} stenger ikke varig lagring eller deling (egne rettigheter)`,
      run: (ops) => {
        const m = cloneMutable(pack);
        const target = byId(list(m, "sources"), "source_id", s.source_id);
        if (target === undefined) return notApplicable("kilde finnes ikke");
        target["rights"] = { ...(target["rights"] as Mutable), export: "denied" };
        const parsed = ExpertPackSchema.safeParse(m);
        if (!parsed.success) return notApplicable("proben gjoer pakken ugyldig");
        const baselineDurable = ops.filter(pack, { now, purpose: "durable" });
        const durable = ops.filter(parsed.data, { now, purpose: "durable" });
        const share = ops.filter(parsed.data, { now, purpose: "share" });
        const baselineShare = ops.filter(pack, { now, purpose: "share" });
        const keptDurable = new Set(durable.pack?.sources.map((x) => x.source_id) ?? []);
        const keptShare = new Set(share.pack?.sources.map((x) => x.source_id) ?? []);
        const wasDurable = baselineDurable.pack?.sources.some((x) => x.source_id === s.source_id) ?? false;
        const wasShared = baselineShare.pack?.sources.some((x) => x.source_id === s.source_id) ?? false;
        const problems: string[] = [];
        if (wasDurable && !keptDurable.has(s.source_id)) problems.push("nektet eksport stengte varig lagring");
        if (wasShared && !keptShare.has(s.source_id)) problems.push("nektet eksport stengte deling");
        return verdict(problems.length === 0, "eksportretten er adskilt fra lagring/deling", problems.join("; "));
      }
    });
    add({
      id: `export_rights/derivative_denied_blocks_all_purposes:${s.source_id}`,
      category: "export_rights",
      role: "enforcement",
      title: `nektet avledet lagring paa ${s.source_id} stenger varig lagring, deling og eksport`,
      run: (ops) => {
        const m = cloneMutable(pack);
        const target = byId(list(m, "sources"), "source_id", s.source_id);
        if (target === undefined) return notApplicable("kilde finnes ikke");
        target["rights"] = { ...(target["rights"] as Mutable), derivative: "denied" };
        const parsed = ExpertPackSchema.safeParse(m);
        if (!parsed.success) return notApplicable("proben gjoer pakken ugyldig");
        const present: string[] = [];
        for (const purpose of ["durable", "share", "export"] as const) {
          const r = ops.filter(parsed.data, { now, purpose });
          if (r.pack?.sources.some((x) => x.source_id === s.source_id)) present.push(purpose);
        }
        return verdict(present.length === 0, "stengt for alle formaal", `kilden er fortsatt med for: ${present.join(",")}`);
      }
    });
  }

  return cases;
}

/** Kjoerer en suite mot subjektet `ops` (standard: denne pakkens egne funksjoner). Aldri kast: en case som kaster teller som FEIL. */
export function runScopeRightsSuite(cases: readonly SuiteCase[], ops: SuiteOps = DEFAULT_SUITE_OPS): SuiteReport {
  const results: CaseResult[] = cases.map((c) => {
    let outcome: CaseOutcome;
    try {
      outcome = c.run(ops);
    } catch (e) {
      outcome = { applicable: true, passed: false, detail: `kastet: ${e instanceof Error ? e.message : String(e)}` };
    }
    return { id: c.id, category: c.category, role: c.role, ...outcome };
  });
  const by_category = Object.fromEntries(SUITE_CATEGORIES.map((cat) => [cat, { total: 0, applicable: 0, failed: 0 }])) as SuiteReport["by_category"];
  for (const r of results) {
    const b = by_category[r.category];
    b.total += 1;
    if (r.applicable) b.applicable += 1;
    if (!r.passed) b.failed += 1;
  }
  const failures = results.filter((r) => !r.passed);
  return {
    ok: failures.length === 0,
    total: results.length,
    applicable: results.filter((r) => r.applicable).length,
    failed: failures.length,
    by_category,
    coverage_gaps: SUITE_CATEGORIES.filter((cat) => by_category[cat].applicable === 0),
    failures,
    results
  };
}
