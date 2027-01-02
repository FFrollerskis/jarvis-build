import { buildOwnerUiApi, type OwnerUiDomainInputs } from "./catalog.ts";
import type { OwnerUiApiDeps } from "./contract.ts";
import { OWNER_UI_FLAG, OWNER_UI_SURFACES_FLAG, parseOwnerUiFlags } from "./flags.ts";

/**
 * WP-UI1 (UI1a): kobling av eier-flaten til api-prosessen. ALT er AV som standard: uten `JARVIS_OWNER_UI=on` bygges ingenting (ingen side, ingen rute, ingen loggline) og oppførselen er byte-identisk med main.
 *
 * Miljøet kommer KUN som parameter: `main.ts` gir det PORTEN har renset (`stepUpGate.env`), så begge flaggene har ingen effekt uten `JARVIS_STEPUP_CHANNEL_BINDING=enforce` (gruppen `owner_ui` i `stepup-binding.ts`; en test låser at kallet
 * aldri får rått prosessmiljø). Denne filen leser aldri noe annet enn parameteren.
 */
export interface OwnerUiWiringOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Situasjonsflatens kilder (`situationSignals.tools` og om tilbakemelding er på); `null` = situasjonsrutene er ikke montert. */
  readonly situations: OwnerUiDomainInputs["situations"];
  /** Synflatens kilder (om `/vision/status` og `/vision/retention/*` har en tjeneste); `null`/utelatt = `/vision/*` er ikke montert. */
  readonly vision?: OwnerUiDomainInputs["vision"];
  /** `true` = `/tool-ledger/*` er montert. */
  readonly ledger?: OwnerUiDomainInputs["ledger"];
  /** `true` = `/owner/experience-ledger*` er montert (erfaringsregisteret er startet). */
  readonly experience?: OwnerUiDomainInputs["experience"];
}

export interface OwnerUiWiring {
  /** `off` = hovedflagget er ikke `on`; `invalid_flag` = en ikke-tom verdi som ikke er `on`/`off` (tolket som AV og meldt); `on` = flaten er montert. */
  readonly state: "off" | "invalid_flag" | "on";
  /** Det `deps.ownerUi` skal være; `null` = flaten finnes ikke (siden og ruten svarer som en ukjent rute). */
  readonly api: OwnerUiApiDeps | null;
  /** Oppstartsloggen (kun når noe er satt): nivået avgjøres av `state`. */
  readonly log: Record<string, unknown> | null;
}

export function createOwnerUiWiring(options: OwnerUiWiringOptions): OwnerUiWiring {
  const flags = parseOwnerUiFlags(options.env);
  if (!flags.enabled) {
    return flags.invalid_flag
      ? { state: "invalid_flag", api: null, log: { msg: "owner_ui_invalid_flag", flag: OWNER_UI_FLAG, detail: "verdien er ikke `on` eller `off`; tolket som AV" } }
      : { state: "off", api: null, log: null };
  }
  const built = buildOwnerUiApi(flags, { situations: options.situations, vision: options.vision ?? null, ledger: options.ledger === true, experience: options.experience === true });
  return {
    state: "on", api: built.api,
    log: {
      msg: "owner_ui", surfaces: built.api.surfaces.map((surface) => surface.id), inactive: built.api.inactive.map((entry) => ({ id: entry.id, reason: entry.reason })),
      ...(flags.unknown_surface_ids.length > 0 ? { unknown_surface_ids: flags.unknown_surface_ids, flag: OWNER_UI_SURFACES_FLAG } : {}),
      ...(built.failed.length > 0 ? { build_failed: built.failed } : {}),
      ...(built.api.surfaces.length === 0 ? { note: "ingen flater aktivert (JARVIS_OWNER_UI_SURFACES er tom eller uten kjente id-er)" } : {})
    }
  };
}
