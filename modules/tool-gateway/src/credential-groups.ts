import { CONNECTOR_REGISTRY, type ConnectorDefinition } from "./connector-registry.ts";

/**
 * WP-SECFIX3 (L1 a): en tilbakekalling skal stoppe det den sier den stopper. `owner_controls.revoke_credential` på en SEKUNDÆR ref (refresh-token, app-nøkkel, klient-hemmelighet) stanset før ingenting: gatewayen sjekket kun verktøyets egen
 * primærref. Gruppen under er «hele konnektorens refs» - alle refs (påkrevde + valgfrie) i hver bygd konnektor der `ref` er en PÅKREVD ref. Er noen av dem tilbakekalt, stopper konnektorens verktøy med `credential_revoked`.
 *
 * Bevisst begrenset til konnektorer der refen er påkrevd: en delt VALGFRI ref (Google-klientens id/hemmelighet står som valgfri i flere konnektorer) trekker ikke inn hver konnektor den tilfeldigvis deles med, og en tilbakekalt ref hos EN konnektor
 * stopper ikke en nabo som kun deler en valgfri ref. Delte PÅKREVDE refs (Microsoft-refresh-token for onedrive og outlook; Google-token for kalender og drive) stopper alle som bruker dem - det er samme credential.
 * Backlog-oppføringer (ikke bygget) teller ikke med.
 */

const defaultGroups = new Map<string, readonly string[]>();
let defaultBuilt = false;

function buildGroups(registry: readonly ConnectorDefinition[]): Map<string, readonly string[]> {
  const sets = new Map<string, Set<string>>();
  for (const def of registry) {
    if (def.category === "backlog") continue;
    const all = [...def.credential_refs, ...(def.optional_credential_refs ?? [])];
    for (const required of def.credential_refs) {
      let set = sets.get(required);
      if (!set) { set = new Set([required]); sets.set(required, set); }
      for (const ref of all) set.add(ref);
    }
  }
  return new Map([...sets].map(([ref, set]) => [ref, [...set]]));
}

/** Alle refs som hører sammen med `ref` (inkl. `ref` selv): konnektorens hele credential-sett. Ukjent ref gir kun seg selv. */
export function connectorRefGroup(ref: string, registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): readonly string[] {
  let groups: Map<string, readonly string[]>;
  if (registry === CONNECTOR_REGISTRY) {
    if (!defaultBuilt) {
      for (const [key, value] of buildGroups(registry)) defaultGroups.set(key, value);
      defaultBuilt = true;
    }
    groups = defaultGroups;
  } else {
    groups = buildGroups(registry);
  }
  return groups.get(ref) ?? [ref];
}

/**
 * Det minste `OwnerControls` må kunne: den delte, varige tilbakekallingslesingen. Fakes som kun har `isRevokedDurable` fungerer (hver ref leses for seg).
 * fix1 (F11): `isAnyRevokedDurable` er valgfri og leser HELE gruppen i en spørring (`OwnerControls` har den); finnes den, brukes den alene, så kostnaden per sjekk ikke vokser med gruppens størrelse.
 */
export interface RevocationReader {
  isRevokedDurable(ref: string): Promise<boolean>;
  isAnyRevokedDurable?(refs: readonly string[]): Promise<boolean>;
}

/** Sann når `ref` ELLER en annen ref i konnektorens gruppe er tilbakekalt. Leser live (delt tilstand): hele gruppen i EN lesing når leseren kan det, ellers alle refs parallelt; en lesefeil forplanter seg (kalleren feiler lukket, som før). */
export async function anyConnectorRefRevoked(controls: RevocationReader, ref: string, registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): Promise<boolean> {
  const group = connectorRefGroup(ref, registry);
  if (typeof controls.isAnyRevokedDurable === "function") return controls.isAnyRevokedDurable(group);
  if (group.length === 1) return controls.isRevokedDurable(ref);
  return (await Promise.all(group.map((member) => controls.isRevokedDurable(member)))).some(Boolean);
}

/** Svaret på «er `ref` (eller noen i gruppen) tilbakekalt?» uten å kaste: `unknown` betyr at lesingen feilet og ingenting er bevist. */
export type RevocationState = "revoked" | "clear" | "unknown";

/**
 * fix1 (F2): som `anyConnectorRefRevoked`, men en lesefeil KASTES ikke, den gir `unknown`. En positiv tilbakekalling hos ET medlem i gruppen vinner alltid over en feil hos et annet: en rad som sier tilbakekalt stopper uansett hva de andre lesingene gjorde.
 * Leseren som kan åpne ved feil (nødvarselet) trenger skillet «bevist tilbakekalt» mot «ikke bevist ingenting»; alle andre lesere behandler `unknown` som tilbakekalt (fail closed).
 * fix1 (F11): med gruppelesing (`isAnyRevokedDurable`) er det EN spørring: svaret er `revoked` eller `clear`, og en feil gir `unknown` (det finnes ikke et delvis svar å la en positiv tilbakekalling vinne over).
 */
export async function connectorRefRevocationState(controls: RevocationReader, ref: string, registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): Promise<RevocationState> {
  const group = connectorRefGroup(ref, registry);
  if (typeof controls.isAnyRevokedDurable === "function") {
    try {
      return (await controls.isAnyRevokedDurable(group)) ? "revoked" : "clear";
    } catch {
      return "unknown";
    }
  }
  const settled = await Promise.allSettled(group.map(async (member) => controls.isRevokedDurable(member)));
  if (settled.some((result) => result.status === "fulfilled" && Boolean(result.value))) return "revoked";
  return settled.some((result) => result.status === "rejected") ? "unknown" : "clear";
}
