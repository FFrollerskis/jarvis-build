// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { Outcome, ToolFacts } from "./types.ts";

/**
 * Utfallet følger VERIFISERT bevis (HF6 kap. 5): «utført» er ikke det samme som «virket». Evidensradene selv eies av ev.outcome-ledger (EV-11, D-547); her står kun en lukket tilstand og grunnlaget for den.
 *
 * Verktøy: SUCCESS kun når eieren har avklart raden, registeret faktisk håndhever en etterbetingelse (klasse D), eller handlingen er en ren lesing (klasse A). Alt annet «succeeded» er UNKNOWN: gatewayen
 * skriver `succeeded` også når ingenting ble etterprøvd. En reservert, ubekreftet eller ukjent rad er UNKNOWN. En jobb som melder «ferdig» har ikke bevist noe.
 */
export function toolOutcome(row: { readonly status: string; readonly resolved: boolean }, tool: ToolFacts | undefined): Outcome {
  if (row.status === "succeeded") {
    if (row.resolved) return { status: "SUCCESS", basis: "owner_resolved" };
    if (tool?.verified_on_success === true) return { status: "SUCCESS", basis: "postcondition" };
    if (tool?.action_class === "A" && tool.effect === "read") return { status: "SUCCESS", basis: "read_completed" };
    return { status: "UNKNOWN", basis: "unverified" };
  }
  if (row.status === "failed") return { status: "FAILED", basis: row.resolved ? "owner_resolved" : "reported_failure" };
  if (row.status === "reserved") return { status: "UNKNOWN", basis: "not_terminal" };
  return { status: "UNKNOWN", basis: "unverified" };
}

/** Kun avsluttede jobber vurderes; `undefined` = ikke avsluttet. */
export function taskOutcome(status: string): Outcome | undefined {
  if (status === "completed") return { status: "UNKNOWN", basis: "self_reported" };
  if (status === "failed") return { status: "FAILED", basis: "reported_failure" };
  if (status === "cancelled") return { status: "UNKNOWN", basis: "cancelled" };
  return undefined;
}

/** En vurdering uten handling har ikke noe utfall å bevise. */
export const SITUATION_OUTCOME: Outcome = Object.freeze({ status: "UNKNOWN", basis: "no_evidence" });
