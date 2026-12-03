import type { SecurityActor, SecurityAlertReasonCode } from "@jarvis/contracts";

/**
 * WP-MC13a fiks-runde 1 (review B MEDIUM-1, A-L2): AUTORITET for å anerkjenne og løse et varsel. Å anerkjenne eller løse er å dempe et sikkerhetsvarsel, og regel 7 sier at ingenting utenfra (en modell, en tjeneste, et verktøy) kan undertrykke det.
 * Porten er derfor FAIL-CLOSED: uten en konfigurert autoritet (standard `DENY_ALL_SECURITY_ALERT_TRIAGE_AUTHORITY`) nektes alt. Tre lag, hvert for seg tilstrekkelig til å stoppe en tjeneste:
 *  1. aktøren er en PERSON (`actor.kind === "person"`): en `service`- eller `system`-aktør kan aldri anerkjenne eller løse (recorderen, `alerts.ts` og en CHECK i databasen sier det samme);
 *  2. autoriteten verifiserer et EIERBEVIS (`proof`; samme mønster som klasse D-godkjenning og `ownerStepUpDenial`: en signert enhetsøkt fra en eierkanal) og svarer med personen beviset tilhører;
 *  3. recorderen krever at den verifiserte personen ER aktøren (`person_ref === actor.ref`): en autoritet kan ikke godkjenne en annen persons navn.
 * Produsenten av beviset kobles i hook-pakken (runbook §10); kjernen kjenner ingen sesjon, kanal eller leverandør, og beviset er ugjennomsiktig for den. En autoritet som kaster er en nekt.
 */
export type SecurityAlertTriageOperation = "acknowledge" | "resolve";

export interface SecurityAlertTriageRequest {
  operation: SecurityAlertTriageOperation;
  tenant_id: string;
  alert_id: string;
  actor: SecurityActor;
  reason: SecurityAlertReasonCode;
  /** Beviset kalleren oppgir (eierens verifiserte sesjon/godkjenning). Ugjennomsiktig for kjernen: autoriteten verifiserer det mot tenanten. */
  proof: unknown;
}

export type SecurityAlertTriageDecision = { allow: true; /** Personen beviset er verifisert for; må være lik `actor.ref`. */ person_ref: string } | { allow: false; code?: string };

export interface SecurityAlertTriageAuthority {
  authorize(request: SecurityAlertTriageRequest): Promise<SecurityAlertTriageDecision> | SecurityAlertTriageDecision;
}

/** Standard: nekt alt (ingen autoritet er koblet før hook-pakken gir en). */
export const DENY_ALL_SECURITY_ALERT_TRIAGE_AUTHORITY: SecurityAlertTriageAuthority = Object.freeze({
  authorize: (): SecurityAlertTriageDecision => ({ allow: false, code: "no_authority_configured" })
});
