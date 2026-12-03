import type { MinimumResponseIntent, SecurityEventScope, SecurityRisk, SecurityRuleId } from "@jarvis/contracts";

/**
 * WP-MC13a K5: AlertSink-PORTEN. Recorderen leverer et varsel hit ETTER at hendelsen og varselet er committet (aldri før: en melding om noe som ikke ble lagret er en løgn, og en lagret hendelse uten melding er en feil som utboks-sporet
 * (`notified_at`/`notify_attempts` på varselet, med lease og pause) fanger opp og prøver på nytt). Porten har ingen leverandør i signaturen: det er en liten, fast melding som en kanal (K6) kan gjøre om til tekst.
 *
 * KONTRAKT: `deliver` KASTER ALDRI (en kastet feil regnes som `delivery_threw`), og en feil er en KORT KODE (`^[a-z][a-z0-9_]{1,60}$`), aldri leverandørtekst, mottaker, innhold eller URL.
 * `delivery_rate_limited` (timebudsjettet) er en UTSETTELSE, ikke en feil: recorderen teller den ikke som et forsøk og prøver igjen ved neste sveip.
 * `options.signal` avbrytes når recorderen gir opp å vente (tidsgrensen for en innebygd sending): en sink MÅ gi signalet videre til selve leveransen (og sende ingenting hvis det allerede er avbrutt), så et tidsavbrudd avbryter kallet
 * og ikke bare slutter å vente (ellers en dobbel sending når en treg leverandør svarer for sent).
 */
export interface SecurityAlertNotification {
  alert_id: string;
  scope: SecurityEventScope;
  /** Den lukkede regel-ID-en («type» i meldingen). */
  rule_id: SecurityRuleId;
  severity: SecurityRisk;
  /** Intensjonene varselet bærer (sinken ser at det finnes en `notify_*`; resten er instrukser til forbrukeren, ikke meldingsinnhold). */
  intents: readonly MinimumResponseIntent[];
  /** Korrelasjons-id-en til hendelsen som utløste varselet (null hvis varselet ikke har en lagret hendelse). Er en lukket referanse (regex-låst), aldri tekst. */
  correlation_id: string | null;
  /** Slutten av varselets vindu (ISO, UTC, ms): «tid» i meldingen. */
  occurred_at: string;
}

export type AlertDeliveryResult = { ok: true } | { ok: false; code: string };

export interface AlertDeliveryOptions {
  signal?: AbortSignal;
}

export interface AlertSink {
  deliver(notification: SecurityAlertNotification, options?: AlertDeliveryOptions): Promise<AlertDeliveryResult>;
}
