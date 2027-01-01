// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { CONNECTOR_REGISTRY, type ConnectorDefinition } from "./connector-registry.ts";
import type { ToolDefinition } from "./gateway.ts";

/**
 * Eierens frys av en tilkobling dekker ALLE handlinger for tilkoblingen, uansett hvilket verktøy de ligger under.
 *
 * Gatewayen nekter et kall når `tool_id`, eller en id fra `connector_ids_for(løst credential-referanse)`, er frosset. `withFreezeCoverage` utleder den andre mengden fra connector-registeret for HVER registrerte
 * definisjon: en handling tilhører en connector når den løste referansen er blant connectorens refs (påkrevde eller valgfrie). Deles en referanse av flere connectorer (Google-tokenet: kalender og Drive), gjelder
 * den connectoren som eier verktøyet; eier ingen av dem verktøyet, gjelder alle (strengeste regel). En ny handling eller et nytt verktøy med en connectors referanse er dermed dekket uten å bli nevnt noe sted.
 *
 * Det definisjonen selv erklærer beholdes og står i `declared_connector_ids_for`: KUN det avgjør hva som lagres når eieren skriver en frys (`apps/api/src/owner-control-targets.ts`), så dekningen her endrer aldri
 * hva en frys skriver, bare hvor mye en lagret frys stopper. Modellleverandører fryses med `model:<p>` (håndheves i ModelGateway) og er ikke med. Lokale handlinger på den interne referansen stoppes ikke av en
 * connector-frys (verktøy-id-en kan fryses for det).
 */

/**
 * De ENESTE unntakene: handlinger med en connectors referanse som kun REDUSERER Jarvis' tilgang og aldri kaller leverandøren. En frys skal ikke hindre eieren i å trekke tilbake tilgang mens den står på.
 * En frys av verktøy-id-en stopper dem fortsatt. Listen er festet av en test (handlingen rører ingen leverandør).
 */
export const FREEZE_COVERAGE_EXCEPTIONS: ReadonlyArray<{ readonly tool_id: string; readonly action: string; readonly why: string }> = Object.freeze([
  Object.freeze({ tool_id: "finance_neonomics", action: "revoke_consent", why: "markerer samtykket som tilbakekalt i Jarvis; ingen leverandørkall" })
]);

/** Connectorer en frys kan gjelde handlinger for: de bygde, unntatt modellleverandørene. */
function isFreezableConnector(connector: ConnectorDefinition): boolean {
  return connector.category !== "backlog" && connector.category !== "backlog_d64_gate" && connector.category !== "model_provider";
}

/**
 * Id-ene en frys av connectoren kan være lagret under: register-id-en, og verktøy-id-en eierens frys oversettes til (`gmail` -> `email`). En ukjent id gir bare seg selv.
 * Brukes av dekningen under og av bakgrunnsveiene som kaller en leverandør utenom gatewayen (finans-sveipene, Telegram-polleren, nødvarselet).
 */
export function connectorFreezeForms(connectorId: string, registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): string[] {
  const toolId = registry.find((c) => c.id === connectorId)?.live_test?.tool_id;
  return toolId === undefined || toolId === connectorId ? [connectorId] : [connectorId, toolId];
}

/** Connectorene en handling med referansen `ref` tilhører (se filhodet om delte referanser). */
function connectorsUsing(toolId: string, ref: string, registry: readonly ConnectorDefinition[]): ConnectorDefinition[] {
  const holders = registry.filter((c) => isFreezableConnector(c) && (c.credential_refs.includes(ref) || (c.optional_credential_refs ?? []).includes(ref)));
  const owners = holders.filter((c) => c.live_test?.tool_id === toolId);
  return owners.length > 0 ? owners : holders;
}

/** Id-ene (utover `tool_id` og det definisjonen selv erklærer) som stopper handlingen når den er løst til `ref`. */
export function freezeCoverageIds(def: Pick<ToolDefinition, "tool_id" | "action">, ref: string, registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): string[] {
  if (FREEZE_COVERAGE_EXCEPTIONS.some((e) => e.tool_id === def.tool_id && e.action === def.action)) return [];
  return [...new Set(connectorsUsing(def.tool_id, ref, registry).flatMap((c) => connectorFreezeForms(c.id, registry)))];
}

/**
 * Legger den registerutledede dekningen på hver definisjon (idempotent). Det definisjonen selv erklærer beholdes i `declared_connector_ids_for`.
 * Dekningen gjelder referansene definisjonen kan løses til: den statiske, eller (med `credential_ref_resolver`) hva resolveren gir.
 */
export function withFreezeCoverage(definitions: readonly ToolDefinition[], registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): ToolDefinition[] {
  return definitions.map((def) => {
    const declared = def.declared_connector_ids_for ?? def.connector_ids_for ?? ((): readonly string[] => []);
    const reaches = (ref: string): boolean => def.credential_ref_resolver !== undefined || ref === def.credential_ref;
    return {
      ...def,
      declared_connector_ids_for: declared,
      connector_ids_for: (ref: string): readonly string[] => [...new Set([...declared(ref), ...(reaches(ref) ? freezeCoverageIds(def, ref, registry) : [])])]
    };
  });
}
