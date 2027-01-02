/**
 * WP-JX6a: gatewayens stoppregel for eierens frys og tilbakekall, uten I/O. ÉN kilde for to lesere: `ToolGateway.execute()` (startsjekken og re-sjekken rett før leverandørkallet) prøver målene her mot de
 * varige kontrollene, og selvdiagnosen og statusverktøyene prøver de samme målene mot et øyeblikksbilde. «Stanset» betyr dermed det gatewayen faktisk nekter. Kill switch, policy og organisasjonsfrys av
 * tilkoblinger (WP-MC6a) er egne porter og står ikke her.
 */
import { freezeTargetsStopping, isSelfRecoveryAction } from "@jarvis/policy";
import { connectorRefGroup } from "./credential-groups.ts";
import type { ToolDefinition } from "./gateway.ts";

export interface OwnerStopTargets {
  /** Frys på ett av disse nekter kallet (`connector_frozen`): verktøynavnerommet. Prøves før credential-referansen er løst. */
  tool: readonly string[];
  /** Frys på ett av disse nekter kallet (`connector_frozen`): connector-id-ene utledet av den løste credential-referansen. */
  connector: readonly string[];
  /** Tilbakekall av denne refen, eller av en annen ref i connectorens gruppe, nekter kallet (`credential_revoked`). `null`: ikke prøvd. */
  revocationRef: string | null;
}

/** `credentialRef` = `null` før referansen er løst: da gjelder kun verktøynavnerommet. */
export function ownerStopTargets(toolId: string, definition: Pick<ToolDefinition, "connector_ids_for">, credentialRef: string | null, selfRecovery: boolean): OwnerStopTargets {
  // `owner_controls` kan aldri fryses ut (selvgjenoppretting). Tilbakekall unntar kun de navngitte selvgjenopprettings-handlingene.
  const freezable = toolId !== "owner_controls";
  return {
    tool: freezable ? [toolId] : [],
    connector: freezable && credentialRef !== null ? definition.connector_ids_for?.(credentialRef) ?? [] : [],
    revocationRef: selfRecovery ? null : credentialRef
  };
}

/** Eierens frys og tilbakekall slik de står nå: rå id-er og refs fra `owner_control_state`. */
export interface OwnerStopSnapshot {
  frozen: ReadonlySet<string>;
  revoked: ReadonlySet<string>;
}

/** Øyeblikksbildet fra `OwnerControlsService.getControlState()`. */
export function ownerStopSnapshotOf(state: { frozen_connectors: ReadonlyArray<{ connector_id?: string }>; revoked_credentials: ReadonlyArray<{ credential_ref?: string }> }): OwnerStopSnapshot {
  return {
    frozen: new Set(state.frozen_connectors.flatMap((f) => (typeof f.connector_id === "string" ? [f.connector_id] : []))),
    revoked: new Set(state.revoked_credentials.flatMap((r) => (typeof r.credential_ref === "string" ? [r.credential_ref] : [])))
  };
}

const frozenAny = (ids: readonly string[], snapshot: OwnerStopSnapshot): boolean => ids.some((id) => freezeTargetsStopping(id).some((t) => snapshot.frozen.has(t)));

/** Har eieren rettet en frys (alias-utvidet) eller et tilbakekall mot noen av disse id-ene og refene? Sier ikke om noe faktisk nektes. */
export function ownerStopAimed(freezeTargets: readonly string[], revokeRefs: readonly string[], snapshot: OwnerStopSnapshot): { frozen: boolean; revoked: boolean } {
  return { frozen: frozenAny(freezeTargets, snapshot), revoked: revokeRefs.some((ref) => snapshot.revoked.has(ref)) };
}

/** Gatewayens svar for disse målene mot øyeblikksbildet: samme alias-utvidelse som `isFrozenDurable` og samme ref-gruppe som `anyConnectorRefRevoked`, frys før tilbakekall. */
export function ownerStopDenial(targets: OwnerStopTargets, snapshot: OwnerStopSnapshot): "connector_frozen" | "credential_revoked" | null {
  if (frozenAny([...targets.tool, ...targets.connector], snapshot)) return "connector_frozen";
  if (targets.revocationRef !== null && connectorRefGroup(targets.revocationRef).some((ref) => snapshot.revoked.has(ref))) return "credential_revoked";
  return null;
}

/** Dommen for én registrert handling: `frozen`/`revoked` = hvert kall nektes; `per_call` = referansen løses per kall, så bare noen kall kan bli nektet (aldri påstått stanset); `null` = ingenting nekter. */
export type ActionStop = "frozen" | "revoked" | "per_call" | null;

/** Det dommen trenger av en registrert handling. */
export type StopAction = Pick<ToolDefinition, "tool_id" | "action" | "credential_ref" | "credential_ref_resolver" | "connector_ids_for">;

export function actionOwnerStop(definition: StopAction, snapshot: OwnerStopSnapshot): ActionStop {
  const selfRecovery = isSelfRecoveryAction(definition.tool_id, definition.action);
  const deniedFor = (ref: string | null) => ownerStopDenial(ownerStopTargets(definition.tool_id, definition, ref, selfRecovery), snapshot);
  const perCall = definition.credential_ref_resolver !== undefined;
  const certain = deniedFor(perCall ? null : definition.credential_ref);
  if (certain !== null) return certain === "connector_frozen" ? "frozen" : "revoked";
  // Med en resolver er den statiske refen bare plassholderen: en stopp mot den kan treffe noen kall, aldri bevist alle.
  return perCall && deniedFor(definition.credential_ref) !== null ? "per_call" : null;
}
