import { describe, expect, it } from "vitest";
import type { EvalDossier, ExpertPack } from "../src/expertise-adapter.ts";
import { PROFESSIONAL_FAMILIES, familyOf, professionalVerdict, type ProfessionalOptions } from "../src/professional.ts";

/**
 * WP-EX0b del b (LB6): fagpersonregelen alene (ren funksjon). Hvert filter prøves for seg, for gjennom publiseringen dekkes noen av dem også av eval-porten: her må regelen selv holde. Referansene er nøytrale pseudonymer, aldri navn.
 */
const NOW = new Date("2026-06-01T12:00:00.000Z");
const DAY_MS = 86_400_000;
const at = (daysAgo: number): string => new Date(NOW.getTime() - daysAgo * DAY_MS).toISOString();
const OPTIONS: ProfessionalOptions = { now: NOW, max_age_days: 180, min_sampled_items: 3 };

type Review = EvalDossier["human_reviews"][number];

const review = (over: Partial<Review> = {}): Review => ({
  review_id: "r-1", reviewer_ref: "professional:reviewer-1", reviewer_kind: "professional", reviewed_at: at(3), outcome: "approved", sampled_items: 5, scope: "initial", ...over
});

const packOf = (domain: string, risk_class: "low" | "medium" | "high" = "high"): ExpertPack => ({ expert: { domain, risk_class } }) as unknown as ExpertPack;

const dossierOf = (reviews: readonly Review[], builders: readonly string[] = ["user:author-1"]): EvalDossier =>
  ({ builder: { human_author_refs: [...builders] }, human_reviews: [...reviews] }) as unknown as EvalDossier;

const verdict = (reviews: readonly Review[], domain = "tax", builders?: readonly string[]) => professionalVerdict(packOf(domain), dossierOf(reviews, builders), OPTIONS);

const initialRefused = { ok: false, code: "professional_review_required", detail: "initial" };
const newestRefused = { ok: false, code: "professional_review_required", detail: "newest" };
/** En gyldig, nyere gjennomgang av en fagperson uten at den er `initial`: brukes til å isolere `initial`-kravet fra «nyeste»-kravet. */
const periodicPro = review({ review_id: "r-9", scope: "periodic", reviewed_at: at(1) });

describe("fagpersonregelen: hvem den gjelder", () => {
  it("lav og middels risiko krever ingen fagperson, uansett domene (også ukjent)", () => {
    for (const risk of ["low", "medium"] as const) {
      expect(professionalVerdict(packOf("tax", risk), dossierOf([]), OPTIONS)).toEqual({ ok: true, family: "tax" });
      expect(professionalVerdict(packOf("astrology", risk), dossierOf([]), OPTIONS)).toEqual({ ok: true, family: null });
    }
  });

  it("jus, skatt og medisin krever fagperson; andre kjente familier gjør det ikke", () => {
    expect([...PROFESSIONAL_FAMILIES]).toEqual(["law", "tax", "medicine"]);
    for (const domain of ["contract_law", "vat", "nutrition"]) expect(verdict([], domain), domain).toEqual(initialRefused);
    for (const domain of ["accounting", "cyber_security", "software_engineering", "marketing", "devops"]) expect(verdict([], domain), domain).toEqual({ ok: true, family: familyOf(domain) });
  });

  it("et høyrisiko-domene utenfor den lukkede katalogen nektes (også arvede objektnavn)", () => {
    for (const domain of ["astrology", "constructor", "toString", "__proto__", "Tax", "tax "]) {
      expect(verdict([review()], domain), domain).toEqual({ ok: false, code: "domain_unclassified", detail: "domain" });
    }
  });
});

describe("fagpersonregelen: hvilke gjennomganger som teller", () => {
  it("en godkjent, uavhengig `initial` av en fagperson holder", () => {
    expect(verdict([review()])).toEqual({ ok: true, family: "tax" });
  });

  it.each([
    ["ingen gjennomgang", []],
    ["reviewer_kind human", [review({ reviewer_kind: "human" }), periodicPro]],
    ["uten professional:-pseudonym", [review({ reviewer_ref: "user:reviewer-1" }), periodicPro]],
    ["avvist", [review({ outcome: "rejected" }), periodicPro]],
    ["for få stikkprøver", [review({ sampled_items: 2 }), periodicPro]],
    ["datert i fremtiden", [review({ reviewed_at: at(-1) }), periodicPro]],
    ["uleselig dato", [review({ reviewed_at: "ikke en dato" }), periodicPro]],
    ["bare periodisk, ingen initial", [review({ scope: "periodic" }), periodicPro]]
  ])("%s: `initial`-kravet er ikke oppfylt", (_name, reviews) => {
    expect(verdict(reviews as Review[])).toEqual(initialRefused);
  });

  it("byggeren kan ikke være sin egen fagperson", () => {
    expect(verdict([review(), periodicPro], "tax", ["professional:reviewer-1"])).toEqual(initialRefused);
    expect(verdict([review(), periodicPro], "tax", ["professional:reviewer-2"])).toEqual({ ok: true, family: "tax" });
  });

  it("stikkprøvegrensen er inklusiv: nøyaktig minimum teller", () => {
    expect(verdict([review({ sampled_items: 3 })])).toEqual({ ok: true, family: "tax" });
  });

  it("den NYESTE godkjente gjennomgangen innen vinduet må også være av en fagperson", () => {
    const newerHuman = review({ review_id: "r-2", reviewer_ref: "user:reviewer-3", reviewer_kind: "human", reviewed_at: at(1), scope: "periodic" });
    expect(verdict([review(), newerHuman])).toEqual(newestRefused);
    // en nyere avvist eller ikke-tellende gjennomgang flytter ikke «nyeste»
    expect(verdict([review(), { ...newerHuman, outcome: "rejected" }])).toEqual({ ok: true, family: "tax" });
    expect(verdict([review(), { ...newerHuman, sampled_items: 0 }])).toEqual({ ok: true, family: "tax" });
  });

  it("to nyeste med NØYAKTIG samme tidspunkt: alle må være fagpersoner (vi velger aldri den gunstige)", () => {
    const sameInstant = review({ review_id: "r-2", reviewer_ref: "user:reviewer-3", reviewer_kind: "human", scope: "periodic" });
    expect(verdict([review(), sameInstant])).toEqual(newestRefused);
    expect(verdict([sameInstant, review()])).toEqual(newestRefused);
    expect(verdict([review(), review({ review_id: "r-3", reviewer_ref: "professional:reviewer-4", scope: "periodic" })])).toEqual({ ok: true, family: "tax" });
  });

  it("ingen gjennomgang innen aldersvinduet: den gamle `initial` alene holder ikke (grensen er inklusiv)", () => {
    expect(verdict([review({ reviewed_at: at(181) })])).toEqual(newestRefused);
    expect(verdict([review({ reviewed_at: at(180) })])).toEqual({ ok: true, family: "tax" });
    expect(verdict([review({ reviewed_at: at(400) }), periodicPro])).toEqual({ ok: true, family: "tax" });
  });
});
