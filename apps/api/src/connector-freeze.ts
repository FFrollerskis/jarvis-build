// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { OwnerControls } from "@jarvis/policy";
import { connectorFreezeForms } from "@jarvis/tool-gateway";

/**
 * Har eieren frosset tilkoblingen? For veiene som kaller en leverandør utenom ToolGateway (finans-sveipene, Telegram-polleren, nødvarselet). Spør alle id-ene en frys av tilkoblingen kan være lagret under
 * (`connectorFreezeForms`). En lesefeil forplanter seg, så kalleren bestemmer selv om den skal stoppe (sveipene, polleren) eller slippe gjennom (nødvarselet).
 */
export function connectorFrozenCheck(controls: Pick<OwnerControls, "isFrozenDurable">): (connectorId: string) => Promise<boolean> {
  return async (connectorId) => {
    for (const form of connectorFreezeForms(connectorId)) {
      if (await controls.isFrozenDurable(form)) return true;
    }
    return false;
  };
}
