import { compileDraftPack, type VerificationReport } from "./expertise-adapter.ts";
import type { RegistryVerification } from "./ports.ts";
import { compiledWithoutRemovals } from "./projections.ts";

/** Konfigurasjonen slik den faktisk er: av, et gyldig portobjekt, eller `invalid` (alt annet, også manglende). Kun nøyaktig `"off"` slår verifikasjonen av. */
export function verificationModeOf(value: unknown): RegistryVerification | "invalid" {
  if (value === "off") return "off";
  if (value === null || typeof value !== "object") return "invalid";
  const { support, reviewer } = value as { support?: unknown; reviewer?: unknown };
  if (typeof support !== "function") return "invalid";
  if (reviewer !== null && (typeof reviewer !== "object" || typeof (reviewer as { review?: unknown }).review !== "function")) return "invalid";
  return value as RegistryVerification;
}

/** Sorterte, unike regelnavn fra en verifikasjonsrapport (lukkede tokens; aldri innhold). */
export const distinctRules = (report: Pick<VerificationReport, "findings">): string[] => [...new Set(report.findings.map((f) => f.rule))].sort();

export interface CompileRefusal {
  readonly code: "verification_rejected" | "verification_unavailable";
  readonly detail: "compile_changed" | "error";
  readonly extra: Readonly<Record<string, unknown>>;
}

/**
 * WP-EX4: en import med flagget AV fjerner usynlige tegn og instruksjonslignende setninger uten spor i den lagrede teksten (ord kan bli limt sammen, så skanneren ikke lenger ser dem). Med flagget PÅ avvises slike
 * utkast ved registrering, så publisering og `verified` krever det samme av en lagret versjon: kompileringen fjernet ingenting. `null` når det stemmer, ellers avslaget kalleren skal gi.
 */
export function compileRefusalOf(version: { readonly canonical_json: string; readonly compile_report_digest: string }, now: Date): CompileRefusal | null {
  let intact: boolean;
  try {
    const recompiled = compileDraftPack(JSON.parse(version.canonical_json), { now });
    intact = recompiled.ok && compiledWithoutRemovals(version.compile_report_digest, recompiled.report);
  } catch {
    return { code: "verification_unavailable", detail: "error", extra: {} };
  }
  return intact ? null : { code: "verification_rejected", detail: "compile_changed", extra: { rules: ["compile_changed"], finding_count: 1 } };
}
