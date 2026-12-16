import { describe, expect, it } from "vitest";
import { PATHS, allMarkdown, loadEnv, mapLine, mapWhere, mutate, withDoc } from "./fixtures/adopt1b-doc-lib.ts";
import { BANNER_DOCS, BANNER_SENTENCE, bannerProblems } from "./fixtures/adopt1b-rules-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F16): CANONICAL_SPEC og de fem dokumentene som sa «Ved motstrid gjelder CANONICAL_SPEC.md» ligger nå under planene HF1-HF6 (ADR-001 addendum 1 §7.3, D-523). Uten bannerpekeren i
 * hvert av de seks dokumentene sier dokumentet fortsatt at det er øverst i hierarkiet. Vakten krever den eksakte setningen i de første 16 linjene av hvert av de seks, og at INGEN annen markdown-fil sier
 * «Ved motstrid gjelder [CANONICAL_SPEC.md]» uten setningen (et nytt dokument kan ikke kopiere den gamle formuleringen uten pekeren). `d398-doc-banners.test.ts` sjekker statusbanneret (versjon og dato); denne vakten sjekker hierarkipekeren.
 */
const env = loadEnv();
const files = allMarkdown();
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

describe("bannerpeker-vakt: hierarkiet etter adopsjonen står i de seks dokumentene (WP-ADOPT1b)", () => {
  it("alle seks dokumentene har bannerpekeren i de første linjene, og ingen annen fil kopierer den gamle formuleringen uten den", () => {
    expect(bannerProblems(env, files)).toEqual([]);
  });

  it("vakten ser de seks dokumentene og alle markdown-filene (den er ikke vakuøs)", () => {
    expect([...BANNER_DOCS]).toEqual(["canonical", "security", "integrations", "deployment", "voice", "memory"]);
    expect(files.length).toBeGreaterThan(40);
    const seen = new Set(files.map((f) => f.rel));
    for (const key of BANNER_DOCS) expect(seen.has(PATHS[key]), PATHS[key]).toBe(true);
    // Hvilke filer som fortsatt har den gamle formuleringen er ikke festet (de kan rettes bort); vakten tåler både flere og færre, så lenge hver slik linje har pekeren.
    for (const f of files) for (const line of f.text.split("\n")) if (line.includes("Ved motstrid gjelder [CANONICAL_SPEC.md]")) expect(line.includes(BANNER_SENTENCE), f.rel).toBe(true);
  });

  it("setningen peker på ADR-001 addendum 1 §7.3, D-523 og §2.1, som finnes", () => {
    expect(BANNER_SENTENCE).toContain("ADR-001 addendum 1 §7.3");
    expect(BANNER_SENTENCE).toContain("D-523");
    expect(BANNER_SENTENCE).toContain("ADR-001 §2.1");
    expect(env.docs.adr).toMatch(/^### 7\.3 /m);
    expect(env.docs.adr).toMatch(/^### 2\.1 /m);
  });
});

describe("bannerpeker-vakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("setningen fjernet fra hvert av de seks dokumentene felles, med dokumentets sti i meldingen", () => {
    for (const key of BANNER_DOCS) {
      const p = bannerProblems(mutate(env, key, BANNER_SENTENCE, ""), files);
      expect(mentions(p, `${PATHS[key]}: bannerpekeren mangler eller er endret`)).toBe(true);
    }
  });

  it("setningen med endret ordlyd (§7.3 til §7.4, «vinner fortsatt» til «vinner ikke lenger», HF1-HF6 til HF1-HF5, datoen, §2.1 til §2.2, D-523 til D-524) felles", () => {
    const variants: Array<[string, string]> = [
      ["addendum 1 §7.3", "addendum 1 §7.4"],
      ["vinner fortsatt", "vinner ikke lenger"],
      ["HF1-HF6", "HF1-HF5"],
      ["Fra 2026-12-16", "Fra 2026-12-17"],
      ["(ADR-001 §2.1)", "(ADR-001 §2.2)"],
      ["D-523)", "D-524)"]
    ];
    for (const [a, b] of variants) {
      expect(BANNER_SENTENCE.includes(a)).toBe(true);
      const changed = BANNER_SENTENCE.replace(a, b);
      expect(changed).not.toBe(BANNER_SENTENCE);
      for (const key of ["canonical", "memory"] as const) expect(mentions(bannerProblems(mutate(env, key, BANNER_SENTENCE, changed), files), `${PATHS[key]}: bannerpekeren mangler eller er endret`)).toBe(true);
    }
  });

  it("bannerpekeren flyttet ut av de første 16 linjene felles (den skal stå øverst)", () => {
    const pushed = withDoc(env, "voice", `${"\n".repeat(40)}${env.docs.voice}`);
    expect(mentions(bannerProblems(pushed, files), `${PATHS.voice}: bannerpekeren mangler`)).toBe(true);
  });

  it("et nytt dokument som kopierer «Ved motstrid gjelder [CANONICAL_SPEC.md]» uten pekeren felles; med pekeren er det lov", () => {
    const bad = [...files, { rel: "docs/NYTT_DOKUMENT.md", text: "# Nytt\n\n**Status:** Utkast. Ved motstrid gjelder [CANONICAL_SPEC.md](CANONICAL_SPEC.md).\n" }];
    expect(mentions(bannerProblems(env, bad), "docs/NYTT_DOKUMENT.md:3: «Ved motstrid gjelder [CANONICAL_SPEC.md]» uten bannerpekeren")).toBe(true);
    const good = [...files, { rel: "docs/NYTT_DOKUMENT.md", text: `# Nytt\n\n**Status:** Utkast. Ved motstrid gjelder [CANONICAL_SPEC.md](CANONICAL_SPEC.md). ${BANNER_SENTENCE}\n` }];
    expect(bannerProblems(env, good)).toEqual([]);
  });

  it("et av de fem dokumentene som mister pekeren i selve filen (ikke bare i miljøkopien) felles av filskanningen", () => {
    const stripped = files.map((f) => (f.rel === "docs/INTEGRATIONS.md" ? { ...f, text: f.text.replace(BANNER_SENTENCE, "") } : f));
    expect(stripped.find((f) => f.rel === "docs/INTEGRATIONS.md")!.text).not.toBe(files.find((f) => f.rel === "docs/INTEGRATIONS.md")!.text);
    expect(mentions(bannerProblems(env, stripped), "docs/INTEGRATIONS.md:")).toBe(true);
  });

  it("ADR-001 uten §7.3 eller §2.1, og en beslutningslogg uten D-523, felles (pekerne peker ingen steder)", () => {
    expect(mentions(bannerProblems(mapWhere(env, "adr", (l) => l.startsWith("### 7.3 "), (l) => l.replace("### 7.3 ", "### 7.9 ")), files), "ADR-001 har ikke lenger §7.3")).toBe(true);
    expect(mentions(bannerProblems(mapWhere(env, "adr", (l) => l.startsWith("### 2.1 "), (l) => l.replace("### 2.1 ", "### 2.9 ")), files), "ADR-001 har ikke lenger §2.1")).toBe(true);
    expect(mentions(bannerProblems(mapLine(env, "decisions", "| D-523 |", (l) => l.replace("| D-523 |", "| D-999 |")), files), "D-523, som bannerpekerne henviser til, finnes ikke som rad")).toBe(true);
  });
});
