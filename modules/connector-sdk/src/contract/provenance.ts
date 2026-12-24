import type { AdapterKind } from "./types.ts";

/**
 * WP-I (D-472), review N3: PROVENIENS-BRANDEN for `adapter_kind`. Et felt på adapteren (`adapter_kind: "real_transport"`) er bare en PÅSTAND, og en påstand kan kopieres: `{ ...fake, adapter_kind: "real_transport" }`
 * ga før `proven` for en fake bygget fra manifestet. Derfor teller `real_transport` kun for et objekt som er MERKET (identitet i et `WeakSet` som bare denne modulen eier): en kopi (spread, `Object.create`, `Proxy`,
 * `Object.assign`) er et NYTT objekt og er aldri merket, og det er ikke noe felt eller symbol å kopiere.
 *
 * Denne modulen er BEVISST IKKE eksportert fra noen inngang (verken `src/index.ts`, `src/testing.ts` eller `src/contract/index.ts`; `exports`-kartet i package.json stenger dypimport utenfra, og `test/testing-split.test.ts` låser det):
 * `brandRealTransportAdapter` kalles av nøyaktig én ting - broen (`createRealTransportBridge` i `real-transport.ts`, WP-I2a) fra en ekte produksjons-`ToolTransport` bak en ekte `ToolGateway` til `ContractAdapter` mot en falsk leverandør - og
 * broen nekter å bygge noe som ikke er en produksjonstransport bak en ekte gateway (`bridge-safety.test.ts`). Ukjent/manglende/ikke-merket proveniens regnes som den svakere påstanden (`fake_from_manifest`).
 */
const REAL_TRANSPORT_ADAPTERS = new WeakSet<object>();

/** INTERN: merk en adapter som en ekte transport-bro. Kun for broen (og provenienstesten); aldri re-eksportert. */
export function brandRealTransportAdapter<T extends object>(adapter: T): T {
  REAL_TRANSPORT_ADAPTERS.add(adapter);
  return adapter;
}

/** Hva slags adapter beviset ble laget mot. `real_transport` krever BÅDE feltet og merket; alt annet (også en `null`/ikke-objekt) er `fake_from_manifest`. */
export function adapterKindOf(adapter: unknown): AdapterKind {
  if (typeof adapter !== "object" || adapter === null) return "fake_from_manifest";
  return (adapter as { adapter_kind?: unknown }).adapter_kind === "real_transport" && REAL_TRANSPORT_ADAPTERS.has(adapter) ? "real_transport" : "fake_from_manifest";
}
