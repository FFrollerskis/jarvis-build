import { TASK_FAMILIES, UNKNOWN_TASK_FAMILY } from "@jarvis/contracts";
import { EXPERIENCE_LEDGER_ACTIONS, EXPERIENCE_LEDGER_PATH, EXPERIENCE_LEDGER_READ_KEYS, ROUTES, type ExperienceLedgerAction, type RouteSpec } from "../../experience-ledger-routes.ts";
import { confirmLevel, type OwnerSurface, type OwnerSurfaceAction, type OwnerUiCapabilityClass, type OwnerUiField, type OwnerUiResultSpec, type OwnerUiRowBinding, type OwnerUiTypedConfirm } from "../contract.ts";
import { assertRouteKeys, isReadRoute, refusedUnderLockdown } from "./common.ts";

/**
 * WP-CI1b: flaten «Erfaringer» (`/owner#experience`), eierens innsyn i erfaringsregisteret, rettelsen «dette stemmer ikke» og «glem». AVLEDET av rutetabellen i `experience-ledger-routes.ts` (rutene, feltene per lesehandling) og
 * nødbremse-registeret (lese/skrive). Registeret er ikke romdelt for eieren (det viser læringsrommene), så flaten har ingen romvelger. Alt som vises er referanser og lukkede trekk; ingen handling tar fritekst.
 */
const LIST_ID = "experience.list";
const STATS_ID = "experience.stats";
const FAMILY_OPTIONS = [...TASK_FAMILIES.map((family) => ({ value: family.id, label_no: family.title_no })), { value: UNKNOWN_TASK_FAMILY, label_no: "Ukjent familie" }];

interface Presentation {
  readonly id: string;
  readonly label_no: string;
  readonly description_no: string;
  readonly capability_class: OwnerUiCapabilityClass;
  readonly fields: readonly OwnerUiField[];
  readonly result: OwnerUiResultSpec;
  readonly reversible: boolean;
  readonly rollback_no?: string;
  readonly destructive?: true;
  readonly auto_load?: true;
  readonly keep_values_on_reload?: true;
  readonly row_binding?: OwnerUiRowBinding;
  readonly typed_confirm?: OwnerUiTypedConfirm;
  readonly preview_action?: string;
  readonly unknown_hint_no?: string;
  readonly error_texts?: Readonly<Record<string, string>>;
  /** Faste kroppsfelt (aldri identitet). */
  readonly body?: Readonly<Record<string, string | number | boolean>>;
}

const ID_FIELD: OwnerUiField = { name: "experience_id", kind: "text", label_no: "Erfarings-id", required: true, max_length: 36 };
const ROW: OwnerUiRowBinding = { source_action: LIST_ID, map: { experience_id: "experience_id" } };
const GONE = "Erfaringen finnes ikke lenger (kanskje allerede glemt). Oppdater listen.";

function reads(): Readonly<Record<ExperienceLedgerAction, Presentation>> {
  return {
    list: {
      id: LIST_ID, label_no: "Erfaringene", description_no: "Det Jarvis har registrert som skjedd: referanser og lukkede trekk, nyeste først, høyst 100 om gangen. Eldre vises ved å lime inn id-en til nederste rad i «Eldre enn». Lesingen endrer ingenting.", capability_class: "A", reversible: true, auto_load: true,
      keep_values_on_reload: true,
      fields: [
        { name: "task_family", kind: "enum", label_no: "Oppgavefamilie (valgfritt)", required: false, options: FAMILY_OPTIONS },
        { name: "outcome", kind: "enum", label_no: "Utfall (valgfritt)", required: false, options: [{ value: "SUCCESS", label_no: "Vellykket" }, { value: "FAILED", label_no: "Mislykket" }, { value: "UNKNOWN", label_no: "Ukjent" }] },
        { name: "limit", kind: "number", label_no: "Antall (1-100)", required: false, min: 1, max: 100, default: 25 },
        { name: "before", kind: "text", label_no: "Eldre enn (erfarings-id, valgfritt)", required: false, max_length: 36, help_no: "Id-en til nederste rad i forrige visning." }
      ],
      result: {
        view: "table", path: "data.experiences", empty_no: "Ingen erfaringer å vise.",
        columns: [
          { key: "experience_id", label_no: "Id", kind: "code" }, { key: "occurred_at", label_no: "Skjedd", kind: "time" }, { key: "task_family", label_no: "Familie" }, { key: "outcome_status", label_no: "Utfall" },
          { key: "corrected", label_no: "Rettet av deg", kind: "bool" }, { key: "memory_space_id", label_no: "Rom" }, { key: "source_id", label_no: "Kilde" }, { key: "learning_eligible", label_no: "Kan læres av", kind: "bool" }
        ]
      }
    },
    get: {
      id: "experience.get", label_no: "Detaljer", description_no: "Hele erfaringen med unnlatelser og rettelser. En ny rettelse vises her etter neste registreringsrunde, og current_outcome sier om den gjelder utfallet slik det står nå. Lesingen endrer ingenting.", capability_class: "A", reversible: true,
      fields: [ID_FIELD], row_binding: ROW, error_texts: { not_found: GONE },
      result: { view: "detail", path: "data", nested: true }
    },
    stats: {
      id: STATS_ID, label_no: "Oversikt", description_no: "Antall erfaringer per kilde og utfall, sperrede kilderader, unnlatelser og rettelser (en ny rettelse telles etter neste registreringsrunde).", capability_class: "A", reversible: true, auto_load: true,
      fields: [], result: { view: "detail", path: "data", nested: true }
    }
  };
}

function writes(): Readonly<Record<string, Presentation>> {
  return {
    correct: {
      id: "experience.correct", label_no: "Dette stemmer ikke", capability_class: "B", reversible: false, preview_action: LIST_ID, body: { confirm: true }, fields: [ID_FIELD],
      // Knappen vises kun på rader som ikke allerede er rettet (serveren sier uansett «Allerede rettet»).
      row_binding: { ...ROW, when: { key: "corrected", equals: false } },
      description_no: "Registrerer at denne erfaringen ikke stemmer slik utfallet står nå; får den et nytt utfall (f.eks. etter en ny kjøring), kan du rette det også. Erfaringen og utfallet endres ikke: rettelsen lagres som en egen hendelse og vises på erfaringen. Ingen tekst sendes og ingenting utenfor Jarvis berøres.",
      rollback_no: "Rettelsen kan ikke trekkes tilbake. Glemmes erfaringen, forsvinner rettelsen fra registeret (en rad med kun referanser blir liggende i hendelsesloggen).",
      unknown_hint_no: "Oppdater listen: en rettet erfaring står som rettet av deg.",
      error_texts: { already_corrected: "Allerede rettet.", not_found: GONE },
      result: { view: "detail", path: "data" }
    },
    forget: {
      id: "experience.forget", label_no: "Glem erfaringen", capability_class: "D", reversible: false, destructive: true, preview_action: LIST_ID, fields: [ID_FIELD], row_binding: ROW,
      description_no: "Sletter erfaringen, unnlatelsen og rettelsene, og sperrer kilden så den aldri fanges igjen. Kilderaden i det opprinnelige systemet (jobb, verktøykall, signal) røres ikke. Er erfaringen rettet, blir en rad med kun referanser (ingen tekst) liggende i hendelsesloggen.",
      rollback_no: "Kan ikke angres: erfaringen kommer ikke tilbake.",
      typed_confirm: { flag_key: "confirm", echo_field: "experience_id" }, unknown_hint_no: "Oppdater listen: en glemt erfaring står ikke der.",
      error_texts: { not_found: GONE },
      result: { view: "detail", path: "data" }
    }
  };
}

function actionOf(path: string, spec: RouteSpec, keys: readonly string[], present: Presentation): OwnerSurfaceAction {
  const mode = isReadRoute(path) ? "read" : "write";
  const destructive = present.destructive === true;
  // `action` (det faste kroppsfeltet som skiller de tre lesehandlingene) og `confirm` dekkes av fast kropp eller skrevet bekreftelse.
  assertRouteKeys(present.id, keys, present.fields, [...Object.keys(present.body ?? {}), present.typed_confirm?.flag_key]);
  return {
    id: present.id, endpoint: path, label_no: present.label_no, description_no: present.description_no, body: present.body ?? {}, fields: present.fields, wrap: "top_level", mode,
    capability_class: present.capability_class, step_up: mode === "write", reversible: present.reversible,
    ...(mode === "write" && present.rollback_no !== undefined ? { rollback_no: present.rollback_no } : {}),
    destructive, confirm: confirmLevel(mode, present.capability_class, destructive), ...(mode === "write" && present.typed_confirm !== undefined ? { typed_confirm: present.typed_confirm } : {}),
    idempotency_key: false, output_trust: "internal", result: present.result,
    ...(present.row_binding !== undefined ? { row_binding: present.row_binding } : {}), ...(present.preview_action !== undefined ? { preview_action: present.preview_action } : {}),
    ...(present.error_texts !== undefined ? { error_texts: present.error_texts } : {}),
    ...(mode === "write" && refusedUnderLockdown(path) ? { under_lockdown: "refused" as const } : {}),
    ...(present.unknown_hint_no !== undefined ? { unknown_hint_no: present.unknown_hint_no } : {}),
    ...(present.keep_values_on_reload === true ? { keep_values_on_reload: true as const } : {})
  };
}

/** Bygger flaten ÉN gang ved oppstart. Kaster `owner_ui_*` hvis en rute mangler presentasjon eller et felt ikke hører til ruten. */
export function buildExperienceSurface(): OwnerSurface {
  const readPresentations = reads();
  const writePresentations = writes();
  const actions: OwnerSurfaceAction[] = [];
  for (const [path, spec] of Object.entries(ROUTES)) {
    if (path === EXPERIENCE_LEDGER_PATH) {
      // Ett kall per lesehandling: fast `body.action`, og kun handlingens egne felt.
      for (const name of EXPERIENCE_LEDGER_ACTIONS) {
        const presentation = readPresentations[name];
        actions.push(actionOf(path, spec, ["action", ...EXPERIENCE_LEDGER_READ_KEYS[name]], { ...presentation, body: { action: name } }));
      }
      continue;
    }
    const presentation = writePresentations[spec.action];
    if (presentation === undefined) throw new Error(`owner_ui_presentation_missing:${spec.action}`);
    actions.push(actionOf(path, spec, spec.keys, presentation));
  }
  const rowIds = actions.filter((a) => a.row_binding !== undefined).map((a) => a.id);
  return {
    id: "experience", title_no: "Erfaringer", spaces: [],
    description_no: "Det Jarvis har registrert om hva som skjedde. Du kan se detaljene, si fra at en erfaring ikke stemmer, eller glemme den. Registeret endrer aldri noe utenfor Jarvis og bygger ingen fullmakt.",
    sections: [
      {
        id: "experiences", title_no: "Registeret", action_ids: [LIST_ID, ...rowIds], auto_load: [LIST_ID],
        description_no: "Gjenkjente helseopplysninger, økonomiverktøy (også jobber som har fått tilgang til dem), strengt fortrolig innhold som systemet gjenkjenner, og gjesterom utelates. Andre jobber som bare nevner penger (f.eks. budsjett eller faktura) kan være med, kun som referanser uten tekst."
      },
      { id: "experience_stats", title_no: "Oversikt", action_ids: [STATS_ID], auto_load: [STATS_ID] }
    ],
    actions
  };
}
