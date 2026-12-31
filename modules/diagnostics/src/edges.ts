import { EDGE_REF_FORMAT, isSafeRef, type EdgeBasis, type EdgeTargetKind, type EdgeTruth, type IncidentEdgeKind } from "@jarvis/contracts";

/**
 * WP-DX3a (HF6 DX-3): rene kantutledninger. En kant er en PEKER mellom en hendelse og noe annet Jarvis allerede har registrert - aldri et bevis på årsak: alle er `PROVISIONAL`
 * (ingen ny vei til VERIFIED). `causal_parent`/`triggered_by` utledes ikke (krever årsaks-id-er fra hendelsestransporten, DX-1b).
 */
export interface EdgeDraft {
  from_incident_id: string;
  kind: IncidentEdgeKind;
  to_kind: EdgeTargetKind;
  to_ref: string;
  to_incident_id: string | null;
  basis: EdgeBasis;
  truth: EdgeTruth;
}

/** En referanse som ikke består lengde-/formatgrensen gir INGEN kant (aldri en avkortet eller omskrevet referanse). */
function edge(from: string, kind: IncidentEdgeKind, to_kind: EdgeTargetKind, to_ref: string, basis: EdgeBasis): EdgeDraft | null {
  if (!isSafeRef(to_ref, EDGE_REF_FORMAT)) return null;
  if (to_kind === "incident" && to_ref === from) return null;
  return { from_incident_id: from, kind, to_kind, to_ref, to_incident_id: to_kind === "incident" ? to_ref : null, basis, truth: "PROVISIONAL" };
}

/** Utrullingen som var nyest da hendelsen først ble observert (tidsnærhet = korrelasjon). */
export function deployedAfter(incidentId: string, deploymentId: string | null): EdgeDraft | null {
  return deploymentId === null ? null : edge(incidentId, "deployed_after", "deployment", deploymentId, "time_window_correlation");
}

/** Avhengighetstrekket i avtrykket (tilkoblings- eller leverandør-id, ikke en programindeks-komponent). */
export function dependsOn(incidentId: string, dependency: string | null): EdgeDraft | null {
  return dependency === null ? null : edge(incidentId, "depends_on", "component", dependency, "same_dependency");
}

/** En reparasjonsoppgave er koblet til hendelsen. Koblingen er ikke et bevis på at den virket. */
export function repairedBy(incidentId: string, taskId: string): EdgeDraft | null {
  return edge(incidentId, "repaired_by", "repair_task", taskId, "fk_reference");
}

/** Et gjenopprettingsforsøk registrert på hendelsen gjaldt denne kjøringen. */
export function retryOf(incidentId: string, executionId: string): EdgeDraft | null {
  return edge(incidentId, "retry_of", "infra_execution", executionId, "fk_reference");
}

/** Forrige (løste) hendelse med samme avtrykk kom igjen som `currentIncidentId`: kanten går FRA den forrige. */
export function recurredAs(previousIncidentId: string, currentIncidentId: string): EdgeDraft | null {
  return edge(previousIncidentId, "recurred_as", "incident", currentIncidentId, "same_fingerprint");
}
