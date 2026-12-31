import type { EvalDossier, ExpertPack } from "./expertise-adapter.ts";

/**
 * WP-EX0b del b (LB6, lead-beslutning): FAGPERSONREGELEN ved publisering av høyrisiko-pakker. Familien kommer fra en LUKKET, kodeeid katalog (domene-id -> familie), aldri fra pakken: et `high`-domene som ikke står i katalogen avvises
 * (`domain_unclassified`), aldri «ikke jus, altså fritt». For familiene jus, skatt og medisin kreves en godkjent, uavhengig `initial`-gjennomgang av en FAGPERSON, og den nyeste gjennomgangen innen aldersvinduet må også være av en fagperson.
 * Fagpersonen er et pseudonym (`professional:<id>`, aldri et navn) og identiteten er EIER-ATTESTERT: dossierets avtrykk er bundet i den signerte godkjenningen (PARTIAL: registeret kan ikke bevise hvem pseudonymet er). Ren modul.
 *
 * Katalogen er en FROSSEN liste (ikke et modulregister): et nytt domene er en synlig kodeendring. Ukjente domener under lav/middels risiko påvirkes ikke.
 */
export type DomainFamily = "law" | "tax" | "medicine" | "finance" | "security" | "engineering" | "business" | "technology";

export const DOMAIN_FAMILIES: Readonly<Record<string, DomainFamily>> = Object.freeze({
  law: "law", legal: "law", contract_law: "law", corporate_law: "law", employment_law: "law", privacy_law: "law", consumer_law: "law", ip_law: "law", regulatory_compliance: "law",
  tax: "tax", tax_law: "tax", vat: "tax", payroll_tax: "tax",
  medicine: "medicine", medical: "medicine", health: "medicine", clinical: "medicine", pharmacology: "medicine", mental_health: "medicine", nutrition: "medicine", wellbeing: "medicine",
  finance: "finance", accounting: "finance", bookkeeping: "finance", spend: "finance",
  security: "security", cyber_security: "security", information_security: "security",
  engineering: "engineering", software_engineering: "engineering",
  saas_pricing: "business", pricing: "business", sales: "business", sales_psychology: "business", marketing: "business", ads: "business", growth: "business", support: "business", operations: "business", ops: "business",
  technology: "technology", ai: "technology", data_engineering: "technology", devops: "technology", infra: "technology", vision: "technology", home: "technology", pipeline: "technology"
});

/** Familiene som krever en fagperson ved høy risiko. */
export const PROFESSIONAL_FAMILIES: readonly DomainFamily[] = Object.freeze<DomainFamily[]>(["law", "tax", "medicine"]);

export function familyOf(domain: string): DomainFamily | null {
  return Object.hasOwn(DOMAIN_FAMILIES, domain) ? (DOMAIN_FAMILIES[domain] as DomainFamily) : null;
}

export type ProfessionalVerdict = { readonly ok: true; readonly family: DomainFamily | null } | { readonly ok: false; readonly code: "domain_unclassified" | "professional_review_required"; readonly detail: string };

export interface ProfessionalOptions {
  readonly now: Date;
  /** Aldersvinduet for den nyeste gjennomgangen (samme som eval-portens policy). */
  readonly max_age_days: number;
  readonly min_sampled_items: number;
}

const DAY_MS = 86_400_000;

type Review = EvalDossier["human_reviews"][number];
const isProfessional = (r: Review): boolean => r.reviewer_kind === "professional" && r.reviewer_ref.startsWith("professional:");

export function professionalVerdict(pack: ExpertPack, dossier: EvalDossier, options: ProfessionalOptions): ProfessionalVerdict {
  if (pack.expert.risk_class !== "high") return { ok: true, family: familyOf(pack.expert.domain) };
  const family = familyOf(pack.expert.domain);
  if (family === null) return { ok: false, code: "domain_unclassified", detail: "domain" };
  if (!PROFESSIONAL_FAMILIES.includes(family)) return { ok: true, family };
  const nowMs = options.now.getTime();
  const builders = dossier.builder.human_author_refs;
  const approved = dossier.human_reviews
    .map((review) => ({ review, at: Date.parse(review.reviewed_at) }))
    .filter(({ review, at }) => review.outcome === "approved" && review.sampled_items >= options.min_sampled_items && !builders.includes(review.reviewer_ref) && !Number.isNaN(at) && at <= nowMs);
  if (!approved.some(({ review }) => review.scope === "initial" && isProfessional(review))) return { ok: false, code: "professional_review_required", detail: "initial" };
  const inWindow = approved.filter(({ at }) => nowMs - at <= options.max_age_days * DAY_MS);
  const newest = inWindow.reduce((max, { at }) => Math.max(max, at), Number.NEGATIVE_INFINITY);
  // ved lik tid må ALLE de nyeste være av en fagperson (vi velger aldri den gunstige)
  if (inWindow.length === 0 || !inWindow.filter(({ at }) => at === newest).every(({ review }) => isProfessional(review))) return { ok: false, code: "professional_review_required", detail: "newest" };
  return { ok: true, family };
}
