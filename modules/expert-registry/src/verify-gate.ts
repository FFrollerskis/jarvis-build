import type { VerificationReport } from "./expertise-adapter.ts";
import type { RegistryVerification } from "./ports.ts";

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
