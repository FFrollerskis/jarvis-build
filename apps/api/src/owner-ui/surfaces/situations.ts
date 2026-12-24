import { SIGNAL_EVENT_TYPES, SIGNAL_SOURCES, SOURCE_SPACES } from "@jarvis/situations";
import { ROUTES, type RouteSpec } from "../../situation-signal-routes.ts";
import {
  confirmLevel,
  type OwnerSurface, type OwnerSurfaceAction, type OwnerUiCapabilityClass, type OwnerUiField, type OwnerUiOption, type OwnerUiResultSpec, type OwnerUiRowBinding, type OwnerUiSection, type OwnerUiSpace, type OwnerUiTypedConfirm
} from "../contract.ts";

/**
 * WP-UI1 (UI1a): flaten «Situasjoner» (`/owner#situations`). ALT her er AVLEDET fra de to eksisterende kildene, aldri kopiert for hånd (en test låser at de ikke kan drive fra hverandre):
 *   - ruteTABELLEN i `situation-signal-routes.ts` (`ROUTES`): hvilke ruter som finnes, lese/skrive (`access`), handlingsnavn og tillatte kroppsfelt. Step-up er `access === "owner_write"` (nøyaktig det ruten selv håndhever).
 *   - VERKTØYDEFINISJONENE (`situationSignalsToolDefinitions`): risikoklasse, angrebarhet, tilbakerulling og tillit (`output_trust`).
 *   - kilde-/hendelses-/rommengdene i `@jarvis/situations` (`SIGNAL_SOURCES`, `SIGNAL_EVENT_TYPES`, `SOURCE_SPACES`).
 * Det eneste som står her for hånd er PRESENTASJONEN (norske tekster, feltrekkefølge, kolonner). En rute uten presentasjon, eller et verktøy uten definisjon, gir en feil ved bygging (flaten da meldes som `catalog_build_failed`
 * og vises ikke) - aldri en halvferdig flate. D-Q10: flaten er et kontrollsenter som kaller de SAMME rutene; den utfører ingenting selv og har ingen autonom ACT.
 */
export interface OwnerUiToolMeta {
  readonly tool_id: string;
  readonly action: string;
  readonly capability_class: OwnerUiCapabilityClass;
  readonly reversible: boolean;
  readonly rollback_procedure: string;
  readonly output_trust: string;
}

export interface SituationsSurfaceInput {
  /** Verktøydefinisjonene klassen/angrebarheten/tilliten avledes fra (strukturelt: `ToolDefinition` oppfyller dette). */
  readonly tools: readonly OwnerUiToolMeta[];
  /** Tilbakemelding/tuning slått på (`deps.situationSignals.feedback !== undefined`): uten den finnes de tre rutene ikke og kommer heller ikke i katalogen. */
  readonly feedback: boolean;
}

const PREFIX = "/situations/signals/";
const TOOL_ID = "situations";
/** Handlinger som fjerner eller tilbakestiller noe: alltid TYPET bekreftelse. En test låser at ingen rute med slikt navn mangler her. */
const DESTRUCTIVE_ACTIONS: readonly string[] = ["remove_subscription", "reset_rule_tuning"];

const SOURCE_LABELS_NO: Readonly<Record<string, string>> = {
  home_assistant: "Hjem (Home Assistant)", vision: "Kamera", health: "Helse", incident: "Hendelser (driftsavvik)", communications: "Kommunikasjon", business: "Forretning"
};
const EVENT_LABELS_NO: Readonly<Record<string, string>> = {
  door_open_too_long: "Dør åpen for lenge", water_leak: "Vannlekkasje", alarm_triggered: "Alarm utløst", power_over_limit: "Effekt over grense",
  motion_detected: "Bevegelse oppdaget", person_present: "Person til stede", doorbell_event: "Ringeklokke", security_alert: "Sikkerhetsvarsel", opening_detected: "Åpning oppdaget", package_detected: "Pakke oppdaget",
  resting_heart_rate_deviation: "Avvik i hvilepuls", sleep_duration_deviation: "Avvik i søvnlengde", activity_deviation: "Avvik i aktivitet", incident_active: "Aktiv hendelse"
};
const SPACE_LABELS_NO: Readonly<Record<string, string>> = { home: "Hjem", health: "Helse", business: "Forretning" };
const SPACE_ORDER: readonly string[] = ["home", "health", "business"];

const option = (value: string, labels: Readonly<Record<string, string>>): OwnerUiOption => ({ value, label_no: labels[value] ?? value });

/** Rommene et grant kan være scopet til for denne flaten: de rommene en kilde kan bo i (`SOURCE_SPACES`), i fast rekkefølge. Rommet kommer likevel alltid fra grantet, aldri fra en kropp. */
function spacesOf(): OwnerUiSpace[] {
  const used = Object.values(SOURCE_SPACES).flat() as string[];
  const ordered = [...SPACE_ORDER.filter((id) => used.includes(id)), ...used.filter((id, i) => !SPACE_ORDER.includes(id) && used.indexOf(id) === i)];
  return ordered.map((id) => ({ id, label_no: SPACE_LABELS_NO[id] ?? id }));
}

/** Kilder som faktisk har hendelsestyper (communications/business har bevisst ingen), per rom. */
function sourcesBySpace(spaces: readonly OwnerUiSpace[]): Record<string, OwnerUiOption[]> {
  const out: Record<string, OwnerUiOption[]> = {};
  for (const space of spaces) {
    out[space.id] = SIGNAL_SOURCES.filter((source) => (SOURCE_SPACES[source] as readonly string[]).includes(space.id) && SIGNAL_EVENT_TYPES[source].length > 0).map((source) => option(source, SOURCE_LABELS_NO));
  }
  return out;
}

function eventTypesBySource(): Record<string, OwnerUiOption[]> {
  const out: Record<string, OwnerUiOption[]> = {};
  for (const source of SIGNAL_SOURCES) {
    if (SIGNAL_EVENT_TYPES[source].length > 0) out[source] = (SIGNAL_EVENT_TYPES[source] as readonly string[]).map((type) => option(type, EVENT_LABELS_NO));
  }
  return out;
}

interface Presentation {
  readonly section: string;
  readonly label_no: string;
  readonly description_no: string;
  readonly fields: readonly OwnerUiField[];
  readonly result: OwnerUiResultSpec;
  readonly auto_load?: true;
  /** Kilden til handlingens tekst er utenfor Jarvis (kildenavn, entitets-id-er, modelltekst): vises alltid som ubetrodd data, uansett hva verktøydefinisjonen sier. */
  readonly external_text?: true;
  readonly row_binding?: OwnerUiRowBinding;
  /** Skriving som gjør at eieren kan stemme av resultatet mot tilstanden (lesehandlingen som viser den). */
  readonly preview_action?: string;
  /** Skrevet bekreftelse når ruten selv ikke har et `confirm_*`-felt: feltet eieren må skrive (kun klientside). */
  readonly typed_field?: string;
  /** Tekster for rutens domenekoder ved 404 (rutetabellens egne koder; se `situation-signal-routes.ts`). */
  readonly error_texts?: Readonly<Record<string, string>>;
}

const SUBSCRIPTION_GONE: Readonly<Record<string, string>> = { subscription_not_found: "Abonnementet finnes ikke (det kan allerede være fjernet). Oppdater listen under «Abonnementer»." };
const SITUATION_UNKNOWN: Readonly<Record<string, string>> = { situation_not_found: "Situasjonen finnes ikke. Kontroller id-en (du finner den i signalloggen)." };

const SECTIONS: readonly { readonly id: string; readonly title_no: string; readonly description_no: string }[] = [
  { id: "status", title_no: "Status", description_no: "Hendelsesløperen: i gang eller ikke, og hva siste tikk gjorde (tellere, aldri innhold)." },
  { id: "subscriptions", title_no: "Abonnementer", description_no: "Hva som får mate situasjonsmotoren. Uten abonnement forkastes signalet. Velg rom først: et abonnement hører til ett rom." },
  { id: "log", title_no: "Signallogg", description_no: "Minimerte fakta om signalene som er behandlet (aldri rå kildedata)." },
  { id: "assessments", title_no: "Vurdering", description_no: "Modellens vurdering av en situasjon. Teksten er ubetrodd modellutdata." },
  { id: "simulation", title_no: "Simulering", description_no: "Kontrafaktisk «hva om» over registrerte hendelser. Ingen sideeffekt." },
  { id: "quiet_bypass", title_no: "Stilletid-unntak", description_no: "Om sikkerhetssignaler får bryte stille timer." },
  { id: "learning", title_no: "Læring", description_no: "Tilbakemelding (nyttig/støy) justerer regelterskler innenfor harde grenser. Alt kan tilbakestilles." }
];

function presentations(spaces: readonly OwnerUiSpace[]): Readonly<Record<string, Presentation>> {
  const subscriptionRow: OwnerUiRowBinding = { source_action: "situations.subscriptions.list", map: { subscription_id: "subscription_id" } };
  const idField = (name: string, label_no: string, max: number, required: boolean, help_no?: string): OwnerUiField => ({ name, kind: "text", label_no, required, max_length: max, ...(help_no !== undefined ? { help_no } : {}) });
  return {
    get_signal_status: {
      section: "status", label_no: "Status", description_no: "Er hendelsesløperen i gang, og hva gjorde siste tikk (antall lest, evaluert og ignorert; aldri innhold).", fields: [], auto_load: true,
      result: { view: "detail", path: "data" }
    },
    list_subscriptions: {
      section: "subscriptions", label_no: "Abonnementer", description_no: "Abonnementene i valgt rom: kilde, hendelsestype, filter og på/av.", fields: [], auto_load: true,
      result: {
        view: "table", path: "data.subscriptions", empty_no: "Ingen abonnementer i dette rommet.",
        columns: [
          { key: "subscription_id", label_no: "Id", kind: "code" }, { key: "source", label_no: "Kilde" }, { key: "event_type", label_no: "Hendelsestype" },
          { key: "enabled", label_no: "På", kind: "bool" }, { key: "filter", label_no: "Filter", kind: "code" }, { key: "updated_at", label_no: "Oppdatert", kind: "time" }
        ]
      }
    },
    subscribe: {
      section: "subscriptions", label_no: "Nytt abonnement", description_no: "Registrer (eller slå på) et abonnement for en kilde og hendelsestype med et lukket filter. Uten abonnement forkastes signalet.", preview_action: "situations.subscriptions.list",
      fields: [
        { name: "source", kind: "enum", label_no: "Kilde", required: true, options_by: { field: "$space", map: sourcesBySpace(spaces) } },
        { name: "event_type", kind: "enum", label_no: "Hendelsestype", required: true, options_by: { field: "source", map: eventTypesBySource() } },
        {
          name: "filter", kind: "json", label_no: "Filter (JSON)", required: false, max_length: 2000,
          help_no: "Lukket filter, tomt = {}. Hjem: {\"entities\":[{\"entity_id\":\"binary_sensor.eksempel\",\"role\":\"door\"}]} (roller: door, window, garage_door, gate, opening, leak, alarm, power; power krever limit_w). Kamera: {} eller {\"night_hours_utc\":{\"start\":22,\"end\":6}}. Helse: {\"person_id\":\"DIN-EGEN-PERSON-ID\"}. Hendelser: {}."
        },
        { name: "enabled", kind: "boolean", label_no: "På", required: false, default: true }
      ],
      result: { view: "detail", path: "data" }
    },
    set_subscription_enabled: {
      section: "subscriptions", label_no: "Slå av/på", description_no: "Slå ett abonnement av eller på.", preview_action: "situations.subscriptions.list", row_binding: subscriptionRow, error_texts: SUBSCRIPTION_GONE,
      fields: [idField("subscription_id", "Abonnements-id", 200, true), { name: "enabled", kind: "boolean", label_no: "På", required: true, default_from_row: { key: "enabled", negate: true } }],
      result: { view: "detail", path: "data" }
    },
    remove_subscription: {
      section: "subscriptions", label_no: "Fjern", description_no: "Fjern ett abonnement. Situasjonene og loggen består. Du må skrive abonnementets id for å bekrefte.", preview_action: "situations.subscriptions.list", row_binding: subscriptionRow, error_texts: SUBSCRIPTION_GONE,
      fields: [idField("subscription_id", "Abonnements-id", 200, true)],
      result: { view: "detail", path: "data" }
    },
    list_signals: {
      section: "log", label_no: "Hent signallogg", description_no: "Signalloggen (minimerte fakta). Tekst fra kildene vises som ubetrodd data.", external_text: true,
      fields: [
        idField("situation_id", "Situasjons-id", 200, false, "Valgfritt: vis kun denne situasjonen."),
        { name: "source", kind: "enum", label_no: "Kilde", required: false, options: SIGNAL_SOURCES.map((source) => option(source, SOURCE_LABELS_NO)) },
        { name: "limit", kind: "number", label_no: "Antall (1-200)", required: false, min: 1, max: 200, default: 50 }
      ],
      result: {
        view: "table", path: "data.signals", empty_no: "Ingen signaler funnet.",
        columns: [
          { key: "occurred_at", label_no: "Tidspunkt", kind: "time" }, { key: "source", label_no: "Kilde" }, { key: "event_type", label_no: "Hendelsestype" }, { key: "situation_id", label_no: "Situasjon", kind: "code" },
          { key: "outcome", label_no: "Utfall" }, { key: "stage_after", label_no: "Trinn" }, { key: "priority", label_no: "Prioritet" }, { key: "notified", label_no: "Varslet", kind: "bool" }, { key: "facts", label_no: "Fakta", kind: "code" }
        ]
      }
    },
    list_assessments: {
      section: "assessments", label_no: "Hent vurderinger", description_no: "Modellens vurderinger for en situasjon. Teksten er ubetrodd modellutdata: den vises som sitert data og tolkes aldri som instruks.", external_text: true,
      fields: [idField("situation_id", "Situasjons-id", 200, true)],
      result: {
        view: "table", path: "data.assessments", empty_no: "Ingen vurderinger for denne situasjonen.",
        columns: [
          { key: "created_at", label_no: "Tidspunkt", kind: "time" }, { key: "status", label_no: "Status" }, { key: "category", label_no: "Kategori" }, { key: "priority_hint", label_no: "Prioritetsforslag" },
          { key: "explanation", label_no: "Forklaring (ubetrodd)" }, { key: "model", label_no: "Modell" }
        ]
      }
    },
    get_situation_simulation: {
      section: "simulation", label_no: "Kjør simulering", description_no: "Kontrafaktisk simulering over registrerte hendelser. Ingen sideeffekt; bevis med antakelser og forbehold.", error_texts: SITUATION_UNKNOWN,
      fields: [idField("situation_id", "Situasjons-id", 200, true)],
      result: { view: "detail", path: "data" }
    },
    set_critical_quiet_bypass: {
      section: "quiet_bypass", label_no: "Sett stilletid-unntak", description_no: "Velg om sikkerhetssignaler (vannlekkasje, utløst alarm) får bryte stille timer. Standard er nei.",
      fields: [{ name: "enabled", kind: "boolean", label_no: "Sikkerhetssignaler får bryte stille timer", required: true }],
      result: { view: "detail", path: "data" }
    },
    get_rule_tuning: {
      section: "learning", label_no: "Regelterskler", description_no: "Regelterskler: standard, harde grenser og gjeldende verdi etter tilbakemelding.", fields: [], auto_load: true,
      result: {
        view: "table", path: "data.rules", empty_no: "Ingen regler.",
        columns: [
          { key: "rule_key", label_no: "Regel", kind: "code" }, { key: "name", label_no: "Terskel" }, { key: "effective", label_no: "Gjeldende" }, { key: "default_value", label_no: "Standard" }, { key: "min", label_no: "Min" }, { key: "max", label_no: "Maks" },
          { key: "tuned", label_no: "Justert", kind: "bool" }, { key: "last_changed_at", label_no: "Endret", kind: "time" }, { key: "reason", label_no: "Årsak" }
        ]
      }
    },
    record_feedback: {
      section: "learning", label_no: "Send tilbakemelding", description_no: "Gi tilbakemelding på en situasjon. Tre like svar på rad justerer regelens terskel ett steg innenfor harde grenser.", preview_action: "situations.rule_tuning",
      fields: [
        idField("situation_id", "Situasjons-id", 200, true),
        { name: "verdict", kind: "enum", label_no: "Vurdering", required: true, options: [{ value: "useful", label_no: "Nyttig" }, { value: "noise", label_no: "Støy" }] }
      ],
      result: { view: "detail", path: "data" }
    },
    reset_rule_tuning: {
      section: "learning", label_no: "Tilbakestill", description_no: "Tilbakestill én regel til standardterskel. En ny tilbakemelding kan justere den igjen. Du må skrive regelnøkkelen for å bekrefte.", preview_action: "situations.rule_tuning", typed_field: "rule_key",
      row_binding: { source_action: "situations.rule_tuning", map: { rule_key: "rule_key" }, when: { key: "tuned", equals: true } },
      fields: [idField("rule_key", "Regelnøkkel", 100, true)],
      result: { view: "detail", path: "data" }
    }
  };
}

/** `/situations/signals/subscriptions/set-enabled` -> `situations.subscriptions.set_enabled`. */
export function situationActionId(path: string): string {
  if (!path.startsWith(PREFIX)) throw new Error(`owner_ui_route_outside_surface:${path.slice(0, 80)}`);
  return `situations.${path.slice(PREFIX.length).replace(/\//g, ".").replace(/-/g, "_")}`;
}

/** Skrevet bekreftelse AVLEDET fra rutens egne bekreftelsesnøkler (`confirm` + `confirm_<felt>`): ruten krever selv at kroppen gjentar ressurs-id-en. */
function typedConfirmOf(keys: readonly string[]): OwnerUiTypedConfirm | undefined {
  const echoKey = keys.find((key) => key.startsWith("confirm_"));
  if (echoKey === undefined) return undefined;
  const echoField = echoKey.slice("confirm_".length);
  if (!keys.includes(echoField)) return undefined;
  return { ...(keys.includes("confirm") ? { flag_key: "confirm" } : {}), echo_key: echoKey, echo_field: echoField };
}

function metaFor(tools: readonly OwnerUiToolMeta[], action: string): OwnerUiToolMeta {
  const hit = tools.find((tool) => tool.tool_id === TOOL_ID && tool.action === action);
  if (hit === undefined) throw new Error(`owner_ui_tool_definition_missing:${action}`);
  return hit;
}

function actionOf(path: string, spec: RouteSpec, tools: readonly OwnerUiToolMeta[], present: Presentation): OwnerSurfaceAction {
  const meta = metaFor(tools, spec.action);
  const mode = spec.access === "owner_read" ? "read" : "write";
  const destructive = DESTRUCTIVE_ACTIONS.includes(spec.action);
  const keyed = typedConfirmOf(spec.keys);
  const typed = keyed ?? (destructive && present.typed_field !== undefined ? { echo_field: present.typed_field } : undefined);
  const covered = new Set<string>(present.fields.map((field) => field.name));
  const uncovered = spec.keys.filter((key) => !covered.has(key) && key !== keyed?.flag_key && key !== keyed?.echo_key);
  if (uncovered.length > 0) throw new Error(`owner_ui_route_key_without_field:${spec.action}:${uncovered.join(",").slice(0, 80)}`);
  const extra = [...covered].filter((name) => !spec.keys.includes(name));
  if (extra.length > 0) throw new Error(`owner_ui_field_not_a_route_key:${spec.action}:${extra.join(",").slice(0, 80)}`);
  const untrusted = meta.output_trust === "untrusted" || present.external_text === true;
  return {
    id: situationActionId(path), endpoint: path, label_no: present.label_no, description_no: present.description_no, body: {}, fields: present.fields, wrap: "top_level", mode,
    capability_class: meta.capability_class, step_up: spec.access === "owner_write", reversible: meta.reversible,
    ...(mode === "write" ? { rollback_no: meta.rollback_procedure } : {}),
    destructive, confirm: confirmLevel(mode, meta.capability_class, destructive), ...(mode === "write" && typed !== undefined ? { typed_confirm: typed } : {}),
    idempotency_key: false, output_trust: untrusted ? "untrusted" : "internal", result: present.result,
    ...(present.row_binding !== undefined ? { row_binding: present.row_binding } : {}), ...(present.preview_action !== undefined ? { preview_action: present.preview_action } : {}),
    ...(present.error_texts !== undefined ? { error_texts: present.error_texts } : {})
  };
}

/** Bygger flaten ÉN gang ved oppstart. Kaster `owner_ui_*` hvis en rute mangler presentasjon/verktøydefinisjon eller et felt ikke hører til ruten (aldri en halvferdig flate). */
export function buildSituationsSurface(input: SituationsSurfaceInput): OwnerSurface {
  const spaces = spacesOf();
  const present = presentations(spaces);
  const actions: OwnerSurfaceAction[] = [];
  const sectionOf = new Map<string, string>();
  const autoLoad = new Set<string>();
  for (const [path, spec] of Object.entries(ROUTES)) {
    if (spec.feedback === true && !input.feedback) continue; // ruten finnes ikke uten tilbakemeldingsflagget (404): den hører ikke hjemme i katalogen
    const presentation = present[spec.action];
    if (presentation === undefined) throw new Error(`owner_ui_presentation_missing:${spec.action}`);
    const action = actionOf(path, spec, input.tools, presentation);
    actions.push(action);
    sectionOf.set(action.id, presentation.section);
    if (presentation.auto_load === true) autoLoad.add(action.id);
  }
  const sections: OwnerUiSection[] = SECTIONS.map((section) => {
    const ids = actions.filter((action) => sectionOf.get(action.id) === section.id).map((action) => action.id);
    return { id: section.id, title_no: section.title_no, description_no: section.description_no, action_ids: ids, auto_load: ids.filter((id) => autoLoad.has(id)) };
  }).filter((section) => section.action_ids.length > 0);
  return {
    id: "situations", title_no: "Situasjoner", spaces, sections, actions,
    description_no: "Eierens egen flate for det samlede hendelsesabonnementet: status, abonnementer, logg, vurdering, simulering, stilletid-unntak og læring. Flaten kaller de samme rutene som API-et; den utfører ingenting selv."
  };
}
