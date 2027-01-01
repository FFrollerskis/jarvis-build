import type { CapabilityStatus } from "./types.ts";
import type { SelfDiagnosis } from "./self-model/types.ts";
import { INCOMPLETE_REVOCATION_NO, deniedCallsNo, ownerStopReason, type ConnectorStop } from "./self-model/capability-claims.ts";
import { renderSelfDiagnosisNo } from "./self-model/render.ts";

/**
 * D-415: deterministisk, ferdig norsk oppsummering (`summary_no`) av statusverktøyene. En liten lokal modell (llama3.1:8b) klarer ikke å
 * lese rå JSON-envelope pålitelig - den beskrev formatet eller skrev kode. Med en ferdig tekst trenger modellen bare å videreformidle den.
 * Ingen LLM, ingen hemmeligheter: kun tool_id, antall og tilstand.
 */
const STATE_NO: Record<string, string> = { healthy: "ok", ok: "ok", degraded: "svekket", down: "nede", unknown: "ukjent" };

export function summarizeCapabilityStatusNo(s: CapabilityStatus): string {
  const configured = s.chat_accessible_tools.filter((t) => t.configured);
  const missing = s.chat_accessible_tools.filter((t) => !t.configured);
  const lines: string[] = [];
  lines.push(
    s.serving_model ? `Denne samtalen kjører på ${s.serving_model.model} (${s.serving_model.provider}).` : "Hvilken modell som svarer nå er ukjent."
  );
  lines.push(`Verktøy jeg kan bruke i chat: ${configured.length} tilkoblet${missing.length > 0 ? `, ${missing.length} mangler oppsett` : ""}.`);
  if (configured.length > 0) lines.push(`Tilkoblet: ${configured.map((t) => `${t.tool_id} (${t.actions.length})`).join(", ")}.`);
  if (missing.length > 0) lines.push(`Mangler oppsett: ${missing.map((t) => t.tool_id).join(", ")}.`);
  // WP-JX6a: eierens pause og tilbakekall. «Stanset» bare når hver handling i verktøyet nektes; ellers «delvis stanset» med det som fortsatt virker.
  const stopped = s.stopped_by_owner ?? [];
  const whole = stopped.filter((t) => t.all);
  if (whole.length > 0) lines.push(`Stanset av deg (verktøykall nektes): ${whole.map((t) => t.tool_id).join(", ")}.`);
  for (const part of stopped.filter((t) => !t.all)) {
    const open = s.chat_accessible_tools.find((t) => t.tool_id === part.tool_id)?.actions ?? [];
    lines.push(`Delvis stanset av deg: ${part.tool_id} (virker fortsatt: ${open.join(", ")}).`);
  }
  if (s.owner_controls_unreadable) lines.push("Jeg kan ikke lese eierkontrollene akkurat nå, så jeg vet ikke om noe her er pauset eller tilbakekalt.");
  const bad = s.connector_health.filter((h) => h.state !== "healthy" && h.state !== "ok");
  if (bad.length > 0) lines.push(`Tilkoblingsproblemer: ${bad.map((h) => `${h.tool_id} ${STATE_NO[h.state] ?? h.state}`).join(", ")}.`);
  // D-437: små lokale modeller videreformidler KUN denne teksten (D-415) - forbeholdet må stå her, ellers får eieren høre at connectorer «mangler oppsett» som API-et faktisk har.
  if (s.evaluation_caveat) lines.push(`Forbehold: ${s.evaluation_caveat}`);
  return lines.join("\n");
}

export function summarizeConnectorStatusNo(
  connectors: ReadonlyArray<{ id: string; display_name: string; configured: boolean; health: { state: string } | null; owner_stop?: ConnectorStop }>,
  ownerControlsUnreadable = false
): string {
  const ok = connectors.filter((c) => c.configured);
  const missing = connectors.filter((c) => !c.configured);
  // WP-JX6a: en tilkobling der hver handling nektes står ikke som «satt opp» i betydningen brukbar; delvis stanset sier hva som fortsatt virker.
  const whole = ok.filter((c) => c.owner_stop?.scope === "all");
  const usable = ok.filter((c) => c.owner_stop?.scope !== "all");
  const lines = [`${usable.length} av ${connectors.length} tilkoblinger er satt opp${whole.length > 0 ? ` og ikke stanset (${whole.length} stanset av deg)` : ""}.`];
  if (usable.length > 0) {
    lines.push(`Satt opp: ${usable.map((c) => `${c.display_name}${c.health ? ` (${STATE_NO[c.health.state] ?? c.health.state})` : ""}`).join(", ")}.`);
  }
  if (whole.length > 0) lines.push(`Stanset av deg (${deniedCallsNo(whole.map((c) => c.owner_stop!))}): ${whole.map((c) => `${c.display_name} (${ownerStopReason(c.owner_stop!)})`).join(", ")}.`);
  for (const c of ok.filter((c) => c.owner_stop !== undefined && c.owner_stop.scope !== "all")) {
    const stop = c.owner_stop!;
    const still = [
      ...(stop.allowed.length > 0 ? [`fortsatt tillatt: ${stop.allowed.join(", ")}`] : []),
      ...(stop.per_call.length > 0 ? [`avgjøres per kall: ${stop.per_call.join(", ")}`] : []),
      ...(stop.incomplete ? [INCOMPLETE_REVOCATION_NO] : [])
    ].join("; ");
    lines.push(`${stop.scope === "some" ? "Delvis stanset av deg" : "Pause eller tilbakekalling uten at noen handling stoppes helt"}: ${c.display_name} (${ownerStopReason(stop)}; ${still}).`);
  }
  if (missing.length > 0) lines.push(`Ikke satt opp: ${missing.map((c) => c.display_name).join(", ")}.`);
  if (ownerControlsUnreadable) lines.push("Jeg kan ikke lese eierkontrollene akkurat nå, så jeg vet ikke om noen av dem er pauset eller tilbakekalt.");
  return lines.join("\n");
}

export function summarizeSelfDiagnosisNo(d: SelfDiagnosis): string {
  // WP-JX6a: en lokal modell får rådata avkortet, så profil og tilstedeværelse står i oppsummeringen foran. Feltene finnes kun for lokal modell på eierens egne kanaler (transporten avgjør).
  return renderSelfDiagnosisNo(d, { maxFindings: 8, includeLimitations: false, includeContext: true });
}
