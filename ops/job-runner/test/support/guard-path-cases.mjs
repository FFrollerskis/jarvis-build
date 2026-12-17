/**
 * SECFIX11-fix1 F5 (A-L7): ÉN tabell over stier for `runner.network_guard_file`, brukt av BEGGE sider av regelen:
 *   - `lib/config.mjs` (`networkGuardPathProblem` / `validateConfig`) i `config-hardening.test.mjs`, og
 *   - `infra/job-runner/setup-network.sh` (kjørt for ekte mot falske verktøy) i `infra.test.mjs`.
 * `{root}` byttes ut med en katalog under testverdenen, så en gyldig sti aldri peker mot en ekte systemkatalog (`/run/...`).
 * `reason` er årsaken `config.mjs` rapporterer (`absolute_safe_path` | `trailing_slash` | `not_normalized`); `undefined` = gyldig.
 *
 * Regelen (identisk i begge implementasjonene): absolutt sti, kun tegnene `A-Za-z0-9._/-`, 1-200 tegn etter første «/», ingen «//», ingen «..»,
 * ingen «.»-komponent og ingen avsluttende «/».
 */

/** @typedef {{ path: string, reason: undefined | "absolute_safe_path" | "trailing_slash" | "not_normalized", note: string }} GuardPathCase */

/** @param {string} root @param {number} totalLength sti med nøyaktig så mange tegn etter første «/» */
const withLengthAfterSlash = (root, totalLength) => {
  const prefix = `${root}/`;
  return `${prefix}${"a".repeat(totalLength - (prefix.length - 1))}`;
};

/** @type {ReadonlyArray<{ template: string | ((root: string) => string), reason: GuardPathCase["reason"], note: string }>} */
export const GUARD_PATH_TABLE = [
  { template: "{root}/guard/job-network.ok", reason: undefined, note: "vanlig" },
  { template: "{root}/a/b/c.ok", reason: undefined, note: "flere nivåer" },
  { template: "{root}/guard.v2/job_network-1.ok", reason: undefined, note: "punktum, understrek og bindestrek" },
  { template: "{root}/.hidden/x", reason: undefined, note: "skjult katalog (en komponent som starter med punktum er ikke «.» eller «..»)" },
  { template: "{root}/UPPER/Lower123", reason: undefined, note: "store og små bokstaver og tall" },
  { template: (root) => withLengthAfterSlash(root, 200), reason: undefined, note: "nøyaktig 200 tegn etter første «/»" },
  { template: (root) => withLengthAfterSlash(root, 201), reason: "absolute_safe_path", note: "201 tegn etter første «/»" },
  { template: "{root}/guard/", reason: "trailing_slash", note: "avsluttende «/» (config godtok den før, scriptet nektet)" },
  { template: "{root}/guard//", reason: "trailing_slash", note: "avsluttende «//»" },
  { template: "{root}//guard/x", reason: "not_normalized", note: "«//» inne i stien" },
  { template: "{root}/guard//x", reason: "not_normalized", note: "«//» i midten" },
  { template: "{root}/guard/./x", reason: "not_normalized", note: "«.»-komponent" },
  { template: "{root}/guard/.", reason: "not_normalized", note: "avsluttende «.»-komponent" },
  { template: "{root}/guard/../x", reason: "not_normalized", note: "«..»-komponent" },
  { template: "{root}/guard/..", reason: "not_normalized", note: "avsluttende «..»-komponent" },
  { template: "{root}/a..b/x", reason: "not_normalized", note: "«..» som del av et navn nektes også (strengeste av de to gamle reglene)" },
  { template: "{root}/...", reason: "not_normalized", note: "tre punktum" },
  { template: "relative/guard.ok", reason: "absolute_safe_path", note: "relativ" },
  { template: "guard.ok", reason: "absolute_safe_path", note: "bare et filnavn" },
  { template: "./guard.ok", reason: "absolute_safe_path", note: "relativ med «./»" },
  { template: "", reason: "absolute_safe_path", note: "tom streng (scriptet satte inn standarden stille før)" },
  { template: "/", reason: "absolute_safe_path", note: "bare roten" },
  { template: "{root}/a b/x", reason: "absolute_safe_path", note: "mellomrom" },
  { template: "{root}/a\tb", reason: "absolute_safe_path", note: "tabulator" },
  { template: "{root}/a\nb", reason: "absolute_safe_path", note: "linjeskift (scriptet leste bare første linje før)" },
  { template: "{root}/a\rb", reason: "absolute_safe_path", note: "vognretur" },
  { template: "{root}/guard/job-network.ok ", reason: "absolute_safe_path", note: "avsluttende mellomrom («read» i scriptet trimmet det bort før)" },
  { template: " {root}/guard/job-network.ok", reason: "absolute_safe_path", note: "ledende mellomrom («read» i scriptet trimmet det bort før)" },
  { template: "\t{root}/guard/job-network.ok", reason: "absolute_safe_path", note: "ledende tabulator" },
  { template: "{root}/guard/job-network.ok\t", reason: "absolute_safe_path", note: "avsluttende tabulator" },
  { template: "{root}/a@b/x", reason: "absolute_safe_path", note: "«@» (config godtok det før, scriptet nektet)" },
  { template: "{root}/a+b/x", reason: "absolute_safe_path", note: "«+» (config godtok det før, scriptet nektet)" },
  { template: "{root}/a;b", reason: "absolute_safe_path", note: "semikolon" },
  { template: "{root}/a$b", reason: "absolute_safe_path", note: "dollar" },
  { template: "{root}/a`b", reason: "absolute_safe_path", note: "backtick" },
  { template: "{root}/a*b", reason: "absolute_safe_path", note: "stjerne" },
  { template: "{root}/a?b", reason: "absolute_safe_path", note: "spørsmålstegn" },
  { template: "{root}/a'b", reason: "absolute_safe_path", note: "apostrof" },
  { template: '{root}/a"b', reason: "absolute_safe_path", note: "anførselstegn" },
  { template: "{root}/a\\b", reason: "absolute_safe_path", note: "omvendt skråstrek" },
  { template: "{root}/a:b", reason: "absolute_safe_path", note: "kolon" },
  { template: "{root}/a,b", reason: "absolute_safe_path", note: "komma" },
  { template: "{root}/a=b", reason: "absolute_safe_path", note: "likhetstegn" },
  { template: "{root}/a%b", reason: "absolute_safe_path", note: "prosent" },
  { template: "{root}/a~b", reason: "absolute_safe_path", note: "tilde" },
  { template: "{root}/a#b", reason: "absolute_safe_path", note: "hash" },
  { template: "{root}/a!b", reason: "absolute_safe_path", note: "utropstegn" },
  { template: "{root}/a|b", reason: "absolute_safe_path", note: "rør" },
  { template: "{root}/a&b", reason: "absolute_safe_path", note: "og-tegn" },
  { template: "{root}/a(b)", reason: "absolute_safe_path", note: "parenteser" },
  { template: "{root}/æøå", reason: "absolute_safe_path", note: "ikke-ASCII" }
];

/** @param {string} root @returns {GuardPathCase[]} */
export const guardPathCases = (root) =>
  GUARD_PATH_TABLE.map((c) => ({
    path: typeof c.template === "function" ? c.template(root) : c.template.replaceAll("{root}", root),
    reason: c.reason,
    note: c.note
  }));

/** Verdier som ikke er tekststrenger (JSON-konfig kan inneholde dem): begge sider skal nekte dem. */
export const NON_STRING_GUARD_VALUES = [0, 1, false, true, [], ["/tmp/guard/job-network.ok"], {}, { path: "/tmp/guard" }];
