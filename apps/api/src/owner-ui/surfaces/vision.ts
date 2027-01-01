import { MemorySpaceSchema } from "@jarvis/contracts";
import {
  CAPTURE_DEFAULT_TTL_MS, CAPTURE_MAX_PENDING_PER_CAMERA, CAPTURE_MAX_TTL_MS, CAPTURE_MIN_TTL_MS, DEFAULT_RETENTION_DAYS, DEFAULT_SNAPSHOT_RETENTION_DAYS,
  MAX_RETENTION_DAYS, MAX_SNAPSHOT_RETENTION_DAYS, MIN_RETENTION_DAYS, RegisterCameraInputSchema
} from "@jarvis/vision";
import { NON_HEALTH_SPACES } from "../../control-center/shared.ts";
import { ROUTES, type RouteSpec } from "../../vision-routes.ts";
import {
  confirmLevel,
  type OwnerSurface, type OwnerSurfaceAction, type OwnerUiCapabilityClass, type OwnerUiField, type OwnerUiOption, type OwnerUiReplyDetail, type OwnerUiResultSpec, type OwnerUiRowBinding, type OwnerUiSection, type OwnerUiSpace
} from "../contract.ts";
import { actionIdOf, assertRouteKeys, refusedUnderLockdown, typedConfirmOf } from "./common.ts";

/**
 * WP-UI1 (UI1b): flaten «Syn» (`/owner#vision`). AVLEDET av de samme kildene rutene selv bruker:
 *   - ruteTABELLEN i `vision-routes.ts` (`ROUTES`): hvilke ruter som finnes, lese/skrive og step-up (`access`), handlingsnavn og tillatte kroppsfelt. De to ENHETSRUTENE (`access: "device"`) hører ikke i eierflaten.
 *   - nødbremse-registeret: `effect`-ruter AVVISES under kill switch (dialogen sier det); de øvrige stoppes ikke (dialogen sier det).
 *   - `@jarvis/vision`: verdimengder, grenser og standarder (skjemaet `RegisterCameraInputSchema`, opptaks- og retensjonskonstantene).
 * Risikoklassene har ingen verktøydefinisjon bak seg (rutene er ikke modellverktøy); de speiler tabellen i `docs/runbooks/WPG3_VISION.md` §4, og en test leser tabellen og låser dem like.
 * Svar inneholder aldri bildebytes; flaten viser ingen bilder. «Sist sett» og inventar bærer modellklassifisert tekst og vises alltid som UBETRODD. D-Q10: flaten utfører ingenting selv og kaller de samme rutene som API-et.
 */
export interface VisionSurfaceInput {
  /** `/vision/status` har en kilde (`deps.vision.status`); uten den svarer ruten 503 og handlingen utelates. */
  readonly status: boolean;
  /** `/vision/retention/*` har en kilde (`deps.vision.retention`); uten den svarer rutene 503 og handlingene utelates. */
  readonly retention: boolean;
}

const PREFIX = "/vision/";

/** Klassene speiler `docs/runbooks/WPG3_VISION.md` §4 (test). En rute uten klasse feller byggingen. */
const CLASS_BY_ACTION: Readonly<Record<string, OwnerUiCapabilityClass>> = {
  cameras_list: "A", status: "A", last_seen: "A", inventory: "A", retention_get: "A",
  camera_register: "B", camera_update: "B", camera_remove: "D", retention_set: "B", capture_request: "C"
};

const shape = RegisterCameraInputSchema.shape;
const SOURCE_LABELS_NO: Readonly<Record<string, string>> = { home_assistant: "Home Assistant", iphone: "iPhone" };
const ZONE_LABELS_NO: Readonly<Record<string, string>> = { home: "Hjem", workplace: "Arbeidsplass", shared: "Delt" };
const POLICY_LABELS_NO: Readonly<Record<string, string>> = {
  discard: "Forkast (ingen bilde, ingen hendelse)", local_only: "Kun lokal analyse (bildet lagres ikke)", store_snapshot: "Lagre øyeblikksbilde lokalt (kun hjemmesonen)"
};
const SPACE_LABELS_NO: Readonly<Record<string, string>> = { home: "Hjem", personal: "Personlig", business: "Forretning", project: "Prosjekt", guest: "Gjest", shared: "Delt" };

const options = (values: readonly string[], labels: Readonly<Record<string, string>>): OwnerUiOption[] => values.map((value) => ({ value, label_no: labels[value] ?? value }));

/** Rommene et kamera kan bo i: alle minnerom unntatt health (isolert, som Personvern-senterets «Syn og kamera»-kort), hjemmet først. Rommet kommer likevel alltid fra grantet. */
function spacesOf(): OwnerUiSpace[] {
  const allowed = MemorySpaceSchema.options.filter((space) => NON_HEALTH_SPACES.includes(space));
  return [...allowed.filter((space) => space === "home"), ...allowed.filter((space) => space !== "home")].map((id) => ({ id, label_no: SPACE_LABELS_NO[id] ?? id }));
}

interface Presentation {
  readonly section: string;
  readonly label_no: string;
  readonly description_no: string;
  readonly fields: readonly OwnerUiField[];
  readonly result: OwnerUiResultSpec;
  readonly reversible: boolean;
  readonly rollback_no?: string;
  readonly destructive?: true;
  readonly auto_load?: true;
  /** Teksten kommer fra en kilde eller en modell: vises alltid som ubetrodd data. */
  readonly external_text?: true;
  readonly row_binding?: OwnerUiRowBinding;
  readonly preview_action?: string;
  readonly idempotency_key?: true;
  readonly confirm_details?: readonly OwnerUiReplyDetail[];
  readonly unknown_hint_no?: string;
  readonly error_texts?: Readonly<Record<string, string>>;
}

const SECTIONS: readonly { readonly id: string; readonly title_no: string; readonly description_no: string }[] = [
  { id: "status", title_no: "Status", description_no: "Helsebildet for syn: poller, vedlikehold og hva som er koblet inn. Kun koder, tall og tidspunkt, aldri bilder eller innhold." },
  { id: "cameras", title_no: "Kameraer", description_no: "Kamerakildene i valgt rom. Velg rom først: et kamera hører til ett rom. Flaten viser aldri bilder." },
  { id: "last_seen", title_no: "Sist sett", description_no: "Hvor en gjenstand sist ble sett. Bygger kun på kamerahendelser; rom er kameraets plassering og modellklassifiseringen er ubetrodd." },
  { id: "inventory", title_no: "Inventar", description_no: "Gjenstander sett per rom, med sikkerhet som avtar over tid. Etikettene er modellutdata (ubetrodd)." },
  { id: "retention", title_no: "Oppbevaring", description_no: "Hvor lenge hendelser og bilder beholdes i valgt rom. Nye vinduer gjelder data som skrives etter endringen." }
];

const GONE: Readonly<Record<string, string>> = { camera_not_found: "Kameraet finnes ikke (det kan allerede være fjernet, eller ligge i et annet rom). Oppdater listen under «Kameraer»." };
const CAPTURE_ERRORS: Readonly<Record<string, string>> = {
  ...GONE,
  camera_disabled: "Kameraet er slått av. Slå det på med «Endre» før du ber om bilde.",
  camera_not_iphone: "Bare iPhone-kameraer kan be om bilde.",
  camera_policy_discard: "Kameraets policy forkaster bilder. Endre policyen før du ber om bilde.",
  too_many_pending: `Det venter allerede ${CAPTURE_MAX_PENDING_PER_CAMERA} forespørsler for dette kameraet. Vent til en er levert eller utløpt.`
};

const RETENTION_ERRORS: Readonly<Record<string, string>> = {
  retention_changed: "Verdiene er endret siden du så dem. Vinduene er hentet på nytt: se over de gjeldende verdiene og prøv igjen."
};

const RETENTION_DETAILS: readonly OwnerUiReplyDetail[] = [
  { reply_key: "shortened", label_no: "Blir kortere", values_no: { retention_days: "hendelser og inventar", snapshot_retention_days: "bilder" } },
  { reply_key: "affects_existing", label_no: "Kan også slette eksisterende", values_no: { signal_situations: "avledede kamera-situasjoner, også åpne og sikkerhetsvarsler" } }
];

function cameraFields(): OwnerUiField[] {
  const triggers = shape.trigger_entities.unwrap();
  return [
    { name: "label", kind: "text", label_no: "Navn", required: false, max_length: shape.label.maxLength ?? 80 },
    { name: "zone_kind", kind: "enum", label_no: "Sone", required: false, options: options(shape.zone_kind.options, ZONE_LABELS_NO) },
    { name: "route_policy", kind: "enum", label_no: "Bildepolicy", required: false, options: options(shape.route_policy.options, POLICY_LABELS_NO) },
    { name: "cooldown_seconds", kind: "number", label_no: "Nedkjøling i sekunder", required: false, min: shape.cooldown_seconds.unwrap().minValue ?? 5, max: shape.cooldown_seconds.unwrap().maxValue ?? 3600 },
    { name: "enabled", kind: "boolean", label_no: "Aktiv", required: false },
    {
      name: "trigger_entities", kind: "string_list", label_no: "Utløsere (Home Assistant)", required: false, max_items: triggers._def.maxLength?.value ?? 8, max_length: triggers.element.maxLength ?? 200,
      help_no: "Entiteter som utløser et øyeblikksbilde (binary_sensor., event. eller alarm_control_panel.), skilt med komma eller mellomrom. iPhone har ingen."
    }
  ];
}

function presentations(): Readonly<Record<string, Presentation>> {
  const cameraRow: OwnerUiRowBinding = { source_action: "vision.cameras.list", map: { camera_id: "camera_id" } };
  const fromRow = (field: OwnerUiField): OwnerUiField => ({ ...field, default_from_row: { key: field.name } });
  const cameraId: OwnerUiField = { name: "camera_id", kind: "text", label_no: "Kamera-id", required: true, max_length: 200 };
  const [label, zone, policy, cooldown, enabled, triggerList] = cameraFields() as [OwnerUiField, OwnerUiField, OwnerUiField, OwnerUiField, OwnerUiField, OwnerUiField];
  const captureTtl: OwnerUiField = {
    name: "ttl_seconds", kind: "number", label_no: "Gyldig i sekunder", required: false, min: CAPTURE_MIN_TTL_MS / 1000, max: CAPTURE_MAX_TTL_MS / 1000,
    help_no: `Tomt = ${CAPTURE_DEFAULT_TTL_MS / 1000} sekunder.`
  };
  return {
    status: {
      section: "status", label_no: "Status", description_no: "Er polleren i gang, når gikk siste runde og vedlikeholdet, og hva er koblet inn.", fields: [], auto_load: true, reversible: true,
      result: { view: "detail", path: "data" }
    },
    cameras_list: {
      section: "cameras", label_no: "Kameraer", description_no: "Kameraene i valgt rom.", fields: [], auto_load: true, reversible: true,
      result: {
        view: "table", path: "data.cameras", empty_no: "Ingen kameraer i dette rommet.",
        columns: [
          { key: "label", label_no: "Navn" }, { key: "source_type", label_no: "Type" }, { key: "source_ref", label_no: "Kilde", kind: "code" }, { key: "zone_kind", label_no: "Sone" }, { key: "route_policy", label_no: "Bildepolicy" },
          { key: "enabled", label_no: "Aktiv", kind: "bool" }, { key: "cooldown_seconds", label_no: "Nedkjøling (s)" }, { key: "trigger_entities", label_no: "Utløsere", kind: "code" }, { key: "room_id", label_no: "Rom-id", kind: "code" },
          { key: "updated_at", label_no: "Endret", kind: "time" }, { key: "camera_id", label_no: "Id", kind: "code" }
        ]
      }
    },
    camera_register: {
      section: "cameras", label_no: "Nytt kamera", description_no: "Registrer en kamerakilde. Det finnes ingen standardpolicy: du velger selv hva Jarvis får gjøre med bilder. Arbeidsplass- og delte soner kan aldri lagre bilder.",
      reversible: true, rollback_no: "Fjern kameraet igjen. Det sletter kameraets bilder; hendelser som alt er lagret beholdes til sin oppbevaringstid.", preview_action: "vision.cameras.list",
      error_texts: { camera_already_registered: "Kilden er allerede registrert i dette rommet." }, unknown_hint_no: "",
      fields: [
        { ...label, required: true },
        { name: "source_type", kind: "enum", label_no: "Type", required: true, options: options(shape.source_type.options, SOURCE_LABELS_NO) },
        { name: "source_ref", kind: "text", label_no: "Kilde", required: true, max_length: shape.source_ref.maxLength ?? 200, help_no: "Home Assistant: kameraets entity_id (camera.…). iPhone: enhetens id." },
        triggerList,
        { name: "room_id", kind: "text", label_no: "Rom-id (valgfritt)", required: false, max_length: shape.room_id.unwrap().maxLength ?? 200, help_no: "Id til et rom som finnes i Jarvis. Ukjent rom avvises." },
        { ...zone, required: true },
        { ...policy, required: true },
        { ...cooldown, help_no: "Tomt = 30 sekunder." },
        { ...enabled, help_no: "Tomt = ja." }
      ],
      result: { view: "detail", path: "data" }
    },
    camera_update: {
      section: "cameras", label_no: "Endre", description_no: "Endre navn, sone, bildepolicy, nedkjøling, av/på eller utløsere. Bare felt du endrer sendes.", reversible: true,
      rollback_no: "Sett de forrige verdiene tilbake med «Endre». Hendelser og bilder som er lagret i mellomtiden beholder sitt utløp.", preview_action: "vision.cameras.list", error_texts: GONE, unknown_hint_no: "",
      row_binding: { ...cameraRow, form: true, only_changed: true },
      fields: [cameraId, fromRow(label), fromRow(zone), fromRow(policy), fromRow(cooldown), fromRow(enabled), fromRow(triggerList)],
      result: { view: "detail", path: "data" }
    },
    camera_remove: {
      section: "cameras", label_no: "Fjern", description_no: "Sletter kameraet og bildene dets. Hendelser, inventar og vektorer beholdes til sin egen oppbevaringstid. Du må skrive kameraets id for å bekrefte.",
      reversible: false, rollback_no: "Kan ikke angres: bildene slettes. Kameraet kan registreres på nytt.", destructive: true, preview_action: "vision.cameras.list", error_texts: GONE, unknown_hint_no: "", row_binding: cameraRow,
      fields: [cameraId], result: { view: "detail", path: "data" }
    },
    capture_request: {
      section: "cameras", label_no: "Be om bilde", description_no: "Ber iPhone-en ta ett bilde, som analyseres lokalt og behandles etter kameraets policy. Forespørselen utløper av seg selv; det finnes ingen avbryt-rute.",
      reversible: false, rollback_no: "Det finnes ingen avbryt-rute: forespørselen utløper av seg selv (senest etter 15 minutter).", idempotency_key: true, error_texts: CAPTURE_ERRORS, preview_action: "vision.cameras.list",
      unknown_hint_no: "Forespørselen kan være opprettet. Den utløper av seg selv, og et nytt trykk lager en NY forespørsel.",
      row_binding: { ...cameraRow, form: true, when: { key: "source_type", equals: "iphone" } },
      fields: [cameraId, captureTtl], result: { view: "detail", path: "data" }
    },
    last_seen: {
      section: "last_seen", label_no: "Søk", description_no: "Hvor ble en gjenstand sist sett? Svaret har forbehold (kun kamerahendelser, rom = kameraets plassering, ubetrodd modellklassifisering).", reversible: true, external_text: true,
      fields: [{ name: "query", kind: "text", label_no: "Gjenstand", required: true, max_length: 200, help_no: "For eksempel: nøkler." }],
      result: { view: "detail", path: "data" }
    },
    inventory: {
      section: "inventory", label_no: "Inventar", description_no: "Gjenstander i inventaret, eventuelt for ett rom.", reversible: true, external_text: true, auto_load: true,
      fields: [{ name: "room_id", kind: "text", label_no: "Rom-id (valgfritt)", required: false, max_length: 200 }],
      result: {
        view: "table", path: "data.items", empty_no: "Ingen gjenstander.",
        columns: [
          { key: "object_label", label_no: "Gjenstand (ubetrodd)" }, { key: "room_name", label_no: "Rom" }, { key: "present", label_no: "Til stede", kind: "bool" }, { key: "effective_confidence", label_no: "Sikkerhet nå" },
          { key: "seen_count", label_no: "Antall ganger" }, { key: "last_seen_at", label_no: "Sist sett", kind: "time" }, { key: "expires_at", label_no: "Utløper", kind: "time" }
        ]
      }
    },
    retention_get: {
      section: "retention", label_no: "Gjeldende vinduer", description_no: "Vinduene for valgt rom.", fields: [], auto_load: true, reversible: true,
      result: {
        view: "table", path: "data.retention", single_row: true,
        columns: [
          { key: "memory_space", label_no: "Rom" }, { key: "configured", label_no: "Egen innstilling", kind: "bool" }, { key: "retention_days", label_no: "Hendelser (døgn)" },
          { key: "snapshot_retention_days", label_no: "Bilder (døgn, tomt = standard)" }, { key: "effective_snapshot_retention_days", label_no: "Gjeldende bildevindu" }, { key: "applies_to", label_no: "Gjelder" },
          { key: "affects_existing", label_no: "Kan berøre eksisterende", kind: "code" }, { key: "updated_at", label_no: "Endret", kind: "time" }
        ]
      }
    },
    retention_set: {
      section: "retention", label_no: "Endre oppbevaring", description_no: "Sett vinduene for valgt rom. Blir et vindu kortere, ber serveren om skrevet bekreftelse.", reversible: false,
      rollback_no: "Sett vinduet tilbake med «Endre oppbevaring». Data som alt har utløpt eller er slettet, kommer ikke tilbake.", preview_action: "vision.retention.get", confirm_details: RETENTION_DETAILS, unknown_hint_no: "",
      // WP-LEDGERH1: vinduene eieren så sendes med, så to enheter aldri stille overskriver hverandre (409 `retention_changed`).
      row_binding: { source_action: "vision.retention.get", map: {}, form: true, expect: { expected_retention_days: "retention_days", expected_snapshot_retention_days: "snapshot_retention_days" } },
      error_texts: RETENTION_ERRORS,
      fields: [
        {
          name: "retention_days", kind: "number", label_no: "Hendelser og inventar (døgn)", required: true, min: MIN_RETENTION_DAYS, max: MAX_RETENTION_DAYS, default_from_row: { key: "retention_days" },
          help_no: `Standard er ${DEFAULT_RETENTION_DAYS}.`
        },
        {
          name: "snapshot_retention_days", kind: "number", label_no: "Bilder (døgn)", required: false, empty_as_null: true, min: MIN_RETENTION_DAYS, max: MAX_SNAPSHOT_RETENTION_DAYS, default_from_row: { key: "snapshot_retention_days" },
          help_no: `Tomt = standard (${DEFAULT_SNAPSHOT_RETENTION_DAYS}, aldri lengre enn hendelsene).`
        }
      ],
      result: { view: "detail", path: "data" }
    }
  };
}

function actionOf(path: string, spec: RouteSpec, present: Presentation): OwnerSurfaceAction {
  const capability = CLASS_BY_ACTION[spec.action];
  if (capability === undefined) throw new Error(`owner_ui_class_missing:${spec.action}`);
  const mode = spec.access === "owner_read" ? "read" : "write";
  const destructive = present.destructive === true;
  const keyed = typedConfirmOf(spec.keys);
  assertRouteKeys(spec.action, spec.keys, present.fields, [keyed?.flag_key, keyed?.echo_key, present.idempotency_key === true ? "idempotency_key" : undefined, ...Object.keys(present.row_binding?.expect ?? {})]);
  return {
    id: actionIdOf("vision", PREFIX, path), endpoint: path, label_no: present.label_no, description_no: present.description_no, body: {}, fields: present.fields, wrap: "top_level", mode,
    capability_class: capability, step_up: spec.access === "owner_write", reversible: present.reversible,
    ...(mode === "write" && present.rollback_no !== undefined ? { rollback_no: present.rollback_no } : {}),
    destructive, confirm: confirmLevel(mode, capability, destructive), ...(mode === "write" && keyed !== undefined ? { typed_confirm: keyed } : {}),
    idempotency_key: present.idempotency_key === true, output_trust: present.external_text === true ? "untrusted" : "internal", result: present.result,
    ...(present.row_binding !== undefined ? { row_binding: present.row_binding } : {}), ...(present.preview_action !== undefined ? { preview_action: present.preview_action } : {}),
    ...(present.error_texts !== undefined ? { error_texts: present.error_texts } : {}),
    ...(mode === "write" && refusedUnderLockdown(path) ? { under_lockdown: "refused" as const } : {}),
    ...(present.confirm_details !== undefined ? { confirm_details: present.confirm_details } : {}),
    ...(present.unknown_hint_no !== undefined ? { unknown_hint_no: present.unknown_hint_no } : {})
  };
}

/** Bygger flaten ÉN gang ved oppstart. Kaster `owner_ui_*` hvis en eierrute mangler presentasjon eller klasse, eller et felt ikke hører til ruten (aldri en halvferdig flate). */
export function buildVisionSurface(input: VisionSurfaceInput): OwnerSurface {
  const present = presentations();
  const actions: OwnerSurfaceAction[] = [];
  const sectionOf = new Map<string, string>();
  const autoLoad = new Set<string>();
  for (const [path, spec] of Object.entries(ROUTES)) {
    if (spec.access === "device") continue; // enhetens egne ruter (opptakskø og opplasting) kalles aldri av eierflaten
    if (spec.action === "status" && !input.status) continue;
    if ((spec.action === "retention_get" || spec.action === "retention_set") && !input.retention) continue;
    const presentation = present[spec.action];
    if (presentation === undefined) throw new Error(`owner_ui_presentation_missing:${spec.action}`);
    const action = actionOf(path, spec, presentation);
    actions.push(action);
    sectionOf.set(action.id, presentation.section);
    if (presentation.auto_load === true) autoLoad.add(action.id);
  }
  const sections: OwnerUiSection[] = SECTIONS.map((section) => {
    const ids = actions.filter((action) => sectionOf.get(action.id) === section.id).map((action) => action.id);
    return { id: section.id, title_no: section.title_no, description_no: section.description_no, action_ids: ids, auto_load: ids.filter((id) => autoLoad.has(id)) };
  }).filter((section) => section.action_ids.length > 0);
  return {
    id: "vision", title_no: "Syn", spaces: spacesOf(), sections, actions,
    description_no: "Eierens flate for kameraer, «sist sett», inventar og oppbevaring. Flaten viser aldri bilder og utfører ingenting selv: den kaller de samme rutene som API-et."
  };
}
