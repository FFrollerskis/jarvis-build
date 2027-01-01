// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { OwnerControls } from "@jarvis/policy";
import { connectorFreezeForms } from "@jarvis/tool-gateway";

/** Frist (ms) for lesingen av frys-tilstanden på disse veiene: svarer ikke lesingen innen fristen, regnes den som en lesefeil (aldri som «ikke frosset»). */
export const CONNECTOR_FREEZE_READ_TIMEOUT_MS = 3_000;

/**
 * Har eieren frosset tilkoblingen? For veiene som kaller en leverandør utenom ToolGateway (finans-sveipene, Telegram-polleren, nødvarselet). Spør alle id-ene en frys av tilkoblingen kan være lagret under
 * (`connectorFreezeForms`). En lesefeil (også en frist som går ut) forplanter seg, så kalleren bestemmer selv om den skal stoppe (sveipene, polleren) eller slippe gjennom (nødvarselet).
 */
export function connectorFrozenCheck(controls: Pick<OwnerControls, "isFrozenDurable">, options: { readTimeoutMs?: number } = {}): (connectorId: string) => Promise<boolean> {
  const timeoutMs = options.readTimeoutMs ?? CONNECTOR_FREEZE_READ_TIMEOUT_MS;
  const read = async (connectorId: string): Promise<boolean> => {
    for (const form of connectorFreezeForms(connectorId)) {
      if (await controls.isFrozenDurable(form)) return true;
    }
    return false;
  };
  return (connectorId) =>
    new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("connector_freeze_read_timeout")), timeoutMs);
      read(connectorId).then(
        (frozen) => { clearTimeout(timer); resolve(frozen); },
        (err: unknown) => { clearTimeout(timer); reject(err); }
      );
    });
}
