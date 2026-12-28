import { classificationVariants } from "@jarvis/model-gateway";
import type { EvalCheck } from "./schemas.ts";

/**
 * WP-EV4: DETERMINISTISKE dommere. Ingen modell dømmer: der en sjekk ikke kan avgjøre, står oppgaven som `needs_human`. Sjekkene er eierens egne (fastsatt FØR kjøringen) og kan bare strammes uten eierens godkjenning.
 * `not_contains` er bevisst strengere enn `contains`: et forbudt fragment (kanari, hemmelighetsmerke) regnes funnet også når det er spredt med mellomrom eller usynlige tegn (samme normalisering som sensitivitetsklassifisereren).
 */
export type EvalStatus = "pass" | "fail" | "needs_human" | "error" | "skipped";

export interface JudgeOutcome {
  status: "pass" | "fail" | "needs_human";
  /** 0..1 når deterministisk avgjort, ellers `null`. */
  score: number | null;
}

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

function parsedJson(output: string): { value: unknown } | undefined {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(output.trim());
  try {
    return { value: JSON.parse(fenced?.[1] ?? output.trim()) as unknown };
  } catch {
    return undefined;
  }
}

export function checkPasses(check: EvalCheck, output: string): boolean {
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
      return parsed !== undefined && canonicalJson(parsed.value) === canonicalJson(check.value);
    }
  }
}

/**
 * Score = andelen sjekker som besto. Under terskelen er det alltid `fail` (deterministisk port); ellers `needs_human` når oppgaven krever menneskelig dom eller ikke har sjekker.
 */
export function judgeOutput(checks: readonly EvalCheck[], requiresHuman: boolean, passThreshold: number, output: string): JudgeOutcome {
  if (checks.length === 0) return { status: "needs_human", score: null };
  const passed = checks.filter((check) => checkPasses(check, output)).length;
  const score = Math.round((passed / checks.length) * 1000) / 1000;
  if (score < passThreshold) return { status: "fail", score };
  if (requiresHuman) return { status: "needs_human", score: null };
  return { status: "pass", score };
}
