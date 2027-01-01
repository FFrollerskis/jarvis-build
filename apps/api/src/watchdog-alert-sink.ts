import type { OwnerControls } from "@jarvis/policy";
import { TelegramTransport, revocationAwareSecrets, type RevocationReader, type SecretProvider } from "@jarvis/tool-gateway";
import { WatchdogEmergencyAlertSink, type EmergencyAlertTransport } from "@jarvis/watchdog";
import { connectorFrozenCheck } from "./connector-freeze.ts";

/**
 * WP-SECFIX3: nødvarselets EGEN leser. Watchdog-sinken (D-181/D-184) finnes for én hendelse: databasen er nede og noen må varsles. Den revokasjonsbevisste leseren som resten av worker bruker leser tilbakekallingen fra
 * `owner_control_state`, og er fail-closed: nede database gir `null`, og sinken kastet `watchdog_alert_credential_unavailable`. Akkurat når `databaseCheck` fant utfallet kunne altså varselet ikke sendes.
 *
 * Denne fabrikken bygger derfor sinken med en EGEN innpakning med `failOpenOnError: true`, og det er det ENESTE stedet i koden som setter flagget (festet av `wpsecfix3-watchdog-alert.test.ts`):
 *  - en POSITIV tilbakekalling stopper fortsatt varselet: tilbakekalles `JARVIS_TELEGRAM_TOKEN` (eller `JARVIS_TELEGRAM_CHAT_ID`, samme connector-gruppe) tier nødvarselet, som før;
 *  - en FEIL i selve lesingen (databasen nede) gir verdien, og feilen logges uten feiltekst (`watchdog_alert_revocation_check_failed`: kun ref og om leseren åpnet).
 * Eierens FRYS av telegram-tilkoblingen følger samme regel: en positiv frys stopper varselet, en feil i lesingen av den gjør det ikke (`watchdog_alert_freeze_check_failed`).
 * Mottakeren (chat-id) slås opp gjennom DEN SAMME åpne leseren, i en egen `TelegramTransport`. Den delte transporten til det ordinære `telegram.notify`-verktøyet slår opp chat-id gjennom den fail-closed leseren, og med nede database
 * ville sinken fått token men ingen mottaker (`telegram_chat_id_not_configured`).
 */
export function createWatchdogAlertSink(deps: {
  /** Kilden leseren bygges rundt: SAMME kjede som verktøyleseren, FØR den revokasjonsbevisste innpakningen. */
  source: SecretProvider;
  controls: RevocationReader & Pick<OwnerControls, "isFrozenDurable">;
  /** Linjer med faste felt (aldri feiltekst). Standard: `console.warn`. */
  log?: (line: string) => void;
}): WatchdogEmergencyAlertSink {
  const log = deps.log ?? ((line: string): void => console.warn(line));
  const secrets = revocationAwareSecrets(deps.source, deps.controls, {
    failOpenOnError: true,
    onCheckError: ({ ref, failedOpen }) => log(JSON.stringify({ msg: "watchdog_alert_revocation_check_failed", ref, failed_open: failedOpen }))
  });
  const telegram = new TelegramTransport(() => secrets.get("JARVIS_TELEGRAM_CHAT_ID"));
  const frozen = connectorFrozenCheck(deps.controls);
  const transport: EmergencyAlertTransport = {
    async invoke(action, parameters, credential) {
      let stopped = false;
      try {
        stopped = await frozen("telegram");
      } catch {
        log(JSON.stringify({ msg: "watchdog_alert_freeze_check_failed", ref: "telegram", failed_open: true }));
      }
      if (stopped) throw new Error("watchdog_alert_connector_frozen");
      return telegram.invoke(action, parameters, credential);
    }
  };
  return new WatchdogEmergencyAlertSink(transport, secrets);
}
