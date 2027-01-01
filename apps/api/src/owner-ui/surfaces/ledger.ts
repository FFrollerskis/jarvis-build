import { ROUTES, type RouteSpec } from "../../tool-ledger-routes.ts";
import { confirmLevel, type OwnerSurface, type OwnerSurfaceAction, type OwnerUiCapabilityClass, type OwnerUiField, type OwnerUiResultSpec, type OwnerUiRowBinding, type OwnerUiTypedConfirm } from "../contract.ts";
import { actionIdOf, assertRouteKeys, isReadRoute, refusedUnderLockdown } from "./common.ts";

/**
 * WP-UI1 (UI1b): flaten «Uavklarte utførelser» (`/owner#ledger`), eierens kø over verktøy-ledger-rader uten bekreftet utfall og eierens avgjørelse. AVLEDET av rutetabellen i `tool-ledger-routes.ts` (rutene og kroppsfeltene) og
 * nødbremse-registeret (lese/skrive). Ledgeren er på tenant-nivå (ikke romdelt), så flaten har ingen romvelger.
 *
 * AVGJØRELSEN bruker RADENS `idempotency_key` (aldri en ny nøkkel, aldri skrevet inn for hånd) og er en registrering i Jarvis' egen ledger: den kaller aldri leverandøren. Klassen settes til D og step-up til «ja» fordi det er den
 * strengeste raden flaten kan avgjøre (tabellen viser hver rads egen klasse; serveren krever signert økt kun for C/D og ukjent verktøy). `provider_checked` krysses av av eieren selv og er aldri forhåndsutfylt.
 */
const PREFIX = "/tool-ledger/";

interface Presentation {
  readonly label_no: string;
  readonly description_no: string;
  readonly capability_class: OwnerUiCapabilityClass;
  readonly fields: readonly OwnerUiField[];
  readonly result: OwnerUiResultSpec;
  readonly reversible: boolean;
  readonly rollback_no?: string;
  readonly destructive?: true;
  readonly auto_load?: true;
  readonly external_text?: true;
  readonly row_binding?: OwnerUiRowBinding;
  readonly typed_confirm?: OwnerUiTypedConfirm;
  readonly preview_action?: string;
  readonly unknown_hint_no?: string;
  readonly error_texts?: Readonly<Record<string, string>>;
}

const RESOLVE_ERRORS: Readonly<Record<string, string>> = {
  ledger_entry_not_found: "Raden finnes ikke lenger (kanskje allerede avgjort). Oppdater køen.",
  ledger_not_resolvable: "Raden kan ikke avgjøres: statusen har endret seg. Køen er hentet på nytt.",
  ledger_resolve_too_early: "For tidlig: en reservert rad må være eldre enn ti minutter.",
  ledger_state_changed: "Raden har endret seg siden du så den. Køen er hentet på nytt: se over raden før du velger.",
  ledger_concurrent_change: "Raden ble endret samtidig. Køen er hentet på nytt: vurder raden før du velger."
};

function presentations(): Readonly<Record<string, Presentation>> {
  return {
    ledger_queue: {
      label_no: "Hent køen", description_no: "Verktøyhandlinger uten bekreftet utfall, eldste først. Lesingen endrer ingenting.", capability_class: "A", reversible: true, auto_load: true, external_text: true,
      fields: [{ name: "limit", kind: "number", label_no: "Antall (1-200)", required: false, min: 1, max: 200, default: 100 }],
      result: {
        view: "table", path: "data.entries", count_path: "data.total", empty_no: "Ingen uavklarte utførelser.",
        columns: [
          { key: "tool_id", label_no: "Verktøy" }, { key: "action", label_no: "Handling" }, { key: "capability_class", label_no: "Klasse (– = ukjent, som D)" }, { key: "step_up_required", label_no: "Krever signert økt", kind: "bool" },
          { key: "status", label_no: "Status" }, { key: "reason", label_no: "Årsak", kind: "code" }, { key: "external_id", label_no: "Leverandørreferanse (ubetrodd)" }, { key: "age_minutes", label_no: "Alder (min)" },
          { key: "executed_at", label_no: "Utført", kind: "time" }, { key: "recovery", label_no: "Hva skal sjekkes" }, { key: "idempotency_key", label_no: "Nøkkel", kind: "code" }
        ]
      }
    },
    ledger_resolve: {
      label_no: "Avgjør", capability_class: "D", reversible: false, destructive: true, preview_action: "ledger.queue", error_texts: RESOLVE_ERRORS,
      description_no: "Sjekk hos leverandøren FØR du avgjør. «Utført» markerer raden som vellykket. «Ikke utført» frigjør nøkkelen, så et nytt forsøk kan utføre handlingen på nytt. Ingenting sendes til leverandøren herfra. Signert økt kreves for klasse C og D og ukjent verktøy (se raden).",
      rollback_no: "Kan ikke angres: raden forlater køen.", unknown_hint_no: "Oppdater køen: en rad som ikke lenger står der, er avgjort.",
      // WP-LEDGERH1: radens `state_tag` sendes ordrett tilbake, så avgjørelsen bare gjelder raden SLIK EIEREN SÅ DEN.
      row_binding: { source_action: "ledger.queue", map: {}, form: true, row_key: { body_key: "idempotency_key", column: "idempotency_key" }, expect: { state_tag: "state_tag" } }, typed_confirm: { echo_row_columns: ["tool_id", "action"] },
      fields: [
        { name: "resolution", kind: "enum", label_no: "Utfall hos leverandøren", required: true, options: [{ value: "executed", label_no: "Utført" }, { value: "not_executed", label_no: "IKKE utført" }] },
        { name: "provider_checked", kind: "ack", label_no: "Jeg har selv sjekket utfallet hos leverandøren", required: true },
        { name: "note", kind: "text", label_no: "Notat (valgfritt)", required: false, max_length: 2000, help_no: "Lagres forkortet og vasket i revisjonsraden." }
      ],
      result: { view: "detail", path: "data" }
    }
  };
}

function actionOf(path: string, spec: RouteSpec, present: Presentation): OwnerSurfaceAction {
  const mode = isReadRoute(path) ? "read" : "write";
  const destructive = present.destructive === true;
  assertRouteKeys(spec.action, spec.keys, present.fields, [present.row_binding?.row_key?.body_key, ...Object.keys(present.row_binding?.expect ?? {})]);
  return {
    id: actionIdOf("ledger", PREFIX, path), endpoint: path, label_no: present.label_no, description_no: present.description_no, body: {}, fields: present.fields, wrap: "top_level", mode,
    capability_class: present.capability_class, step_up: mode === "write", reversible: present.reversible,
    ...(mode === "write" && present.rollback_no !== undefined ? { rollback_no: present.rollback_no } : {}),
    destructive, confirm: confirmLevel(mode, present.capability_class, destructive), ...(mode === "write" && present.typed_confirm !== undefined ? { typed_confirm: present.typed_confirm } : {}),
    idempotency_key: false, output_trust: present.external_text === true ? "untrusted" : "internal", result: present.result,
    ...(present.row_binding !== undefined ? { row_binding: present.row_binding } : {}), ...(present.preview_action !== undefined ? { preview_action: present.preview_action } : {}),
    ...(present.error_texts !== undefined ? { error_texts: present.error_texts } : {}),
    ...(mode === "write" && refusedUnderLockdown(path) ? { under_lockdown: "refused" as const } : {}),
    ...(present.unknown_hint_no !== undefined ? { unknown_hint_no: present.unknown_hint_no } : {})
  };
}

/** Bygger flaten ÉN gang ved oppstart. Kaster `owner_ui_*` hvis en ledger-rute mangler presentasjon eller et felt ikke hører til ruten. */
export function buildLedgerSurface(): OwnerSurface {
  const present = presentations();
  const actions: OwnerSurfaceAction[] = [];
  const autoLoad: string[] = [];
  for (const [path, spec] of Object.entries(ROUTES)) {
    const presentation = present[spec.action];
    if (presentation === undefined) throw new Error(`owner_ui_presentation_missing:${spec.action}`);
    const action = actionOf(path, spec, presentation);
    actions.push(action);
    if (presentation.auto_load === true) autoLoad.push(action.id);
  }
  return {
    id: "ledger", title_no: "Uavklarte utførelser", spaces: [],
    description_no: "Verktøyhandlinger der utfallet ikke er bekreftet. En lik skriving er sperret til du har avgjort raden etter en sjekk hos leverandøren.",
    sections: [{ id: "queue", title_no: "Kø", description_no: "Sjekk hos leverandøren før du avgjør en rad.", action_ids: actions.map((action) => action.id), auto_load: autoLoad }],
    actions
  };
}
