import { describe, expect, it } from "vitest";
import { loadEnv, mapLine, mutate, withDoc, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import { PLAN_IDS, adrAdoptedPlans, editionsDigest, manifestProblems } from "./fixtures/adopt1b-manifest-lib.ts";

/**
 * WP-ADOPT1b (D-523 punkt 7(i)): manifestet `config/program/manifest.json` skal føre NØYAKTIG de seks adopterte planene (HF1-HF6), alle `ACTIVE` med `decision_ref` D-523, versjon og domene som i ADR-001 addendum 1 §7.2,
 * høyst én `ACTIVE` per domene, ingen oppføring for en gammel masterplan, og `guard.mode` = `report`. Programindeksens egne tester sjekker bare at `decision_ref` FINNES og at modusen ikke er `enforce`.
 * Utgaven (plan, versjon, domene og SHA-256 av eierens PDF) er pinnet: en annen utgave er en NY adopsjon og krever en navngitt D-beslutning (ADR-001 §7.2). Å slå på `enforce` er et eget valg som lead avgjør
 * (D-497; Q-115 pkt 1): da oppdateres kravet i `manifestProblems` (fixtures/adopt1b-manifest-lib.ts), selvtesten «guard.mode enforce felles» her og D-raden i samme commit.
 */
const PINNED_EDITIONS = "de05499efa326e385384a89f8e51e4c84221bbda50c248dfb813b210a43a6f41";

const env = loadEnv();
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

interface PlanEntry {
  plan: string;
  domain: string;
  version: string;
  status: string;
  decision_ref: string;
  [k: string]: unknown;
}
interface ManifestShape {
  guard: { mode: string };
  plans: PlanEntry[];
  [k: string]: unknown;
}

/** Kopi av miljøet med manifestet endret (selvtester). */
function withManifest(base: Env, edit: (m: ManifestShape) => void): Env {
  const m = JSON.parse(base.docs.manifest) as ManifestShape;
  edit(m);
  return withDoc(base, "manifest", JSON.stringify(m, null, 2));
}

describe("manifestvakt: alle seks planene er adoptert og ACTIVE (WP-ADOPT1b)", () => {
  it("manifestet har nøyaktig HF1-HF6, alle ACTIVE med decision_ref D-523, versjon og domene som ADR-001 §7.2, og guard.mode report", () => {
    expect(manifestProblems(env, PINNED_EDITIONS)).toEqual([]);
  });

  it("alle seks planene er ACTIVE (testtittelen «alle seks planene» er en faktisk påstand om seks)", () => {
    const m = JSON.parse(env.docs.manifest) as ManifestShape;
    expect(m.plans.map((p) => p.plan)).toEqual([...PLAN_IDS]);
    expect(m.plans.filter((p) => p.status === "ACTIVE")).toHaveLength(6);
    expect(new Set(m.plans.map((p) => p.domain)).size).toBe(6);
  });

  it("ADR-001 §7.2 har seks planrader med unike SHA-256 og utgavene er uendret (pinnet)", () => {
    const plans = adrAdoptedPlans(env.docs.adr);
    expect(plans.map((p) => p.plan)).toEqual([...PLAN_IDS]);
    expect(new Set(plans.map((p) => p.sha256)).size).toBe(6);
    expect(editionsDigest(plans)).toBe(PINNED_EDITIONS);
  });
});

describe("manifestvakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("HF1 byttet til NOT_ADOPTED felles", () => {
    expect(mentions(manifestProblems(withManifest(env, (m) => void (m.plans[0]!.status = "NOT_ADOPTED")), PINNED_EDITIONS), "HF1: status er «NOT_ADOPTED»")).toBe(true);
  });

  it("HF5-oppføringen slettet felles (fem planer; HF5 mangler)", () => {
    const p = manifestProblems(withManifest(env, (m) => void m.plans.splice(4, 1)), PINNED_EDITIONS);
    expect(mentions(p, "Manifestet har 5 planer")).toBe(true);
    expect(mentions(p, "Manifestet har 0 oppføringer for HF5")).toBe(true);
  });

  it("HF2 med versjon v1.1 i stedet for v1.2 felles (ADR-001 §7.2 sier v1.2)", () => {
    expect(mentions(manifestProblems(withManifest(env, (m) => void (m.plans[1]!.version = "v1.1")), PINNED_EDITIONS), "HF2: versjon «v1.1»")).toBe(true);
  });

  it("HF6 i domenet «continuity» (to ACTIVE i samme domene) felles", () => {
    const p = manifestProblems(withManifest(env, (m) => void (m.plans[5]!.domain = "continuity")), PINNED_EDITIONS);
    expect(mentions(p, "Domene «continuity» har 2 ACTIVE planer (HF5, HF6)")).toBe(true);
    expect(mentions(p, "HF6: domene «continuity»")).toBe(true);
  });

  it("HF1 med decision_ref D-406 (en D-rad som finnes, men ikke adopterer) felles", () => {
    expect(mentions(manifestProblems(withManifest(env, (m) => void (m.plans[0]!.decision_ref = "D-406")), PINNED_EDITIONS), "HF1: decision_ref er «D-406»")).toBe(true);
  });

  it("en gammel masterplan (v2.1) eller en duplikat-HF1 ved siden av de seks felles", () => {
    const extra = withManifest(env, (m) => void m.plans.push({ plan: "v2.1", domain: "legacy", version: "v2.1", status: "ACTIVE", decision_ref: "D-523" }));
    expect(mentions(manifestProblems(extra, PINNED_EDITIONS), "ukjent plan «v2.1»")).toBe(true);
    const dup = withManifest(env, (m) => void m.plans.push({ plan: "HF1", domain: "autonomy-old", version: "v2.1", status: "SUPERSEDED", decision_ref: "D-523" }));
    expect(mentions(manifestProblems(dup, PINNED_EDITIONS), "Manifestet har 2 oppføringer for HF1")).toBe(true);
  });

  it("guard.mode enforce felles, med melding om at det er et eget lead-valg med D-rad", () => {
    const p = manifestProblems(withManifest(env, (m) => void (m.guard.mode = "enforce")), PINNED_EDITIONS);
    expect(mentions(p, "`guard.mode` er ikke `report`")).toBe(true);
    expect(mentions(p, "navngitt D-rad")).toBe(true);
  });

  it("D-523-raden med et annet navn (decision_ref peker ikke på adopsjonen) felles", () => {
    const renamed = mapLine(env, "decisions", "| D-523 |", (l) => l.replace("ADOPSJON AV HF1-HF6", "EN ANNEN BESLUTNING"));
    expect(mentions(manifestProblems(renamed, PINNED_EDITIONS), "heter ikke lenger «ADOPSJON AV HF1-HF6")).toBe(true);
  });

  it("ett tegn i HF3-fingeravtrykket i ADR-001 §7.2 endret (utgaven er pinnet) felles", () => {
    const hash = adrAdoptedPlans(env.docs.adr).find((p) => p.plan === "HF3")!.sha256;
    const flipped = `${hash.slice(0, 10)}${hash[10] === "0" ? "1" : "0"}${hash.slice(11)}`;
    const p = manifestProblems(mutate(env, "adr", hash, flipped), PINNED_EDITIONS);
    expect(mentions(p, "Utgaven av en adoptert plan")).toBe(true);
    expect(mentions(p, "navngitt D-beslutning")).toBe(true);
  });

  it("et fingeravtrykk som ikke er en SHA-256, eller som gjentas for to planer, felles", () => {
    const hash = adrAdoptedPlans(env.docs.adr).find((p) => p.plan === "HF3")!.sha256;
    expect(mentions(manifestProblems(mutate(env, "adr", hash, hash.slice(0, 40)), PINNED_EDITIONS), "er ikke en SHA-256")).toBe(true);
    const other = adrAdoptedPlans(env.docs.adr).find((p) => p.plan === "HF4")!.sha256;
    expect(mentions(manifestProblems(mutate(env, "adr", other, hash), PINNED_EDITIONS), "samme SHA-256")).toBe(true);
  });

  it("ADR-001 §7.2 med en plan som ikke lenger er ACTIVE felles", () => {
    const row = env.docs.adr.split("\n").find((l) => l.startsWith("| HF6 |"))!;
    const down = mutate(env, "adr", row, row.replace("`ACTIVE`", "`SUPERSEDED`"));
    expect(mentions(manifestProblems(down, PINNED_EDITIONS), "ADR-001 §7.2 HF6: status «SUPERSEDED»")).toBe(true);
  });
});
