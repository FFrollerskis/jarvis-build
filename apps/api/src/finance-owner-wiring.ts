// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { redactForLog } from "@jarvis/core";
import { ownerStepUpDenial, type MeshToolGuards } from "@jarvis/tool-gateway";

/**
 * WP-WIRE-FIN (hull 3): eierens chat/bekreftelse finner intensjonen. Handlingsnivået binder `memory_space` til øktens rom (ofte `personal`), mens intensjonen ligger i `business`: kortet ble laget, og godkjenningen feilet med
 * `payment_intent_not_found`. Her slås målet opp server-side FØR kortet lages:
 *  - kun for de fem handlingene som retter seg mot en EKSISTERENDE intensjon,
 *  - kun for den autentiserte eieren (person + tenant, ingen delegasjon) med step-up (signert enhetsøkt fra en eier-kanal), ellers uendret oppførsel,
 *  - kun i eierens egen tenant og i øktens rom + `business` + `personal` (ingen andre rom enn disse, aldri andres tenant),
 *  - aldri fra en økt i `guest`-, `shared`- eller `health`-rommet (uendret oppførsel: intet oppslag inn i eierens `business`/`personal`),
 *  - ukjent eller flertydig id gir ingen bekreftelse og en tydelig melding.
 */
export const OWNER_INTENT_TARGET_TOOLS: ReadonlySet<string> = new Set([
  "finance_stripe.request_refund", "finance_vipps.request_capture", "finance_vipps.request_refund", "finance_vipps.cancel_payment", "finance_neonomics.refresh_payment_state"
]);

export interface OwnerIntentTargetDeps {
  readonly owner: { readonly person_id: string; readonly tenant_id: string };
  /** Rommene (blant de oppgitte) intensjonen finnes i, i eierens tenant. */
  readonly findSpaces: (tenantId: string, paymentIntentId: string, spaces: readonly MemorySpace[]) => Promise<readonly MemorySpace[]>;
}

export function createOwnerIntentTargetResolver(deps: OwnerIntentTargetDeps): NonNullable<MeshToolGuards["resolveTarget"]> {
  return async (key, parameters, identity) => {
    if (!OWNER_INTENT_TARGET_TOOLS.has(key)) return undefined;
    const who = identity as Partial<IdentityContext> | undefined;
    if (who?.person_id !== deps.owner.person_id || who.tenant_id !== deps.owner.tenant_id || who.delegation_id !== undefined) return undefined;
    if (ownerStepUpDenial({ auth_strength: who.auth_strength ?? "passive", channel: who.channel ?? "system" }) !== undefined) return undefined;
    if (who.memory_space_id === "guest" || who.memory_space_id === "shared" || who.memory_space_id === "health") return undefined; // gjest-, delt- og helserom åpner aldri eierens finansrom
    const intentId = parameters["payment_intent_id"];
    if (typeof intentId !== "string" || intentId === "") return undefined; // skjemaet avviser kallet
    const spaces = [...new Set<MemorySpace>([...(who.memory_space_id !== undefined ? [who.memory_space_id] : []), "business", "personal"])];
    let found: readonly MemorySpace[];
    try {
      found = await deps.findSpaces(deps.owner.tenant_id, intentId, spaces);
    } catch (err) {
      console.error(JSON.stringify({ msg: "owner_payment_target_lookup_failed", tool: key, error: redactForLog(err instanceof Error ? err.message : String(err), 200) }));
      return { ok: false, reason: "OWNER_PAYMENT_TARGET_UNAVAILABLE" };
    }
    if (found.length === 0) return { ok: false, reason: "OWNER_PAYMENT_TARGET_NOT_FOUND" };
    if (found.length > 1) return { ok: false, reason: "OWNER_PAYMENT_TARGET_AMBIGUOUS" };
    const space = found[0]!;
    const next: Record<string, JsonValue> = { ...parameters, memory_space: space };
    return { ok: true, parameters: next };
  };
}
