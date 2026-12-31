import { brakeRegister } from "../../kill-switch-brake.ts";
import type { OwnerUiField, OwnerUiTypedConfirm } from "../contract.ts";

/**
 * WP-UI1: felles AVLEDNING for flatene. Ingen flate får skrive inn lese/skrive-art, bekreftelsesnøkler eller nødbrems-virkning for hånd: de leses av rutetabellen og av nødbremse-registeret (`config/security/kill-switch-routes.json`).
 */

/**
 * Skrevet bekreftelse AVLEDET fra rutens egne bekreftelsesnøkler (`confirm` + `confirm_<felt>`): ruten krever selv at kroppen gjentar ressurs-id-en. Finnes ikke feltet `<felt>` (f.eks. `confirm_memory_space`), er verdien den
 * serveren selv oppgir i 409-svaret (`echo_field` utelatt).
 */
export function typedConfirmOf(keys: readonly string[]): OwnerUiTypedConfirm | undefined {
  const echoKey = keys.find((key) => key.startsWith("confirm_"));
  if (echoKey === undefined) return undefined;
  const echoField = echoKey.slice("confirm_".length);
  return { ...(keys.includes("confirm") ? { flag_key: "confirm" } : {}), echo_key: echoKey, ...(keys.includes(echoField) ? { echo_field: echoField } : {}) };
}

/** Hver rutenøkkel må være dekket (et felt, bekreftelsesnøkkelen, radnøkkelen eller sidens egen nøkkel), og intet felt utenfor ruten. Kaster `owner_ui_*`: flaten vises da ikke (aldri en halvferdig handling). */
export function assertRouteKeys(action: string, routeKeys: readonly string[], fields: readonly OwnerUiField[], covered: readonly (string | undefined)[]): void {
  const names = new Set<string>(fields.map((field) => field.name));
  const extraCovered = new Set<string>(covered.filter((key): key is string => key !== undefined));
  const uncovered = routeKeys.filter((key) => !names.has(key) && !extraCovered.has(key));
  if (uncovered.length > 0) throw new Error(`owner_ui_route_key_without_field:${action}:${uncovered.join(",").slice(0, 80)}`);
  const extra = [...names].filter((name) => !routeKeys.includes(name));
  if (extra.length > 0) throw new Error(`owner_ui_field_not_a_route_key:${action}:${extra.join(",").slice(0, 80)}`);
}

/** Nødbremsen AVVISER en rute av klassen `effect` (og en uregistrert skriverute): det samme oppslaget serveren selv gjør før den skriver noe. */
export function refusedUnderLockdown(path: string): boolean {
  const cls = brakeRegister().routes.get(`POST ${path}`);
  return cls === undefined || cls === "effect";
}

/** `read` i registeret = ren lesing; alt annet (også en uregistrert rute) regnes som skriving (strengeste). */
export function isReadRoute(path: string): boolean {
  return brakeRegister().routes.get(`POST ${path}`) === "read";
}

/** `/vision/cameras/remove` med prefikset `/vision/` -> `vision.cameras.remove` (bindestreker blir understreker). */
export function actionIdOf(namespace: string, prefix: string, path: string): string {
  if (!path.startsWith(prefix)) throw new Error(`owner_ui_route_outside_surface:${path.slice(0, 80)}`);
  return `${namespace}.${path.slice(prefix.length).replace(/\//g, ".").replace(/-/g, "_")}`;
}
