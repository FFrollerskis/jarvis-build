import { TelegramTransport, revocationAwareSecrets, type RevocationReader, type SecretProvider } from "@jarvis/tool-gateway";
import { WatchdogEmergencyAlertSink } from "@jarvis/watchdog";

/**
 * WP-SECFIX3 fix1 (F2): nødvarselets EGEN leser. Watchdog-sinken (D-181/D-184) finnes for én hendelse: databasen er nede og noen må varsles. Den revokasjonsbevisste leseren som resten av worker bruker leser tilbakekallingen fra
 * `owner_control_state`, og er fail-closed: nede database gir `null`, og sinken kastet `watchdog_alert_credential_unavailable`. Akkurat når `databaseCheck` fant utfallet kunne altså varselet ikke sendes.
 *
 * Denne fabrikken bygger derfor sinken med en EGEN innpakning med `failOpenOnError: true`, og det er det ENESTE stedet i koden som setter flagget (festet av `wpsecfix3-watchdog-alert.test.ts`):
 *  - en POSITIV tilbakekalling stopper fortsatt varselet: tilbakekalles `JARVIS_TELEGRAM_TOKEN` (eller `JARVIS_TELEGRAM_CHAT_ID`, samme connector-gruppe) tier nødvarselet, som før;
 *  - en FEIL i selve lesingen (databasen nede) gir verdien, og feilen logges uten feiltekst (`watchdog_alert_revocation_check_failed`: kun ref og om leseren åpnet).
 * Mottakeren (chat-id) slås opp gjennom DEN SAMME åpne leseren, i en egen `TelegramTransport`. Den delte transporten til det ordinære `telegram.notify`-verktøyet slår opp chat-id gjennom den fail-closed leseren, og med nede database
 * ville sinken fått token men ingen mottaker (`telegram_chat_id_not_configured`).
 */
export function createWatchdogAlertSink(deps: {
  /** Kilden leseren bygges rundt: SAMME kjede som verktøyleseren, FØR den revokasjonsbevisste innpakningen. */
  source: SecretProvider;
  controls: RevocationReader;
  /** Linjer med faste felt (aldri feiltekst). Standard: `console.warn`. */
  log?: (line: string) => void;
}): WatchdogEmergencyAlertSink {
  const log = deps.log ?? ((line: string): void => console.warn(line));
  const secrets = revocationAwareSecrets(deps.source, deps.controls, {
    failOpenOnError: true,
    onCheckError: ({ ref, failedOpen }) => log(JSON.stringify({ msg: "watchdog_alert_revocation_check_failed", ref, failed_open: failedOpen }))
  });
  const transport = new TelegramTransport(() => secrets.get("JARVIS_TELEGRAM_CHAT_ID"));
  return new WatchdogEmergencyAlertSink(transport, secrets);
}
