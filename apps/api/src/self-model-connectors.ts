// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  CONNECTOR_REGISTRY, connectorRefGroup, listConnectorStatus,
  type ConnectorDefinition, type ConnectorStatus, type StopAction, type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import type { ConnectorSource, ConnectorStopFacts } from "@jarvis/executive";
import { connectorViews } from "./control-center/integration.ts";
import { allKnownRefs, unreachedByRevocation } from "./owner-control-targets.ts";
import { modelFreezeTarget } from "./provider-pause.ts";

/**
 * JX6-09: faktaene kapabilitetsvakten og statusverktøyene trenger, utledet av connector-registeret og de REGISTRERTE verktøyene. Dommen (hva som er stanset) tas av `connectorOwnerStop`
 * med gatewayens egen regel; her hentes bare hvilke handlinger, id-er og refs som hører til hver tilkobling.
 */
type Facts = ConnectorStopFacts & Pick<ConnectorSource, "built" | "active">;

/**
 * Handlingene som kan bruke tilkoblingen: de statisk koblede, og for hver handling der referansen velges per kall én oppføring per referanse oppløsningen kan gi denne tilkoblingen (`connector_ids_for`),
 * vurdert med den referansen. En tilkobling påstås dermed aldri stanset mens et slikt kall slipper gjennom.
 */
function actionsOf(connectorId: string, claimed: ReadonlySet<string>, tools: readonly ToolDefinition[], refs: readonly string[]): StopAction[] {
  return tools.flatMap((d): StopAction[] => {
    const idsFor = d.connector_ids_for;
    const via = d.credential_ref_resolver === undefined || idsFor === undefined ? [] : refs.filter((ref) => idsFor(ref).includes(connectorId));
    if (idsFor !== undefined && via.length > 0) return via.map((ref) => ({ tool_id: d.tool_id, action: d.action, credential_ref: ref, connector_ids_for: idsFor }));
    return claimed.has(`${d.tool_id}.${d.action}`) ? [d] : [];
  });
}

/** Stopp-faktaene for hver tilkobling i registeret: ren utledning (ingen hvelv- eller nettverkslesing). */
export function connectorStopFacts(tools: readonly ToolDefinition[], registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): Facts[] {
  const refs = [...new Set(allKnownRefs({ tools: () => tools }, registry))];
  return connectorViews(registry, tools, new Map()).map((view): Facts => {
    const id = view.def.id;
    const model = view.def.category === "model_provider";
    const actions = model ? [] : actionsOf(id, new Set(view.action_keys), tools, refs);
    const revoke_refs = model ? [...view.def.credential_refs] : [...new Set(view.def.credential_refs.flatMap((r) => connectorRefGroup(r, registry)))];
    return {
      id, built: view.built, active: model || actions.length > 0, model_provider: model,
      freeze_targets: model ? [modelFreezeTarget(id)] : [...new Set([id, ...view.tool_ids])],
      revoke_refs, partial_revoke_refs: revoke_refs.filter((r) => unreachedByRevocation(r) !== undefined), actions
    };
  });
}

export function annotateConnectorFacts(
  statuses: readonly ConnectorStatus[],
  tools: readonly ToolDefinition[],
  registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY
): ConnectorSource[] {
  const facts = new Map(connectorStopFacts(tools, registry).map((f) => [f.id, f]));
  return statuses.map((s): ConnectorSource => {
    // En id registeret ikke kjenner påstås aldri bygget eller aktiv (fail-closed).
    const fact = facts.get(s.id) ?? { id: s.id, built: false, active: false, model_provider: false, freeze_targets: [s.id], revoke_refs: [], partial_revoke_refs: [], actions: [] };
    return { ...fact, configured: s.configured, health: s.health };
  });
}

export async function selfModelConnectorStatus(gateway: Pick<ToolGateway, "hasSecret" | "health" | "list">): Promise<ConnectorSource[]> {
  return annotateConnectorFacts(await listConnectorStatus(gateway), gateway.list());
}
