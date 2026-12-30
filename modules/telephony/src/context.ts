import type { TelephonySpace } from "./contract.ts";
import type { EventContext, TelephonyActor } from "./store.ts";

/** Tiltrodd kontekst for eierens handlinger: bygges KUN av identiteten på kallet (aldri av parametre). */
export interface TelephonyContext {
  readonly tenantId: string;
  readonly space: TelephonySpace;
  readonly actor: TelephonyActor;
}

export const ownerEvent = (ctx: TelephonyContext): EventContext => ({ actor_kind: "owner", channel: "tool", actor: ctx.actor });
