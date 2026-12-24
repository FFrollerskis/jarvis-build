/**
 * WP-SECFIX12 (fiksrunde 1): handlinger som OVERSKRIVER innhold som allerede finnes hos målet. Leser-svaret kan ha fått en redigeringsmarkør der originalen sto (verdi- og mønsterredigeringen i `credential-redaction.ts`);
 * skrives den tilbake, er originalen borte. Gatewayen avslår derfor slike kall når parametrene bærer markøren. Send, opprett og varsel legger til og berøres ikke.
 *
 * Regelen går på handlingsnavnet (verbet `update`/`edit`/`patch`/`replace`/`set`/`upsert`/`rename` som eget ledd, også til slutt som i `light_set`), pluss to handlinger som erstatter innhold uten et slikt verb.
 * Generiske gjennomslag (`mcp_zapier.call_tool`, `make.run_scenario`) kan ikke klassifiseres ut fra navnet og er IKKE dekket (`PARTIAL`, se runbooken).
 */
const OVERWRITE_VERB = /(?:^|_)(?:update|edit|patch|replace|set|upsert|rename)(?:_|$)/;

export const REDACTION_WRITEBACK_REASON = "redaction_marker_in_overwrite";

export function overwritesExistingContent(toolId: string, action: string, parameters: Readonly<Record<string, unknown>>): boolean {
  if (OVERWRITE_VERB.test(action)) return true;
  // «Svar på en omtale (eller erstatt eierens eksisterende svar)».
  if (toolId === "growth_gbp" && action === "reply_to_review") return true;
  // `overwrite: true` erstatter en eksisterende fil (Dropbox `mode: overwrite`); ellers opprettes en ny.
  return toolId === "dropbox" && action === "upload_file" && parameters["overwrite"] === true;
}

/** Sann når parametrene (verdier eller nøkler, også nestede) bærer en redigeringsmarkør, eller ikke lar seg lese. */
export function carriesRedactionMarker(parameters: unknown): boolean {
  try {
    return (JSON.stringify(parameters) ?? "").includes("[REDACTED:");
  } catch {
    return true;
  }
}
