import { describe, expect, it } from "vitest";
import { LabelSchema, RefSchema } from "@jarvis/contracts";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { tok } from "./support/secret-fixtures.ts";

/**
 * WP-CI0 K3 (repo-vakt): PARITET mellom læringskontraktenes FORMKRAV og SEC2-skanneren i skrivestien. Kontraktene (`RefSchema`, `LabelSchema`) begrenser form (alfabet, lengde, ingen URL/e-post/telefon), men er IKKE en hemmelighetsdetektor:
 * en hemmelighetsformet streng i ID-alfabetet (`ghp_...`, `sk-...`, et kort JWT) består formkravet. Det som beskytter `ci_*`-skrivestien er `scanStructuredForSecrets` (SEC2). Denne testen pinner begge sider: (1) hver hemmelighetsform som kontrakten
 * IKKE avviser, FANGES av skanneren (ingen verdi består begge), og (2) vanlige refs (UUID, `kind:id`, git-SHA, trace-ID) får ingen falske positive, slik at skrivestien ikke stopper legitime pekere. Alle verdier bygges sammensatt ved kjøring (aldri ferdige nøkkelformer i kilden).
 */
const FIXTURES: ReadonlyArray<readonly [string, string]> = [
  ["github", tok.github()],
  ["github_pat", tok.githubPat()],
  ["anthropic", tok.anthropic()],
  ["openai", tok.openai()],
  ["openai_project", tok.openaiProject()],
  ["aws", tok.aws()],
  ["slack", tok.slack()],
  ["stripe", tok.stripe()],
  ["jwt", tok.jwt()],
  ["sendgrid", tok.sendgrid()],
  ["npm", tok.npm()],
  ["gitlab", tok.gitlab()],
  ["huggingface", tok.huggingface()]
];

const flagged = (value: string): boolean => scanStructuredForSecrets([value]).findings.length > 0;
const contractAccepts = (value: string): boolean => RefSchema.safeParse(value).success || LabelSchema.safeParse(value).success;
/** Verdier kontrakten godtar, men skanneren ikke fanger: et hull i beskyttelsen. */
const gaps = (values: readonly string[]): string[] => values.filter((v) => contractAccepts(v) && !flagged(v));

describe("K3 paritet mot SEC2: hemmelighetsformede verdier består aldri både kontrakten og skanneren", () => {
  it("hver hemmelighetsform skanneren kjenner, flagges av skanneren (fixturene er ekte treff, ikke tilfeldige strenger)", () => {
    for (const [name, value] of FIXTURES) expect(flagged(value), name).toBe(true);
  });

  it("ingen hemmelighetsform slipper gjennom begge ledd: det som kontrakten godtar, fanges av skanneren (gaps er tom)", () => {
    expect(gaps(FIXTURES.map(([, v]) => v))).toEqual([]);
  });

  it("vakten er ikke vakuøs: mange av hemmelighetsformene BESTÅR formkravet (kontrakten alene beskytter ikke), og et hull ville blitt funnet", () => {
    const accepted = FIXTURES.filter(([, v]) => contractAccepts(v)).map(([name]) => name);
    expect(accepted.length).toBeGreaterThanOrEqual(8);
    expect(accepted).toContain("github");
    // En verdi som kontrakten godtar og skanneren ikke kjenner igjen, havner i gaps (selvtest av `gaps`).
    expect(gaps(["vanlig:ref-1", tok.github()])).toEqual(["vanlig:ref-1"]);
  });

  it("selve skannerkallet virker på strukturert data: en hemmelighet inni en nøstet nyttelast flagges også", () => {
    const nested = { scope: { tenant_id: "t-1" }, payload_ref: { kind: "tool_execution", id: tok.github(3) } };
    expect(scanStructuredForSecrets(nested).findings.length).toBeGreaterThan(0);
  });
});

describe("K3 paritet mot SEC2: vanlige refs flagges ikke (ingen falske positive i skrivestien)", () => {
  const benign = [
    "task:7f3a9c1e",
    "tool_execution:2026-12-03.run-17",
    "conversation:turn-42",
    "scheduler:morning-briefing",
    "situation:omission.stage-suggest",
    "4b8f6c1e-2a7d-4e9b-9c3f-1d5a7e8b0c2f",
    "0123456789abcdef0123456789abcdef01234567",
    "9f2c1d4e8a6b3c5d7e0f1a2b3c4d5e6f",
    "WP-CI1a",
    "sha256:aa11bb22cc33dd44ee55ff6600112233445566778899aabbccddeeff00112233"
  ];

  it("hver legitim ref består kontrakten og fanges ikke av skanneren", () => {
    for (const ref of benign) {
      expect(RefSchema.safeParse(ref).success || LabelSchema.safeParse(ref).success, ref).toBe(true);
      expect(flagged(ref), ref).toBe(false);
      expect(scanStructuredForSecrets([ref]).value, ref).toEqual([ref]);
    }
  });
});
