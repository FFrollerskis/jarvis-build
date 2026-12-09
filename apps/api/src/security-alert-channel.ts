// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC13a K6 (DV7): ADAPTERNE for den uavhengige varslingskanalen. Kjernen (`modules/core/src/security-events/channel.ts`) eier porten, malen, konfigurasjonskildene og feilvokabularet; her kobles den til de EKSISTERENDE
// leverandøradapterne (CLAUDE.md regel 3, ingen ny leverandør, ingen ny SDK): SMS via `TwilioSmsAdapter` (comms) og Telegram via `TelegramTransport` (tool-gateway). Begge går gjennom den felles `guardedFetch`-veien (URL-sikring, ingen
// redirect på mutasjoner, tidsavbrudd).
//
// UAVHENGIGHET: denne filen rører verken tilkoblingsregisteret, `ToolGateway`, policy-gatewayen, en tenant-credential eller databasen. Mottaker og nøkler kommer fra miljø (og, hvis kalleren gir en, en hemmelighetsleverandør) via
// kjernens konfigurasjonskilder, og leses på nytt ved hver utsendelse. En revokert eller kompromittert org-tilkobling kan derfor ikke slå kanalen ut.
//
// FEIL: hver feil fra leverandørkallet blir en KORT KODE (`ChannelFailureCode`). Feilteksten, URL-en (Telegram har nøkkelen i stien), mottakeren og nøkkelen forlater aldri denne filen. Et utfall som kan ha nådd leverandøren
// (5xx, tidsavbrudd, nullstilt forbindelse, uleselig 2xx) er `transport_outcome_unknown` (utboksen prøver igjen: en dobbel melding er bedre enn ingen).
import { ProviderRejectedError, TwilioSmsAdapter } from "@jarvis/comms";
import {
  ChainedAlertChannelConfigSource, EnvAlertChannelConfigSource, ProviderIndependentAlertChannel, SecretProviderAlertChannelConfigSource, type AlertChannelConfigSource, type AlertTransport, type ChannelFailureCode,
  type IndependentChannelKind
} from "@jarvis/core";
import { InfisicalSecretProvider, TelegramTransport, isIndeterminateTransportError, isProvenPreSendTransportError, runWithCallSignal } from "@jarvis/tool-gateway";

/**
 * Hemmelighetsleverandøren selvtesten bruker som kanalens andre kilde: samme primærkilde som api-prosessen (Infisical, via `INFISICAL_*` i miljøet), uten databasetilgang. Uten `INFISICAL_*` svarer den umiddelbart «finnes ikke» (ingen nettverkskall),
 * og feil gir `null` (fail-closed: kanalen er da `unconfigured`, aldri en stille suksess).
 */
export function createSelfTestSecretProvider(): { get(ref: string): Promise<string | null> } {
  return new InfisicalSecretProvider();
}

/** Feil fra et leverandørkall -> kort, lukket kode. Kaster aldri; leser kun feilens FORM (klasse og faste meldingsprefikser), aldri innholdet videre. */
export function classifyAlertTransportError(err: unknown): ChannelFailureCode {
  let message = "";
  try {
    message = err instanceof Error ? String(err.message) : "";
  } catch {
    message = "";
  }
  // Leverandøren svarte entydig nei (4xx, `ok:false`, 429): ingenting ble sendt.
  if (err instanceof ProviderRejectedError) return "transport_rejected";
  // Utfallet er ukjent (adapterens egen markør): meldingen kan ha gått ut.
  if (message.startsWith("outcome_unknown:")) return "transport_outcome_unknown";
  // Telegram-transportens faste feilkoder: `telegram_error_<http-status>`.
  const telegram = /^telegram_error_(\d{3})$/.exec(message);
  if (telegram !== null) return Number(telegram[1]) >= 500 ? "transport_outcome_unknown" : "transport_rejected";
  if (message === "telegram_chat_id_not_configured") return "channel_config_invalid";
  // Kallet nådde aldri leverandøren (DNS, tilkobling nektet): trygt å prøve igjen.
  if (message.startsWith("comms_provider_unreachable:")) return "transport_unreachable";
  if (isIndeterminateTransportError(err)) return "transport_outcome_unknown";
  if (isProvenPreSendTransportError(err)) return "transport_unreachable";
  return "transport_error";
}

/**
 * Kjører leverandørkallet med avbruddssignalet som AMBIENT kallsignal (`runWithCallSignal`): `guardedFetch` plukker det opp, så et tidsavbrudd i recorderen AVBRYTER selve HTTP-forespørselen (ikke bare «slutter å vente»; ellers kunne en
 * treg leverandør fullføre etter at recorderen har meldt «feilet», og eieren fått en dobbel melding). Uten signal kjører kallet som før.
 */
function withAbortSignal<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
  return signal === undefined ? call() : runWithCallSignal(signal, call);
}

/** Et avbrutt kall er et UKJENT utfall (forespørselen kan ha nådd leverandøren før avbruddet): aldri en vanlig feil. */
const failureCode = (err: unknown, signal: AbortSignal | undefined): ChannelFailureCode => (signal?.aborted === true ? "transport_outcome_unknown" : classifyAlertTransportError(err));

/** SMS over `TwilioSmsAdapter`. `From` er avsendernummeret og kontoen er Twilio-konto-ID-en fra konfigurasjonen; hvert kall får sin egen adapter (ingen delt tilstand, kontoen leses fra forespørselen). */
export function createSmsAlertTransport(): AlertTransport {
  return {
    async send(request, credential, options) {
      if (request.sender === null || request.account === null) return { ok: false, code: "channel_config_invalid" };
      const account = request.account;
      try {
        const adapter = new TwilioSmsAdapter(() => Promise.resolve(account));
        await withAbortSignal(options?.signal, () => adapter.send({ account_ref: request.sender as string, recipient: request.recipient, text: request.text, template: null, media: null, thread_ref: null }, credential));
        return { ok: true };
      } catch (err) {
        return { ok: false, code: failureCode(err, options?.signal) };
      }
    }
  };
}

/** Telegram over `TelegramTransport` (`notify`). Mottakeren er chat-ID-en fra konfigurasjonen, ikke `JARVIS_TELEGRAM_CHAT_ID` (den kanalen er en annen og tilhører samtaleflaten). */
export function createTelegramAlertTransport(): AlertTransport {
  return {
    async send(request, credential, options) {
      try {
        const recipient = request.recipient;
        await withAbortSignal(options?.signal, () => new TelegramTransport(() => Promise.resolve(recipient)).invoke("notify", { message: request.text }, credential));
        return { ok: true };
      } catch (err) {
        return { ok: false, code: failureCode(err, options?.signal) };
      }
    }
  };
}

export interface SecurityAlertChannelOptions {
  /** Prosessmiljøet (`process.env`); første kilde. */
  env: Readonly<Record<string, string | undefined>>;
  /** Valgfri hemmelighetsleverandør (`get(ref)`); andre kilde, brukt kun når miljøet ikke har noen kanal. */
  secretProvider?: { get(ref: string): Promise<string | null | undefined> };
  now?: () => number;
  /** Kun for tester: egne transporter (ellers de ekte over de eksisterende adapterne). */
  transports?: Partial<Record<IndependentChannelKind, AlertTransport>>;
}

/** Setter sammen kanalen: kilder (miljø først, så hemmelighetsleverandør) og transporter (SMS og Telegram). Ingen databasetilgang, ingen tilkoblingsregistre. */
export function createSecurityAlertChannel(options: SecurityAlertChannelOptions): ProviderIndependentAlertChannel {
  const sources: AlertChannelConfigSource[] = [new EnvAlertChannelConfigSource(options.env)];
  if (options.secretProvider !== undefined) sources.push(new SecretProviderAlertChannelConfigSource(options.secretProvider));
  return new ProviderIndependentAlertChannel({
    source: new ChainedAlertChannelConfigSource(sources),
    transports: options.transports ?? { sms: createSmsAlertTransport(), telegram: createTelegramAlertTransport() },
    ...(options.now === undefined ? {} : { now: options.now })
  });
}
