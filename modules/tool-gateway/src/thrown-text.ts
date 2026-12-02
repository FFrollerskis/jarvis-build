import { clipRedacted } from "@jarvis/core";

/**
 * WP-HARD1 (GWERR, AUTH2a DEFERRED punkt 2): TOTAL feiltekst for en kastet verdi.
 *
 * Før kastet hvert `catch (err) { … (err as Error).message … }` i `ToolGateway` selv hvis `err` ikke var en feil: en transport som kaster en streng, `null`, `undefined`, et tall, et objekt uten `message`, et objekt med en kastende
 * getter/Proxy gav et `TypeError` INNE I catch-grenen, så `execute()` ble AVVIST (ikke `tool_failed:…`), ledger-raden ble stående `reserved` og ingen revisjonsrad ble skrevet. Her er ÉN hjelper som aldri kaster:
 *  - `thrownMessage(err)`: den RÅ meldingsteksten (ukuttet, uskannet, som `(err as Error).message` var) når verdien er et objekt med en `message` av typen streng (`Error`, undertyper, `DOMException`, en vanlig `{ message }`); ellers den FASTE koden `non_error_thrown`.
 *    En kastet STRENG er ikke en melding fra en feil: teksten bæres ALDRI videre (den kunne sitere en hemmelighet uten at noen har skannet den); kun koden.
 *  - `errorText(err, max)`: `clipRedacted(thrownMessage(err), max)` (skann FØRST, kutt etterpå), også total. Brukes overalt der teksten går til logg, helse, revisjon eller årsakskode.
 *  - `settle(fn, fallback)`: kjører en klassifiserer (`isPolicyDenied`, `isIndeterminateTransportError`, `transportErrorKind` …) som også kan kaste på en eksotisk verdi (Proxy med kastende felle, `instanceof` mot en Proxy), og gir `fallback` i stedet.
 * Atferd for en `Error` er IDENTISK med før (`thrownMessage` = `err.message`) med ÉN presisering: NUL-tegn (U+0000) fjernes (Postgres avviser dem, og en NUL i leverandørens feiltekst felte tidligere revisjonsraden); kun verdier som tidligere kastet inne i catch-grenen har ellers fått en ny, definert oppførsel.
 */
export const NON_ERROR_THROWN = "non_error_thrown";

export function thrownMessage(err: unknown): string {
  try {
    if (typeof err === "object" && err !== null) {
      const message = (err as { message?: unknown }).message;
      // NUL (U+0000) fjernes (ikke byttes mot et skilletegn): Postgres avviser NUL i tekst/JSONB, så en leverandørtekst med NUL felte både revisjonsraden og ledger-ferdigstillingen (review B, L4). Fjerning, ikke
      // erstatning, slik at et token med innsatt NUL blir sammenhengende igjen og gjenkjennes av skanneren i `errorText`/`clipRedacted`.
      if (typeof message === "string") return message.includes("\u0000") ? message.split("\u0000").join("") : message;
    }
  } catch {
    // en kastende getter / en Proxy-felle: verdien har ingen lesbar melding
  }
  return NON_ERROR_THROWN;
}

export function errorText(err: unknown, max: number): string {
  try {
    return clipRedacted(thrownMessage(err), max);
  } catch {
    return NON_ERROR_THROWN;
  }
}

export function settle<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
