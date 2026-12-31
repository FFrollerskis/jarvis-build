import type { Observation } from "./types.ts";

/**
 * JX6-09: kapabilitetspåstand-vakten. ETT sted avgjør om en tilkobling eller modellleverandør kan omtales som virksom, og all tekst selvdiagnosen lager om dem bygges her.
 * Regelen: stanset (kill switch, pause, tilbakekalt), usunn, ikke bygget, uten aktive verktøy eller ikke målbar kapabilitet presenteres ALDRI som virksom. Ren og deterministisk
 * (ingen I/O, ingen klokke): leserne henter faktaene og gir dem hit.
 */

/** Hva en tilkobling faktisk er, i prioritert rekkefølge: eier-stopp går foran helse, og helse som aldri er målt er «untested», aldri «healthy». */
export type ConnectorStanding = "not_built" | "not_configured" | "stopped_revoked" | "stopped_frozen" | "inactive" | "unhealthy" | "untested" | "healthy";

export interface ConnectorFact {
  id: string;
  /** false for planlagte (backlog) tilkoblinger. */
  built: boolean;
  /** Credentials er satt. Sier ingenting om at tilkoblingen virker. */
  configured: boolean;
  /** false når ingen registrert handling finnes for tilkoblingen i denne installasjonen. */
  active: boolean;
  frozen: boolean;
  revoked: boolean;
  health: { state: string } | null;
}

export function connectorStanding(f: ConnectorFact): ConnectorStanding {
  if (!f.built) return "not_built";
  if (!f.configured) return "not_configured";
  if (f.revoked) return "stopped_revoked";
  if (f.frozen) return "stopped_frozen";
  if (!f.active) return "inactive";
  if (f.health === null) return "untested";
  return f.health.state === "healthy" ? "healthy" : "unhealthy";
}

/** Eierkontrollene slik de er lest nå. `null` = kunne ikke leses (da vet vi ikke hva som er stanset). */
export interface ControlSnapshot {
  kill_switch: boolean;
}

const MAX_NAMES = 5;
const nameList = (items: readonly string[]): string =>
  items.length > MAX_NAMES ? `${items.slice(0, MAX_NAMES).join(", ")} (+${items.length - MAX_NAMES} til)` : items.join(", ");

const SOURCE = "ToolGateway.health + OwnerControls";

/** Tilkoblings-observasjonen i selvdiagnosen. */
export function describeConnectors(facts: readonly ConnectorFact[], control: ControlSnapshot | null, observedAt: string): Observation {
  const configured = facts.filter((f) => f.built && f.configured);
  if (control === null) {
    return {
      status: "UNKNOWN", source: SOURCE, observed_at: null,
      detail: `Jeg kan ikke lese eierkontrollene akkurat nå, så jeg vet ikke hvilke av ${configured.length} konfigurerte tilkoblinger som er i bruk.`,
      data: { known: facts.length, configured: configured.length }
    };
  }
  if (control.kill_switch && configured.length > 0) {
    return {
      status: "DEGRADED", source: SOURCE, observed_at: observedAt,
      detail: `Kill switch er PÅ: ingen av de ${configured.length} konfigurerte tilkoblingene brukes.`,
      data: { known: facts.length, configured: configured.length, failing: 0, never_called: 0, stopped: configured.length, inactive: 0 }
    };
  }

  const by = (standing: ConnectorStanding) => configured.filter((f) => connectorStanding(f) === standing);
  const stopped = configured.filter((f) => ["stopped_revoked", "stopped_frozen"].includes(connectorStanding(f)));
  const unhealthy = by("unhealthy");
  const inactive = by("inactive");
  const untested = by("untested");

  const sentences: string[] = [];
  if (stopped.length > 0) {
    const names = stopped.map((f) => `${f.id} (${connectorStanding(f) === "stopped_revoked" ? "nøkkel tilbakekalt" : "pauset av deg"})`);
    sentences.push(`${stopped.length} av ${configured.length} konfigurerte tilkoblinger er stanset av deg og brukes ikke: ${nameList(names)}.`);
  }
  if (unhealthy.length > 0) {
    sentences.push(`${unhealthy.length} av ${configured.length} konfigurerte tilkoblinger er ikke friske sist de ble brukt: ${nameList(unhealthy.map((f) => `${f.id} (${f.health?.state})`))}.`);
  }
  const healthy = stopped.length === 0 && unhealthy.length === 0;
  if (healthy) sentences.push(`${configured.length} konfigurerte tilkoblinger; ${untested.length} er aldri kalt siden oppstart (helse ukjent for dem).`);
  if (inactive.length > 0) sentences.push(`${inactive.length} av ${configured.length} konfigurerte har ingen aktive verktøy i denne installasjonen: ${nameList(inactive.map((f) => f.id))}.`);

  return {
    status: healthy ? "OK" : "DEGRADED", source: SOURCE, observed_at: observedAt, detail: sentences.join(" "),
    data: { known: facts.length, configured: configured.length, failing: unhealthy.length, never_called: untested.length, stopped: stopped.length, inactive: inactive.length }
  };
}

export interface ProviderFact {
  provider: string;
  /** `ProviderHealthState` fra model-gateway (ukjente verdier behandles som ukjent). */
  state: string;
  success: number;
  failures: number;
  avg_latency_ms?: number;
  /** Eier-pause/tilbakekall lest LIVE. `null` = kunne ikke leses. */
  paused: boolean | null;
}

/** Observasjonen for én modellleverandør. «Nåbar» sies kun om en leverandør som nylig har lyktes (`LIVE`) og ikke er stanset. */
export function describeProvider(p: ProviderFact, observedAt: string): Observation {
  const base = {
    source: `ModelGateway.meshStatus:${p.provider}`, observed_at: observedAt,
    data: { state: p.state, success: p.success, failures: p.failures, ...(p.avg_latency_ms !== undefined ? { avg_latency_ms: p.avg_latency_ms } : {}) }
  };
  // WP-H0 (JARVIS-087): eierens pause/tilbakekall er et bevisst valg, ikke en feil - men leverandøren er ikke brukbar, så den vises som svekket (aldri «nåbar»).
  if (p.paused === true) return { ...base, status: "DEGRADED", detail: `Modellen ${p.provider} er pauset av deg (eier-valg) og brukes ikke i ruting.` };
  if (p.state === "NOT_CONFIGURED") return { ...base, status: "OK", detail: `Modellen ${p.provider} er ikke konfigurert (bevisst).` };
  if (p.state === "UNAVAILABLE") return { ...base, status: "DOWN", detail: `Modellen ${p.provider} er utilgjengelig (${p.failures} feil på rad/totalt).` };
  if (p.state === "DEGRADED" || p.state === "RATE_LIMITED") return { ...base, status: "DEGRADED", detail: `Modellen ${p.provider} er ${p.state === "RATE_LIMITED" ? "rate-begrenset" : "svekket"}.` };
  if (p.paused === null) return { ...base, status: "UNKNOWN", observed_at: null, detail: `Jeg kan ikke lese eierens pause og tilbakekall akkurat nå, så jeg vet ikke om modellen ${p.provider} brukes.` };
  if (p.state === "CONFIGURED") return { ...base, status: "OK", detail: `Modellen ${p.provider} er konfigurert, men ikke prøvd siden oppstart (helse ukjent).` };
  if (p.state === "LIVE") return { ...base, status: "OK", detail: `Modellen ${p.provider} er nåbar (${p.state}).` };
  return { ...base, status: "UNKNOWN", observed_at: null, detail: `Modellen ${p.provider} har en tilstand jeg ikke kjenner igjen.` };
}
