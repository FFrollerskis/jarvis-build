// WP-MC13a (HF3 MC-13 del a): Security Event Plane som bibliotek og lager. DORMANT bak JARVIS_MC_SECEVENTS (eksakt `true`); ingen produsent-hooks i denne pakken (oppfølger-WP, docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md).
//
// BARRELEN ER BEVISST SMAL: de RÅ skrivefunksjonene (`insertSecurityEvent`, `upsertSecurityAlert`, `acknowledgeSecurityAlert`, `resolveSecurityAlert`, `claimSecurityAlertDelivery`, `markSecurityAlertNotified`, `markSecurityAlertNotifyFailed`,
// `deferSecurityAlertDelivery`, `abandonStaleSecurityAlerts`) eksporteres IKKE (review B MEDIUM-1: «ingen LLM kan undertrykke» gjelder ikke hvis hvilken som helst modul kan importere en rå skriving). Utenfor mappen finnes kun typer,
// `SecurityEventRecorder` (som er den eneste skriveveien, med autoritet, binding og leveringsmodell), rene funksjoner og lesefunksjoner. Kallsted-vakten i `wpmc13a-structure-guard` sørger for at kun `recorder.ts` importerer skrivefunksjonene.
export * from "./rules.ts";
export * from "./flood.ts";
export * from "./delivery.ts";
export * from "./triage.ts";
export * from "./alert-sink.ts";
export * from "./recorder.ts";
export * from "./rate-limit.ts";
export * from "./channel.ts";
export {
  SecurityEventRejectedError, SecurityEventStoreError, asSecurityStoreError, assertNoSecrets, assertNoSecretsInComposedKey, loadRecentSecurityEventActions, loadSecurityEventById, loadSecurityEventCorrelation, loadSecurityEventWindow,
  loadUnknownActionEvents, sameSecurityEventContent,
  type SecurityEventRejectCode, type StoredSecurityEvent
} from "./store.ts";
export {
  SecurityAlertTransitionError, findSecurityAlertsByDedupeKeys, getSecurityAlert, listDeliverableSecurityAlerts, listSecurityAlerts, listStalledSecurityAlerts, storedAlertScope, toSecurityAlert,
  type AlertUpsertOptions, type AlertUpsertOutcome, type DeliveryClaimLimits, type SecurityAlertTransitionCode, type StalledAlertGroup, type StoredSecurityAlert
} from "./alerts.ts";
