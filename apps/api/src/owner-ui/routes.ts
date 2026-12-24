import type { IdentityContext } from "@jarvis/contracts";
import { readBrakeState, type EmergencyBrakeDeps } from "../kill-switch-brake.ts";
import { catalogOf } from "./catalog.ts";
import type { OwnerUiApiDeps } from "./contract.ts";

/**
 * WP-UI1 (UI1a): katalogruten (`POST /owner/surfaces`, eneste NYE serverrute). Stien står kun i `server.ts` (rutetabellen og kill-switch-registeret leser den derfra); denne filen har ingen stiliteraler.
 *
 * Rekkefølge: kropp (kun `grant_token`, ingen andre felt) -> forbudte identitetsfelt -> grant -> EIER-porten (`deps.ownerGate`, samme som `owner_required` ellers; avslaget skriver `tool.denied`) -> katalog. Ingen step-up:
 * katalogen er ren lesing (klasse A) og viser kun hva flaten kan gjøre, aldri data. Et avslag avslører INGEN flateinformasjon (ikke engang om flaten finnes). Svaret er aldri cachet (`cache-control: no-store`).
 *
 * `lockdown` følger den durable kill switchen (samme kilde og samme fail-closed-regel som SECFIX4: kan den ikke leses er den `true`). Katalogen forblir lesbar under nødbrems (klassen `read` bremses ikke); det er SKRIVINGENE flaten
 * viser som skjerpes (typet bekreftelse), ikke katalogen.
 */
export interface OwnerUiRouteHelpers {
  /** Kropp -> forbudte identitetsfelt -> hvitelistede felt -> grant -> enhets-rate-limit (server.ts `authedRequest`). Sender selv svar og gir `null` ved avslag. */
  authed(allowedKeys: readonly string[], maxBytes?: number): Promise<{ identity: IdentityContext; body: Record<string, unknown> } | null>;
  /** Eier-porten; sender selv `403 owner_required` og gir `false` ved avslag. */
  requireOwner(identity: IdentityContext, subject: { tool_id: string; action: string }): Promise<boolean>;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  /** Nødbremsen (`deps.emergencyBrake`); utelatt = ikke koblet = `lockdown: true` (fail closed). */
  brake: EmergencyBrakeDeps | undefined;
}

export async function handleOwnerUiCatalogRoute(deps: OwnerUiApiDeps, h: OwnerUiRouteHelpers): Promise<void> {
  const authed = await h.authed([]);
  if (authed === null) return;
  if (!(await h.requireOwner(authed.identity, { tool_id: "owner_ui", action: "list_surfaces" }))) return;
  const state = await readBrakeState(h.brake?.killSwitch, h.brake?.readTimeoutMs);
  h.json(200, { ok: true, data: catalogOf(deps, state !== "off") }, { "cache-control": "no-store" });
}
