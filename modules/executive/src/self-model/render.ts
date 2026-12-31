import type { IdentityProfileRead, SelfDiagnosis, SelfStatus, UserPresenceRead } from "./types.ts";

// WP-JX6a: eierens tekst og sensorverdier er data. Linjeskift og annen mellomrom slås sammen, så teksten aldri kan forme seg som egne rapportlinjer («Jeg er frisk»).
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function identityLines(p: IdentityProfileRead): string[] {
  return [`Hvem jeg er (profil v${p.version}, ${p.note}): «${oneLine(p.name)}», ${oneLine(p.role)}. Oppdrag: «${oneLine(p.mission)}»`];
}

const PRESENCE_LABELS: Record<string, string> = { channel: "kanal", session: "økt", device: "enhet", room: "rom", place: "sted", meeting: "møte", activity: "aktivitet" };

function presenceLine(presence: UserPresenceRead): string {
  // Samtalens id er korrelasjon for dataene, ikke noe eieren trenger i teksten.
  const parts = Object.entries(presence.facts).filter(([dimension]) => dimension !== "conversation").map(([dimension, fact]) => {
    const label = PRESENCE_LABELS[dimension] ?? oneLine(dimension);
    if (fact.status !== "known" || fact.value === null) return `${label}: ukjent`;
    return `${label}: ${oneLine(fact.value)}${fact.basis === "inferred" ? ` (utledet, konfidens ${fact.confidence.toFixed(1)})` : ""}`;
  });
  return `Tilstedeværelse (kun lesing; gir ingen rettigheter): ${parts.join("; ")}.`;
}

/**
 * EV-1: deterministisk norsk gjengivelse av selvdiagnosen - ingen LLM. Hver linje har kilde og tidspunkt. Ukjent vises som ukjent.
 */
const WORD: Record<SelfStatus, string> = { OK: "frisk", DEGRADED: "delvis svekket", DOWN: "nede", UNKNOWN: "ukjent" };
const ICON = { critical: "❌", warning: "⚠️", info: "❔" } as const;

export function renderSelfDiagnosisNo(d: SelfDiagnosis, opts: { maxFindings?: number; includeLimitations?: boolean } = {}): string {
  const max = opts.maxFindings ?? 8;
  const time = d.as_of.slice(11, 16);
  const head = d.overall === "OK" && d.findings.length === 0
    ? `Jeg er frisk (målt ${time} UTC).`
    : `Status: ${WORD[d.overall]} (målt ${time} UTC).`;
  const lines = [head];
  const shown = d.findings.slice(0, max);
  for (const f of shown) lines.push(`${ICON[f.severity]} ${f.message} [${f.source}${f.observed_at ? ` ${f.observed_at.slice(11, 16)}` : ""}]`);
  if (d.findings.length > shown.length) lines.push(`… og ${d.findings.length - shown.length} til.`);
  if (d.unknown.length > 0) lines.push(`Jeg kan ikke måle: ${d.unknown.join(", ")}. Ukjent er ikke det samme som bra.`);
  if (opts.includeLimitations === true && d.identity_profile !== undefined) lines.push(...identityLines(d.identity_profile));
  if (opts.includeLimitations === true && d.user_presence !== undefined) lines.push(presenceLine(d.user_presence));
  if (opts.includeLimitations === true) {
    lines.push("Det jeg vet at jeg ikke kan:");
    for (const l of d.limitations.slice(0, 10)) lines.push(`- ${l.statement}`);
  }
  return lines.join("\n");
}
