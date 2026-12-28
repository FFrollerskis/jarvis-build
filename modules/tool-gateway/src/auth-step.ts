import { currentCallSignal, throwIfAborted } from "./call-signal.ts";
import { currentEffectFrame, runAsAuthentication } from "./nested-outcome.ts";
import { withNoMutationEffect } from "./transport-errors.ts";

/** Gatewayens årsakskode når fristen gikk ut i et innloggingssteg før noe var sendt: en vanlig feil (ikke utført), aldri «ukjent». */
export const LOGIN_TIMEOUT_REASON = "login_timeout";

/**
 * WP-SECFIX32: alt et leverandørkall gjør FØR det kan endre noe hos leverandøren: hente eller fornye et access-token, logge inn, lese en legitimasjon.
 *  - En feil her er aldri et ukjent utfall: den merkes som `withoutMutationEffect` (med mindre noe allerede er sendt i samme kall).
 *  - Går gatewayens frist ut mens kallet står her og ingenting er sendt, merkes rammen `timedOutAuthenticating`. Steget returnerer da aldri (heller ikke om token kommer senere), så kallet kan ikke gå videre og sende.
 * Med `JARVIS_TOOL_CALL_ABORT=off` finnes intet kallsignal: kallet fortsetter etter fristen, og utfallet er ukjent som før.
 */
export async function authenticationStep<T>(run: () => Promise<T>): Promise<T> {
  const frame = currentEffectFrame();
  const signal = currentCallSignal();
  // Avbruddet skjer synkront i gatewayens tidsfrist-timer, så merket er satt før gatewayen klassifiserer feilen.
  const onAbort = (): void => {
    if (frame !== undefined && frame.effectPossible !== true) frame.timedOutAuthenticating = true;
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const value = await runAsAuthentication(run);
    throwIfAborted(signal);
    return value;
  } catch (err) {
    // Merket settes på en EGEN kopi: feilen kan deles med kall som venter på samme henting og allerede har sendt noe.
    throw frame?.effectPossible === true ? err : withNoMutationEffect(err);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
