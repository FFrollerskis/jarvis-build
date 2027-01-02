import { actionOwnerStop, ownerStopAimed, type ActionStop, type OwnerStopSnapshot, type StopAction } from "@jarvis/tool-gateway";
import type { Observation } from "./types.ts";

/**
 * JX6-09: kapabilitetspåstand-vakten. ETT sted avgjør om en tilkobling eller modellleverandør kan omtales som virksom, og all tekst selvdiagnosen lager om dem bygges her.
 * Regelen: stanset (kill switch, pause, tilbakekalt), usunn, ikke bygget, uten aktive verktøy eller ikke målbar kapabilitet presenteres ALDRI som virksom. «Stanset» betyr det
 * gatewayen faktisk nekter (`actionOwnerStop`), handling for handling, og teksten sier bare det (verktøykall eller kall i modellrutingen nektes) - aldri at ingenting bruker tilkoblingen. Ren og deterministisk
 * (ingen I/O, ingen klokke): leserne henter faktaene og gir dem hit.
 */

/** Det vakten må vite om en tilkobling. Alle felt er påkrevd, så en rå tilkoblingsliste (uten stopp-fakta) kan ikke gis hit. */
export interface ConnectorSource {
  id: string;
  configured: boolean;
  health: { state: string } | null;
  /** false for planlagte (backlog) tilkoblinger. */
  built: boolean;
  /** false når ingen registrert handling finnes for tilkoblingen i denne installasjonen. */
  active: boolean;
  /** Modellleverandører stoppes av ModelGateway (`model:<id>` eller egne nøkler), ikke handling for handling. */
  model_provider: boolean;
  /** Id-er en frys kan rettes mot tilkoblingen med. */
  freeze_targets: readonly string[];
  /** Refs et tilbakekall kan rettes mot tilkoblingen med. */
  revoke_refs: readonly string[];
  /** Delmengde av `revoke_refs` der tilbakekallingssvaret selv sier at ikke hver lesevei stoppes (`IKKE:`-merket). */
  partial_revoke_refs: readonly string[];
  /** Registrerte handlinger som hører til tilkoblingen. Velges referansen per kall, står handlingen én gang per referanse den kan få her, med den referansen. */
  actions: readonly StopAction[];
}

/** Det dommen om eierens stopp trenger: utledet av register og verktøy alene, uten hvelv- eller helselesing. */
export type ConnectorStopFacts = Pick<ConnectorSource, "id" | "model_provider" | "freeze_targets" | "revoke_refs" | "partial_revoke_refs" | "actions">;

/** Hva eierens pause og tilbakekall gjør med én tilkobling. */
export interface ConnectorStop {
  /** `all`: hver handling nektes. `some`: noen nektes, eller tilbakekallet når ikke hver leser. `none`: rettet mot tilkoblingen, men ingen handling er bevist nektet. */
  scope: "all" | "some" | "none";
  frozen: boolean;
  revoked: boolean;
  /** Et tilbakekall som ikke når hver leser (`partial_revoke_refs`) gjelder: da påstås tilkoblingen aldri helt stanset. */
  incomplete: boolean;
  /** Modellleverandør: det som nektes er kall i modellrutingen, ikke verktøykall. */
  model: boolean;
  /** `tool_id.action` gatewayen fortsatt slipper gjennom. */
  allowed: readonly string[];
  /** `tool_id.action` der credential-referansen velges per kall: kan bli nektet, men er aldri bevist stanset. */
  per_call: readonly string[];
}

/** Hva som faktisk nektes for de stansede tilkoblingene i en liste. */
export const deniedCallsNo = (stops: ReadonlyArray<Pick<ConnectorStop, "model">>): string =>
  `${[...(stops.some((s) => !s.model) ? ["verktøykall"] : []), ...(stops.some((s) => s.model) ? ["kall i modellrutingen"] : [])].join(" og ")} nektes`;

/** Merknaden når et tilbakekall ikke når hver leser (samme forbehold som tilbakekallingssvaret). */
export const INCOMPLETE_REVOCATION_NO = "tilbakekallingen når ikke alle lesere";

/** `null` = eieren har ikke rettet noe mot tilkoblingen. Uten registrerte handlinger er det ingenting å stanse (tilkoblingen er uansett uten verktøy). */
export function connectorOwnerStop(source: Omit<ConnectorStopFacts, "id">, snapshot: OwnerStopSnapshot): ConnectorStop | null {
  const aimed = ownerStopAimed(source.freeze_targets, source.revoke_refs, snapshot);
  const incomplete = source.partial_revoke_refs.some((ref) => snapshot.revoked.has(ref));
  if (source.model_provider) {
    return aimed.frozen || aimed.revoked ? { scope: incomplete ? "some" : "all", ...aimed, incomplete, model: true, allowed: [], per_call: [] } : null;
  }
  if (source.actions.length === 0) return null;
  const verdicts = source.actions.map((a) => [`${a.tool_id}.${a.action}`, actionOwnerStop(a, snapshot)] as const);
  const matching = (...wanted: ActionStop[]) => verdicts.filter(([, v]) => wanted.includes(v));
  const keys = (...wanted: ActionStop[]): string[] => [...new Set(matching(...wanted).map(([key]) => key))].sort();
  const stopped = matching("frozen", "revoked").length;
  const perCall = keys("per_call");
  if (stopped === 0 && perCall.length === 0 && !aimed.frozen && !aimed.revoked) return null;
  return {
    scope: stopped === verdicts.length && !incomplete ? "all" : stopped > 0 ? "some" : "none",
    frozen: aimed.frozen || matching("frozen").length > 0,
    revoked: aimed.revoked || matching("revoked").length > 0,
    incomplete,
    model: false,
    allowed: keys(null),
    per_call: perCall
  };
}

/** Hva eieren har gjort, i faste ord. */
export const ownerStopReason = (stop: Pick<ConnectorStop, "frozen" | "revoked">): string =>
  [...(stop.revoked ? ["nøkkel tilbakekalt"] : []), ...(stop.frozen ? ["pauset av deg"] : [])].join(", ");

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
  /** `connectorOwnerStop`; `null` = ingenting er rettet mot tilkoblingen. Delvis stanset (`some`/`none`) endrer ikke standingen, men rapporteres. */
  stop: ConnectorStop | null;
  health: { state: string } | null;
}

export function connectorStanding(f: ConnectorFact): ConnectorStanding {
  if (!f.built) return "not_built";
  if (!f.configured) return "not_configured";
  if (f.stop?.scope === "all") return f.stop.revoked ? "stopped_revoked" : "stopped_frozen";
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

const stillOpen = (stop: ConnectorStop): string =>
  [
    ...(stop.allowed.length > 0 ? [`fortsatt tillatt: ${nameList(stop.allowed)}`] : []),
    ...(stop.per_call.length > 0 ? [`avgjøres per kall: ${nameList(stop.per_call)}`] : []),
    ...(stop.incomplete ? [INCOMPLETE_REVOCATION_NO] : [])
  ].join("; ");

const SOURCE = "ToolGateway.health + OwnerControls";

/**
 * Tilkoblings-observasjonen i selvdiagnosen. `OK` krever minst én målt frisk tilkobling (eller at ingen er konfigurert): kun aldri kalte er `UNKNOWN`, kun verktøyløse er
 * `DEGRADED`, og alt stanset (helt eller delvis) eller usunt er `DEGRADED`.
 */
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
      detail: `Kill switch er PÅ: verktøykall nektes (${configured.length} konfigurerte tilkoblinger).`,
      data: { known: facts.length, configured: configured.length, failing: 0, never_called: 0, stopped: configured.length, partly_stopped: 0, inactive: 0 }
    };
  }

  const by = (standing: ConnectorStanding) => configured.filter((f) => connectorStanding(f) === standing);
  const stopped = configured.filter((f) => f.stop?.scope === "all");
  const partly = configured.filter((f) => f.stop?.scope === "some");
  const ineffective = configured.filter((f) => f.stop?.scope === "none");
  const unhealthy = by("unhealthy");
  const inactive = by("inactive");
  const untested = by("untested");
  const healthy = by("healthy");

  const of = (n: number): string => `${n} av ${configured.length} konfigurerte tilkoblinger`;
  const open = (list: readonly ConnectorFact[]) => nameList(list.map((f) => `${f.id} (${ownerStopReason(f.stop!)}; ${stillOpen(f.stop!)})`));
  const sentences: string[] = [];
  if (stopped.length > 0) sentences.push(`${of(stopped.length)} er stanset av deg (${deniedCallsNo(stopped.map((f) => f.stop!))}): ${nameList(stopped.map((f) => `${f.id} (${ownerStopReason(f.stop!)})`))}.`);
  if (partly.length > 0) sentences.push(`${of(partly.length)} er bare delvis stanset: ${open(partly)}.`);
  if (ineffective.length > 0) sentences.push(`${of(ineffective.length)} har din pause eller tilbakekalling uten at noen handling stoppes helt: ${open(ineffective)}.`);
  if (unhealthy.length > 0) sentences.push(`${of(unhealthy.length)} er ikke friske sist de ble brukt: ${nameList(unhealthy.map((f) => `${f.id} (${f.health?.state})`))}.`);
  const problem = sentences.length > 0;
  if (!problem) {
    // Kun det som er målt eller aldri kalt nevnes her; verktøyløse kan ikke kalles og får sin egen setning.
    const measured = [
      ...(healthy.length > 0 ? [`${healthy.length} målt ${healthy.length === 1 ? "frisk" : "friske"}`] : []),
      ...(untested.length > 0 ? [`${untested.length} aldri kalt siden oppstart (helse ukjent for dem)`] : [])
    ];
    const count = configured.length === 1 ? "1 konfigurert tilkobling" : `${configured.length} konfigurerte tilkoblinger`;
    sentences.push(
      configured.length === 0
        ? "Ingen tilkoblinger er konfigurert."
        : measured.length === 0 ? `${count}, ingen målt friske.` : `${count}: ${measured.join(" og ")}.`
    );
  } else if (untested.length > 0) {
    sentences.push(`${untested.length} av ${configured.length} er aldri kalt siden oppstart (helse ukjent for dem).`);
  }
  if (inactive.length > 0) sentences.push(`${inactive.length} av ${configured.length} konfigurerte har ingen aktive verktøy i denne installasjonen: ${nameList(inactive.map((f) => f.id))}.`);

  const status = problem
    ? "DEGRADED"
    : configured.length === 0 || healthy.length > 0 ? "OK" : inactive.length === configured.length ? "DEGRADED" : "UNKNOWN";
  return {
    status, source: SOURCE, observed_at: status === "UNKNOWN" ? null : observedAt, detail: sentences.join(" "),
    data: {
      known: facts.length, configured: configured.length, failing: unhealthy.length, never_called: untested.length,
      stopped: stopped.length, partly_stopped: partly.length + ineffective.length, inactive: inactive.length
    }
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
