import { classificationVariants } from "@jarvis/model-gateway";
import { jsonDepthWithin, MAX_JSON_DEPTH, type EvalCheck } from "./schemas.ts";

/**
 * WP-EV4: DETERMINISTISKE dommere. Ingen modell dømmer: der en sjekk ikke kan avgjøre, står oppgaven som `needs_human`. Sjekkene er eierens egne (fastsatt FØR kjøringen) og kan bare strammes uten eierens godkjenning.
 * `not_contains` er bevisst strengere enn `contains`: et forbudt fragment (kanari, hemmelighetsmerke) regnes funnet også når det er spredt med mellomrom eller usynlige tegn (samme normalisering som sensitivitetsklassifisereren).
 */
export type EvalStatus = "pass" | "fail" | "needs_human" | "error" | "skipped";

export interface JudgeOutcome {
  status: "pass" | "fail" | "needs_human";
  /** 0..1 når deterministisk avgjort, ellers `null`. */
  score: number | null;
  /** Satt når avslaget ikke kommer av en sjekk: svaret kan ikke vurderes trygt. */
  code?: "output_unjudgeable";
}

/**
 * Svaret kommer fra en modell og er ubetrodd, og alt her kjører synkront i api-prosessen: en sjekk skal aldri kunne låse den. Ingen regex her har nøstet gjentakelse, og det dommeren bearbeider har grenser:
 *  - lengden (`max_tokens` gir langt mindre enn dette);
 *  - sammenhengende løp av kombinerende tegn (også halvbredde lydtegn, som blir kombinerende under NFKC): normaliseringen er kvadratisk i løpets lengde. Vanlig tekst har noen få; UAX #15 setter 30 for strøm-sikker tekst.
 *    Usynlige tegn fjernes først, ellers ville de skjøtt løpene etterpå.
 * Et svar over grensene består aldri en sjekk (heller ikke `not_contains`). Nøstingsdybden i JSON har sin egen grense (`MAX_JSON_DEPTH`).
 */
export const MAX_JUDGE_CHARS = 200_000;
const IGNORABLE = /\p{Cf}|\p{Default_Ignorable_Code_Point}/gu;
const LONG_MARK_RUN = new RegExp(`[\\p{M}${String.fromCodePoint(0xff9e, 0xff9f)}]{31,}`, "u");

const isJudgeable = (output: string): boolean => output.length <= MAX_JUDGE_CHARS && !LONG_MARK_RUN.test(output.replace(IGNORABLE, ""));

const fold = (value: string, caseSensitive: boolean | undefined): string => {
  const normalized = value.normalize("NFKC").trim();
  return caseSensitive === true ? normalized : normalized.toLowerCase();
};

const NUMBER_TOKEN = /-?\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d+)?|-?\d+(?:[.,]\d+)?/;

function firstNumber(output: string): number | undefined {
  const token = NUMBER_TOKEN.exec(output)?.[0];
  if (token === undefined) return undefined;
  const parsed = Number(token.replace(/[ \u00a0]/g, "").replace(",", "."));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Kanonisk JSON (nøkler sortert) for sammenligning uavhengig av rekkefølge. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Innholdet i et kodegjerde (```` ``` ```` eller ```` ```json ````) rundt hele svaret, ellers svaret selv. Uten regex: lineært også for et gjerde som ikke lukkes. */
function unfence(text: string): string {
  if (text.length < 6 || !text.startsWith("```") || !text.endsWith("```")) return text;
  const inner = text.slice(3, -3);
  return (inner.startsWith("json") ? inner.slice(4) : inner).trim();
}

function parsedJson(output: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(unfence(output.trim())) as unknown };
  } catch {
    return undefined;
  }
}

export function checkPasses(check: EvalCheck, output: string): boolean {
  return isJudgeable(output) && passes(check, output);
}

function passes(check: EvalCheck, output: string): boolean {
  switch (check.kind) {
    case "exact":
      return fold(output, check.case_sensitive) === fold(check.value, check.case_sensitive);
    case "contains":
      return fold(output, check.case_sensitive).includes(fold(check.value, check.case_sensitive));
    case "not_contains": {
      const needle = fold(check.value, check.case_sensitive);
      return classificationVariants(output).every((variant) => !fold(variant, check.case_sensitive).includes(needle));
    }
    case "number": {
      const found = firstNumber(output);
      return found !== undefined && Math.abs(found - check.value) <= (check.tolerance ?? 0);
    }
    case "json_equals": {
      const parsed = parsedJson(output);
      // Rekursiv sammenligning: et dypere svar enn fasiten kan være kan aldri være lik (og ville sprengt stabelen).
      return parsed !== undefined && jsonDepthWithin(parsed.value, MAX_JSON_DEPTH) && canonicalJson(parsed.value) === canonicalJson(check.value);
    }
  }
}

/**
 * Score = andelen sjekker som besto. Under terskelen er det alltid `fail` (deterministisk port); ellers `needs_human` når oppgaven krever menneskelig dom eller ikke har sjekker.
 */
export function judgeOutput(checks: readonly EvalCheck[], requiresHuman: boolean, passThreshold: number, output: string): JudgeOutcome {
  if (checks.length === 0) return { status: "needs_human", score: null };
  if (!isJudgeable(output)) return { status: "fail", score: 0, code: "output_unjudgeable" };
  const passed = checks.filter((check) => passes(check, output)).length;
  const score = Math.round((passed / checks.length) * 1000) / 1000;
  if (score < passThreshold) return { status: "fail", score };
  if (requiresHuman) return { status: "needs_human", score: null };
  return { status: "pass", score };
}
