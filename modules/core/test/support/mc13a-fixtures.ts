import { SECURITY_ALERT_CHANNEL_ENV, type AlertTransport, type AlertTransportRequest, type ChannelFailureCode } from "@jarvis/core";

/**
 * WP-MC13a: verdier til kanaltestene, BYGGET VED KJØRING av deler (repoet er offentlig: ingen tallstreng som ligner et telefonnummer, ingen nøkkel-lignende literal står i kildefilene). Formene er gyldige for validatorene
 * (E.164, konto-id, nøkkel), men verdiene er syntetiske og tilhører ingen: mottaker og avsender er `+`, landkode og gjentatte siffer, kontoen og nøkkelen er bygget av tegnrekker.
 */
const digits = (lead: string, fill: string, n: number): string => ["+", lead, fill.repeat(n)].join("");

/** Syntetisk mottaker (gyldig E.164-form). `variant` gir ulike verdier når en test trenger to forskjellige. */
export const syntheticRecipient = (variant: 1 | 2 | 3 = 1): string => digits("1", String(4 + variant), 9);
/** Syntetisk avsender (gyldig E.164-form). */
export const syntheticSender = (): string => digits("1", "7", 9);
/** Syntetisk konto-id (gyldig: 10-64 alfanumeriske tegn). */
export const syntheticAccount = (): string => ["AC", "a1".repeat(16)].join("");
/** Syntetisk SMS-nøkkel (gyldig Twilio-form: 20-64 alfanumeriske tegn). */
export const syntheticCredential = (): string => ["fixture", "Credential", "Q9x1y2z3"].join("");
/** Syntetisk Telegram-nøkkel (gyldig form: bot-id, kolon, 20-100 URL-trygge tegn). */
export const syntheticTelegramCredential = (): string => ["12345", ":", "fixture-token-", "a1b2c3d4e5f6"].join("");

const NAMES = SECURITY_ALERT_CHANNEL_ENV;
/** Fullt SMS-miljø med syntetiske verdier. */
export const smsEnv = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  [NAMES.kind]: "sms",
  [NAMES.recipient]: syntheticRecipient(),
  [NAMES.sender]: syntheticSender(),
  [NAMES.account]: syntheticAccount(),
  [NAMES.credential]: syntheticCredential(),
  ...over
});

/** Transport uten nettverk: husker det som ble «sendt» (forespørsel, nøkkel og signal) og svarer fra en kø (standard ok). */
export class FakeTransport implements AlertTransport {
  sent: AlertTransportRequest[] = [];
  credentials: string[] = [];
  signals: Array<AbortSignal | undefined> = [];
  next: Array<{ ok: true } | { ok: false; code: ChannelFailureCode }> = [];
  async send(request: AlertTransportRequest, credential: string, options?: { signal?: AbortSignal }): Promise<{ ok: true } | { ok: false; code: ChannelFailureCode }> {
    this.sent.push(request);
    this.credentials.push(credential);
    this.signals.push(options?.signal);
    return this.next.shift() ?? { ok: true };
  }
}
