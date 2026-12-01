import { z } from "zod";
import { RefSchema, deepFreeze, refKind, sortedUnique } from "./primitives.ts";
import { ceilingMeet, type ScopeCeiling } from "./scope.ts";

/**
 * WP-EX0a (K4, X34, D-EX-07): claim-proveniens og taint-algebra.
 *
 * Evidensklassen sier hvor et stykke bevis kommer fra. Taint er det som FØLGER innholdet gjennom syntese og omskriving: en avledet konklusjon arver unionen av alle
 * kildebegrensningene, og taint slettes aldri av sammenfatning (plan kap. 14). Taint er derfor en MENGDE-etikett der kombinasjon er union: kommutativ, assosiativ,
 * idempotent og monoton (kombinasjonen er aldri mindre restriktiv enn noen av delene). Pakkens scope utledes av taint-grensen (`ceilingOfTaint`), aldri av hva forfatteren kaller den.
 */
export const EVIDENCE_CLASSES = Object.freeze(["public_shareable", "licensed_restricted", "internal_empire_shared", "internal_company", "private"] as const);
export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];
export const EvidenceClassSchema = z.enum(EVIDENCE_CLASSES);

/** Strenghetsrang (hoeyere = strengere). Samme rekkefoelge som `EVIDENCE_CLASSES`. */
const CLASS_RANK: Readonly<Record<EvidenceClass, number>> = deepFreeze({
  public_shareable: 0,
  licensed_restricted: 1,
  internal_empire_shared: 2,
  internal_company: 3,
  private: 4
});

export function evidenceClassRank(c: EvidenceClass): number {
  return CLASS_RANK[c];
}

/** Strengeste av en klasseliste; `null` for tom liste. */
export function strictestClass(classes: readonly EvidenceClass[]): EvidenceClass | null {
  let best: EvidenceClass | null = null;
  for (const c of classes) if (best === null || CLASS_RANK[c] > CLASS_RANK[best]) best = c;
  return best;
}

/** Intern proveniens = alt unntatt offentlig delbart og lisensiert (som styres av rettigheter). Global betyr NULL intern proveniens (D-EX-07). */
export const INTERNAL_EVIDENCE_CLASSES: readonly EvidenceClass[] = Object.freeze<EvidenceClass[]>(["internal_empire_shared", "internal_company", "private"]);
export function isInternalClass(c: EvidenceClass): boolean {
  return INTERNAL_EVIDENCE_CLASSES.includes(c);
}

/** Bredeste scope en klasse kan ligge i, UAVHENGIG av rettigheter (rettighetene legges til som egne grenser i `Taint.ceilings`). */
const CLASS_CEILING: Readonly<Record<EvidenceClass, ScopeCeiling>> = deepFreeze({
  public_shareable: "global",
  licensed_restricted: "global",
  internal_empire_shared: "empire",
  internal_company: "company",
  private: "restricted"
} as const);
export function classCeiling(c: EvidenceClass): ScopeCeiling {
  return CLASS_CEILING[c];
}

/** Begrensninger som ikke er scope-grenser. `export_denied`: en kilde forbyr menneskelesbar eksport; arves av alt som er utledet fra den. */
export const TAINT_RESTRICTIONS = Object.freeze(["export_denied"] as const);
export type TaintRestriction = (typeof TAINT_RESTRICTIONS)[number];

/**
 * Taint-etikett. ALLE felt er sorterte, unike mengder:
 *  - `classes`: evidensklassene som inngaar i utledningen,
 *  - `origins`: hvem de interne bevisene tilhoerer (`company:`/`empire:`/`user:`-referanser) - for org-isolasjon,
 *  - `ceilings`: scope-grenser bidratt av kilderettigheter (redistribusjon) - utledet av `rights.ts`,
 *  - `restrictions`: oevrige arvede begrensninger.
 */
export interface Taint {
  readonly classes: readonly EvidenceClass[];
  readonly origins: readonly string[];
  readonly ceilings: readonly ScopeCeiling[];
  readonly restrictions: readonly TaintRestriction[];
}

const CLASS_ORDER = new Map<string, number>(EVIDENCE_CLASSES.map((c, i) => [c, i]));
const byClassOrder = (a: string, b: string): number => (CLASS_ORDER.get(a) ?? 99) - (CLASS_ORDER.get(b) ?? 99);

export function makeTaint(parts: { classes?: readonly EvidenceClass[]; origins?: readonly string[]; ceilings?: readonly ScopeCeiling[]; restrictions?: readonly TaintRestriction[] } = {}): Taint {
  return Object.freeze({
    classes: Object.freeze([...new Set(parts.classes ?? [])].sort(byClassOrder)) as readonly EvidenceClass[],
    origins: Object.freeze(sortedUnique([...(parts.origins ?? [])])),
    ceilings: Object.freeze(sortedUnique([...(parts.ceilings ?? [])])) as readonly ScopeCeiling[],
    restrictions: Object.freeze(sortedUnique([...(parts.restrictions ?? [])])) as readonly TaintRestriction[]
  });
}

/** Ren taint: ingen klasser, ingen opphav, ingen grenser. Identitetselement for `combineTaint`. */
export const CLEAN_TAINT: Taint = makeTaint();

const union = <T extends string>(a: readonly T[], b: readonly T[]): T[] => [...a, ...b];

/** Kombinerer to taint-etiketter (union per felt). Ren, kommutativ, assosiativ, idempotent og monoton. */
export function combineTaint(a: Taint, b: Taint): Taint {
  return makeTaint({
    classes: union(a.classes, b.classes),
    origins: union(a.origins, b.origins),
    ceilings: union(a.ceilings, b.ceilings),
    restrictions: union(a.restrictions, b.restrictions)
  });
}

export function combineAllTaints(list: readonly Taint[]): Taint {
  return list.reduce(combineTaint, CLEAN_TAINT);
}

const subset = <T extends string>(a: readonly T[], b: readonly T[]): boolean => a.every((x) => b.includes(x));

/** `a <= b` i taint-ordenen: b er minst like restriktiv som a (hvert felt er en delmengde). `combineTaint(a, b)` er den minste øvre skranken. */
export function taintLeq(a: Taint, b: Taint): boolean {
  return subset(a.classes, b.classes) && subset(a.origins, b.origins) && subset(a.ceilings, b.ceilings) && subset(a.restrictions, b.restrictions);
}

export function taintEquals(a: Taint, b: Taint): boolean {
  return taintLeq(a, b) && taintLeq(b, a);
}

/**
 * Bredeste scope en pakke med denne taint-en kan ha: meet over klassenes grenser og rettighetsgrensene. Monoton: mer taint gir aldri bredere scope.
 * `licensed_restricted` har klassegrense `global`: det er rettighetsgrensene i `Taint.ceilings` (utledet av kildens redistribusjonsrett) som innskrenker den. En claim som kun er MERKET
 * `licensed_restricted` uten en kilde med rettighetsgrense er konservativ feilmerking, ikke en omgaaelse, og porten har ingen egen regel for den (A-L6).
 */
export function ceilingOfTaint(t: Taint): ScopeCeiling {
  let ceiling: ScopeCeiling = "global";
  for (const c of t.classes) ceiling = ceilingMeet(ceiling, classCeiling(c));
  for (const c of t.ceilings) ceiling = ceilingMeet(ceiling, c);
  return ceiling;
}

/** Hvilken referanse-kind en klasse krever som opphav (`null` = ingen opphav; offentlig/lisensiert bærer ingen intern eier). */
export const EXPECTED_ORIGIN_KIND: Readonly<Record<EvidenceClass, "company" | "empire" | "user" | null>> = deepFreeze({
  public_shareable: null,
  licensed_restricted: null,
  internal_empire_shared: "empire",
  internal_company: "company",
  private: "user"
} as const);

/** Deklarert proveniensetikett paa en claim/prosedyre: strengeste klasse + opphav. Kilde-/avledningsgrafen kan bare STRAMME den inn (se `provenance.ts`). */
export const TaintLabelSchema = z
  .object({ evidence_class: EvidenceClassSchema, origin_ref: RefSchema.nullable() })
  .strict()
  .superRefine((label, ctx) => {
    const kind = label.origin_ref === null ? null : refKind(label.origin_ref);
    const expected = EXPECTED_ORIGIN_KIND[label.evidence_class];
    if (expected === null && label.origin_ref !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["origin_ref"], message: "origin_ref_not_allowed_for_class" });
    if (expected !== null && kind !== expected) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["origin_ref"], message: `origin_ref_must_be_${expected}` });
  });
export type TaintLabel = z.infer<typeof TaintLabelSchema>;

export function taintOfLabel(label: TaintLabel): Taint {
  return makeTaint({ classes: [label.evidence_class], origins: label.origin_ref === null ? [] : [label.origin_ref] });
}
