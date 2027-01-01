// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { ControlStateReadBound, OwnerControls } from "@jarvis/policy";
import { connectorFreezeForms } from "@jarvis/tool-gateway";

/** Frist (ms) for lesingen av frys-tilstanden på disse veiene: svarer ikke lesingen innen fristen, regnes den som en lesefeil (aldri som «ikke frosset»). */
export const CONNECTOR_FREEZE_READ_TIMEOUT_MS = 3_000;
/** Databasen avbryter selv spørringen etter dette (ms, `statement_timeout`/`lock_timeout`), så en hengende lesing ikke holder på en forbindelse. */
export const CONNECTOR_FREEZE_SERVER_TIMEOUT_MS = 2_000;

interface Waiter {
  resolve: (frozen: boolean) => void;
  reject: (err: unknown) => void;
}
/** Én utestående lesing for en tilkobling: `running` får svaret fra den; `later` spurte mens den pågikk og får svaret fra den neste. */
interface Flight {
  running: Set<Waiter>;
  later: Set<Waiter>;
}

const timedOut = (): Error => new Error("connector_freeze_read_timeout");

/**
 * Har eieren frosset tilkoblingen? For veiene som kaller en leverandør utenom ToolGateway (finans-sveipene, Telegram-polleren, nødvarselet). Spør alle id-ene en frys av tilkoblingen kan være lagret under
 * (`connectorFreezeForms`). En lesefeil (også en frist som går ut) forplanter seg, så kalleren bestemmer selv om den skal stoppe (sveipene, polleren) eller slippe gjennom (nødvarselet).
 *
 * Lesingen er avgrenset som for nødbremsen (`kill-switch-brake.ts`): den avbrytes ved fristen og databasen gir selv opp etter `CONNECTOR_FREEZE_SERVER_TIMEOUT_MS`, det er høyst én utestående lesing per
 * tilkobling uansett hvor mange som spør, og et kall får aldri svaret fra en lesing som startet før det ble gjort.
 */
export function connectorFrozenCheck(controls: Pick<OwnerControls, "isFrozenDurable">, options: { readTimeoutMs?: number } = {}): (connectorId: string) => Promise<boolean> {
  const timeoutMs = options.readTimeoutMs ?? CONNECTOR_FREEZE_READ_TIMEOUT_MS;
  const serverTimeoutMs = Math.min(CONNECTOR_FREEZE_SERVER_TIMEOUT_MS, timeoutMs);
  const flights = new Map<string, Flight>();

  const read = async (connectorId: string, bound: ControlStateReadBound): Promise<boolean> => {
    for (const form of connectorFreezeForms(connectorId)) {
      if (await controls.isFrozenDurable(form, bound)) return true;
    }
    return false;
  };

  const issue = (connectorId: string, flight: Flight): void => {
    const controller = new AbortController();
    let settled = false;
    const settle = (finish: (waiter: Waiter) => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(expiry);
      for (const waiter of flight.running) finish(waiter);
      flight.running = flight.later;
      flight.later = new Set();
      if (flight.running.size > 0) issue(connectorId, flight);
      else flights.delete(connectorId);
    };
    const expiry = setTimeout(() => {
      controller.abort();
      settle((waiter) => waiter.reject(timedOut()));
    }, timeoutMs);
    expiry.unref?.();
    read(connectorId, { signal: controller.signal, serverTimeoutMs }).then(
      (frozen) => settle((waiter) => waiter.resolve(frozen)),
      (err: unknown) => settle((waiter) => waiter.reject(err))
    );
  };

  return (connectorId) =>
    new Promise<boolean>((resolve, reject) => {
      const current = flights.get(connectorId);
      const flight = current ?? { running: new Set<Waiter>(), later: new Set<Waiter>() };
      const waiter: Waiter = {
        resolve: (frozen) => { clearTimeout(deadline); resolve(frozen); },
        reject: (err) => { clearTimeout(deadline); reject(err); }
      };
      // Hver kaller har sin egen frist, regnet fra kallet (også mens en tidligere lesing pågår).
      const deadline = setTimeout(() => {
        flight.running.delete(waiter);
        flight.later.delete(waiter);
        reject(timedOut());
      }, timeoutMs);
      deadline.unref?.();
      if (current === undefined) {
        flight.running.add(waiter);
        flights.set(connectorId, flight);
        issue(connectorId, flight);
      } else flight.later.add(waiter);
    });
}
