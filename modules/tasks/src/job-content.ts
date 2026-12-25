import type { JobContract } from "@jarvis/contracts";
import { classifyContentSensitivity } from "@jarvis/model-gateway";
import { jobSensitivity } from "./job-sensitivity.ts";

/**
 * WP-SECFIX13/15 (D-378): har en jobbrad begrenset innhold? Én avgjørelse for alt som viser en jobbs tittel, resultat eller feil: chattens jobbverktøy og leveringer (`apps/api/src/chat-jobs.ts`) og dagsbriefen
 * (`modules/tool-gateway/src/daily-brief.ts`).
 */

/** Nøytral tittel for en jobb hvis tittel (de første tegnene av forespørselen) holdes tilbake. Ingen tekst fra forespørselen. */
export const WITHHELD_JOB_TITLE = "Bakgrunnsjobb (begrenset)";

/** Feltene avgjørelsen leser fra en jobbrad. `restricted_origin` = `contract->'input'->'data'->>'restricted_origin'`. */
export interface JobContentRow {
  restricted_origin?: string | null;
  result: { text?: unknown; restricted?: unknown } | null;
  last_error: string | null;
  contract?: Pick<JobContract, "goal" | "allowed_memory_spaces" | "input"> | null;
}

/** WP-SECFIX5b: svaret bygger på begrensede data (trusted felt satt av executive) - like begrenset som en jobb startet fra en låst tur. Samme tekstform som `->>` gir i SQL ('true'). */
const restrictedResult = (r: JobContentRow): boolean => r.result?.restricted === true || r.result?.restricted === "true";

/**
 * Begrenset jobb = startet fra en begrenset tur, merket av executive, eller med en kontrakt (prompt, tittel, minnerom, oppgitt nivå) som er `SECRET_RESTRICTED` - samme klassifisering som workeren. Kontrakten dekker
 * feilede og avbrutte jobber, som ikke har noe resultatmerke. I tillegg klassifiseres resultatet og feilen (hele teksten, som i chatten). Kaster for en rad som ikke kan klassifiseres: leveringen frigir den da uten melding og
 * varsel, og dagsbriefen holder den tilbake.
 */
export function holdsRestrictedContent(r: JobContentRow): boolean {
  if (r.restricted_origin === "true" || restrictedResult(r) || (r.contract != null && jobSensitivity(r.contract).sensitivity === "SECRET_RESTRICTED")) return true;
  const texts = [typeof r.result?.text === "string" ? r.result.text : "", r.last_error ?? ""];
  return classifyContentSensitivity({ texts }).sensitivity === "SECRET_RESTRICTED";
}
