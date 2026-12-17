/**
 * WP-AUTH2a (K3): klasse C-adaptere for Google Drive. Bruker KUN `drive.get_metadata` (den eksisterende lesehandlingen som allerede er `preflight_action` for fire av dem) og feltene den returnerer:
 * `id`, `name`, `mimeType`, `trashed`, `parents`, `headRevisionId`, `modifiedTime` (`GoogleDriveTransport.getMetadata`), og fra fiksrunde 3 (L7) `explicitlyTrashed` og `capabilities.canTrash`/`canUntrash` (se `drive.trash`/`drive.untrash`).
 *
 *   - `drive.create_file`: forelder (om oppgitt og ikke-tom) finnes og er en mappe; etterpå finnes filen med riktig navn, ikke i papirkurven og (om forelder er oppgitt) kun i den mappen. Rollback: legg den opprettede filen i papirkurven.
 *   - `drive.create_folder` (WP-AUTH2b): som `create_file`, men resultatet må være en mappe (mappetypen) og det er ingen innhold å erklære uobserverbart. Rollback: legg mappen i papirkurven.
 *   - `drive.update_content`: fil finnes; `expected_head_revision_id` (om oppgitt) stemmer; etterpå er `headRevisionId` endret (og lik den transporten returnerte), og navn/papirkurv/foreldre er uendret.
 *     Har filen ingen `headRevisionId` (Google-egne dokumenttyper), KAN innholdsendringen ikke observeres: verdiktet er da `unverified`, aldri `verified`. Rollback: gjenopprett forrige revisjon fra Drive-historikken (manuelt).
 *   - `drive.rename`: etterpå er navnet det ønskede, mens papirkurv og foreldre er uendret. Rollback: MANUELL (se under: forrige navn lagres ikke i klartekst).
 *   - `drive.move`: målmappen finnes og er en mappe; etterpå er `parents` nøyaktig målmappen (transporten fjerner alle gamle foreldre), navn og papirkurv uendret. Rollback: flytt tilbake (kun når det var én forelder).
 *   - `drive.trash`: etterpå er `trashed` sann, navn og foreldre uendret. Rollback (WP-AUTH2b): `drive.untrash` (ferdig kall; handlingen er registrert når klasse C-pipelinen er på, `class-c-extension-tools.ts`). `drive.untrash` har egen adapter (nederst).
 * `modifiedTime` og `headRevisionId` ligger i `context` (bevis) og sammenlignes ikke, bortsett fra revisjonen i `update_content`. Innhold (selve bytene) leses aldri tilbake: det står i `unobservable`.
 *
 * ALIAS (B-M1): Drive godtar aliaset `root` der en mappe-id godtas, men `files.get` svarer med den KANONISKE rot-id-en. Forventningene bruker derfor den kanoniske id-en fra preflight-lesingen av målmappen
 * (`context.destination_id` / `context.parent_id`), aldri den rå parameteren (`root` ga ellers falsk `unverified` for en vellykket flytting/opprettelse). IKKE VERIFISERT mot ekte Drive uten nett.
 *
 * FRITEKST (B-L5, F-7): filnavn lagres IKKE som fritekst i append-only bevis (`audit_events`/`tool_executions` kan ikke slettes), og heller ikke som USALTET SHA-256 (et filnavn bærer ofte person- eller firmanavn, og et lite kandidatrom kan hashes og
 * sammenlignes): `state.name` er det NØKLEDE avtrykket `{hmac_12}` (`class-c-fingerprint.ts`: HMAC-SHA-256 med en tilfeldig nøkkel per prosess, aldri lagret), og sammenligningen er mellom avtrykk innen ÉN kjøring (preflight, mutasjon og readback skjer i
 * samme `execute()`-kall i samme prosess). Konsekvens: rollback for `rename` er en MANUELL prosedyre UTEN avtrykk av forrige navn (forrige navn er nettopp teksten som ikke skal kunne gjenfinnes fra revisjonsraden); eieren finner det i Drive-aktiviteten.
 */
import type { JsonValue } from "@jarvis/contracts";
import { classCKeyedFingerprint } from "./class-c-fingerprint.ts";
import { fitNote } from "./class-c-note.ts";
import type { ClassCAdapter, ClassCExpectation, ClassCReads, ClassCSnapshot } from "./class-c-pipeline.ts";
import { encodePathSegment } from "./url-safety.ts";

type Obj = Record<string, JsonValue>;

/** `application/vnd.google-apps.folder` - Drives egen MIME-type for mapper (også brukt av `GoogleDriveTransport`). */
const GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder";

interface DriveMeta {
  id: string;
  name: string;
  mime_type: string;
  trashed: boolean;
  parents: string[];
  head_revision_id: string | null;
  modified_time: string | null;
  /** L7: kun diagnostikk (vises i `context`, påvirker aldri en beslutning). `null` = ukjent. */
  explicitly_trashed: boolean | null;
  /** L7: `capabilities.canTrash`/`canUntrash`. `null` = ukjent (manglende, ikke-boolsk): kun et eksplisitt `false` er et nei. */
  can_trash: boolean | null;
  can_untrash: boolean | null;
}

/** Tolker `get_metadata`-svaret strengt; alt som ikke har formen transporten returnerer er `null` (ulesbart). */
function metaOf(reads: ClassCReads, id: string): DriveMeta | null {
  const result = reads[id];
  if (result === undefined || !result.ok) return null;
  const d = result.data;
  if (d === null || typeof d !== "object" || Array.isArray(d)) return null;
  const o = d as Obj;
  if (typeof o["id"] !== "string" || typeof o["name"] !== "string" || typeof o["trashed"] !== "boolean" || !Array.isArray(o["parents"])) return null;
  if (!o["parents"].every((p) => typeof p === "string")) return null;
  const capabilities = o["capabilities"] !== null && typeof o["capabilities"] === "object" && !Array.isArray(o["capabilities"]) ? (o["capabilities"] as Obj) : {};
  return {
    id: o["id"], name: o["name"], mime_type: typeof o["mimeType"] === "string" ? o["mimeType"] : "", trashed: o["trashed"], parents: o["parents"] as string[],
    head_revision_id: typeof o["headRevisionId"] === "string" ? o["headRevisionId"] : null, modified_time: typeof o["modifiedTime"] === "string" ? o["modifiedTime"] : null,
    explicitly_trashed: typeof o["explicitlyTrashed"] === "boolean" ? o["explicitlyTrashed"] : null,
    can_trash: typeof capabilities["canTrash"] === "boolean" ? capabilities["canTrash"] : null, can_untrash: typeof capabilities["canUntrash"] === "boolean" ? capabilities["canUntrash"] : null
  };
}

/** L7: `explicitlyTrashed` som BEVIS (kun `context`, aldri `state`): en fil kan ligge i papirkurven bare fordi en forelder gjør det (da er `trashed` sann og `explicitlyTrashed` usann). Brukes aldri til å avgjøre noe. */
const explicitlyTrashedContext = (reads: ClassCReads): Obj => ({ explicitly_trashed: metaOf(reads, "file")?.explicitly_trashed ?? null });

const safeId = (value: unknown): boolean => {
  try {
    encodePathSegment(value, "id");
    return true;
  } catch {
    return false;
  }
};

/** Filnavn som NØKLET avtrykk (B-L5, F-7): aldri selve navnet i bevis, og ikke et usaltet SHA-256 som kan regnes ut fra en kandidatliste. Fast etikett (domeneseparasjon). */
const fingerprintOf = (text: string): Obj => classCKeyedFingerprint.value("drive_file_name", text) as unknown as Obj;

const contextOf = (m: DriveMeta): Obj => ({ id: m.id, mime_type: m.mime_type, head_revision_id: m.head_revision_id, modified_time: m.modified_time });
const metaRead = (id: string, fileId: JsonValue | undefined) => ({ id, action: "get_metadata", parameters: { file_id: fileId ?? null } });

/** `parent_folder_id: ""` betyr «ingen forelder» (transporten bruker en truthy-sjekk og oppretter da i standardmappen): samme tolkning her (B-L1). */
const hasParent = (p: Record<string, JsonValue>): boolean => typeof p["parent_folder_id"] === "string" && p["parent_folder_id"] !== "";

/** `expected_head_revision_id` er en eksplisitt forutsetning (samme som transportens `assertNotStale`): stemmer den ikke, blokkeres kallet FØR noe reserveres. */
function staleRevision(p: Record<string, JsonValue>, meta: DriveMeta): boolean {
  return p["expected_head_revision_id"] !== undefined && meta.head_revision_id !== String(p["expected_head_revision_id"]);
}

function existingTargetAdapter(
  key: string,
  parts: {
    validate(p: Record<string, JsonValue>): string | null;
    extraReads?(p: Record<string, JsonValue>): Array<{ id: string; action: string; parameters: Record<string, JsonValue> }>;
    judge?(p: Record<string, JsonValue>, reads: ClassCReads, target: DriveMeta): { block: string | null; warnings?: string[] };
    state(meta: DriveMeta): Obj;
    /** Ekstra bevis (aldri sammenlignet) fra de ekstra lesingene, f.eks. den kanoniske id-en til målmappen. */
    extraContext?(reads: ClassCReads): Obj;
    expect(p: Record<string, JsonValue>, before: ClassCSnapshot, mutation: { external_id: string | null; data: JsonValue | null }): ClassCExpectation[];
    rollback: ClassCAdapter["rollback"];
    unobservable?: readonly string[];
    /** WP-AUTH2b: sann for handlinger der målet SKAL ligge i papirkurven fra før (`untrash`): da er advarselen `target_trashed` misvisende og utelates. */
    expectTrashed?: boolean;
  }
): ClassCAdapter {
  const snapshot = (reads: ClassCReads): ClassCSnapshot => {
    const meta = metaOf(reads, "file");
    if (meta === null) throw new Error("class_c_drive_metadata_unreadable");
    return { state: parts.state(meta), context: { ...contextOf(meta), ...(parts.extraContext?.(reads) ?? {}) } };
  };
  return {
    key,
    ...(parts.unobservable !== undefined ? { unobservable: parts.unobservable } : {}),
    validate: parts.validate,
    before: {
      reads: (p) => [metaRead("file", p["file_id"]), ...(parts.extraReads?.(p) ?? [])],
      judge(p, reads) {
        const meta = metaOf(reads, "file");
        if (meta === null) return { block: "metadata_unreadable" };
        if (staleRevision(p, meta)) return { block: "stale_revision" };
        const warnings = meta.trashed && parts.expectTrashed !== true ? ["target_trashed"] : [];
        const extra = parts.judge?.(p, reads, meta) ?? { block: null };
        return { block: extra.block, warnings: [...warnings, ...(extra.warnings ?? [])] };
      },
      snapshot: (_p, reads) => snapshot(reads)
    },
    after: {
      reads: (p) => [metaRead("file", p["file_id"])],
      snapshot: (_p, _m, reads) => snapshot(reads)
    },
    expect: (p, mutation, before) => parts.expect(p, before, mutation),
    rollback: parts.rollback
  };
}

export const driveRenameAdapter: ClassCAdapter = existingTargetAdapter("drive.rename", {
  validate: (p) => (!safeId(p["file_id"]) ? "file_id_invalid" : typeof p["new_name"] !== "string" || p["new_name"].trim() === "" ? "new_name_missing" : null),
  judge: (p, _reads, target) => ({ block: null, warnings: target.name === p["new_name"] ? ["name_unchanged"] : [] }),
  state: (m) => ({ name: fingerprintOf(m.name), trashed: m.trashed, parents: m.parents }),
  expect: (p) => [{ path: "name", op: "equals", value: fingerprintOf(String(p["new_name"])) }, { path: "trashed", op: "unchanged" }, { path: "parents", op: "unchanged" }],
  rollback(p, _m, before) {
    const target = fingerprintOf(String(p["new_name"]));
    if (JSON.stringify(before.state["name"]) === JSON.stringify(target)) return { kind: "none", steps: [], note: "Navnet var allerede det ønskede; ingenting ble endret." };
    // Forrige navn lagres ikke i klartekst (B-L5), og avtrykket (nøklet, F-7) kan ikke brukes til å kjenne det igjen: planen er manuell, og navnet finnes i Drive-aktiviteten.
    return {
      kind: "manual",
      steps: [],
      note: "Gi filen forrige navn (drive.rename). Navnet er ikke lagret i klartekst (personvern), og det nøklede avtrykket kan ikke brukes til å kjenne det igjen. Finn navnet i Drive-aktiviteten."
    };
  }
});

export const driveMoveAdapter: ClassCAdapter = existingTargetAdapter("drive.move", {
  validate: (p) => (!safeId(p["file_id"]) ? "file_id_invalid" : !safeId(p["new_parent_folder_id"]) ? "new_parent_folder_id_invalid" : p["file_id"] === p["new_parent_folder_id"] ? "destination_is_self" : null),
  extraReads: (p) => [metaRead("destination", p["new_parent_folder_id"])],
  extraContext: (reads) => ({ destination_id: metaOf(reads, "destination")?.id ?? null }),
  judge(_p, reads) {
    const destination = metaOf(reads, "destination");
    if (destination === null) return { block: "destination_unreadable" };
    if (destination.mime_type !== GOOGLE_FOLDER_MIME) return { block: "destination_not_folder" };
    return { block: null, warnings: destination.trashed ? ["destination_trashed"] : [] };
  },
  state: (m) => ({ parents: m.parents, name: fingerprintOf(m.name), trashed: m.trashed }),
  // B-M1: målmappens KANONISKE id (fra preflight-lesingen) - parameteren kan være aliaset `root`, som leverandøren aldri returnerer.
  expect: (p, before) => [{ path: "parents", op: "equals", value: [String(before.context["destination_id"] ?? p["new_parent_folder_id"])] }, { path: "name", op: "unchanged" }, { path: "trashed", op: "unchanged" }],
  rollback(p, _m, before) {
    const parents = before.state["parents"];
    const destination = String(before.context["destination_id"] ?? p["new_parent_folder_id"]);
    if (Array.isArray(parents) && parents.length === 1 && parents[0] === destination) return { kind: "none", steps: [], note: "Filen lå allerede i målmappen; ingenting ble endret." };
    if (!Array.isArray(parents) || parents.length !== 1) return { kind: "manual", steps: [], note: "Filen hadde ikke nøyaktig én forelder før flyttingen; gjenopprett foreldrene manuelt i Drive (de er lagret i før-snapshotet)." };
    return {
      kind: "compensating_action",
      steps: [{ tool_id: "drive", action: "move", parameters: { file_id: p["file_id"] ?? null, new_parent_folder_id: parents[0] ?? null } }],
      note: "Flytt filen tilbake til den forrige mappen."
    };
  }
});

/**
 * L7 (fiksrunde 3): preflight blokkerer KUN når leverandøren eksplisitt sier at brukeren ikke kan legge filen i papirkurven (`capabilities.canTrash === false`, kode `capability_cannot_trash`) OG kallet faktisk ville endre noe
 * (filen ligger ikke i papirkurven fra før): en fil som alt ligger der er fortsatt en idempotent no-op (`already_trashed`), uansett kapabilitet. Ukjent (`null`/manglende/ikke-boolsk) blokkerer aldri. `explicitlyTrashed` er kun bevis (`context`).
 */
export const driveTrashAdapter: ClassCAdapter = existingTargetAdapter("drive.trash", {
  validate: (p) => (!safeId(p["file_id"]) ? "file_id_invalid" : null),
  judge: (_p, _reads, target) => (!target.trashed && target.can_trash === false ? { block: "capability_cannot_trash" } : { block: null, warnings: target.trashed ? ["already_trashed"] : [] }),
  extraContext: explicitlyTrashedContext,
  state: (m) => ({ trashed: m.trashed, name: fingerprintOf(m.name), parents: m.parents }),
  expect: () => [{ path: "trashed", op: "equals", value: true }, { path: "name", op: "unchanged" }, { path: "parents", op: "unchanged" }],
  rollback(p, _m, before) {
    if (before.state["trashed"] === true) return { kind: "none", steps: [], note: "Filen lå allerede i papirkurven; ingenting ble endret." };
    return { kind: "compensating_action", steps: [{ tool_id: "drive", action: "untrash", parameters: { file_id: p["file_id"] ?? null } }], note: "Gjenopprett filen fra papirkurven med drive.untrash (trashed=false)." };
  }
});

export const driveUpdateContentAdapter: ClassCAdapter = existingTargetAdapter("drive.update_content", {
  validate: (p) => (!safeId(p["file_id"]) ? "file_id_invalid" : typeof p["content"] !== "string" ? "content_missing" : null),
  state: (m) => ({ head_revision_id: m.head_revision_id, name: fingerprintOf(m.name), trashed: m.trashed, parents: m.parents }),
  unobservable: ["content"],
  expect(_p, before, mutation) {
    const was = before.state["head_revision_id"];
    const returned = (mutation.data !== null && typeof mutation.data === "object" && !Array.isArray(mutation.data) ? (mutation.data as Obj)["head_revision_id"] : null) ?? null;
    const revision: ClassCExpectation[] =
      typeof was !== "string"
        ? [{ path: "head_revision_id", op: "unobservable", reason: "file_has_no_head_revision" }]
        : [{ path: "head_revision_id", op: "changed" }, ...(typeof returned === "string" ? [{ path: "head_revision_id", op: "equals" as const, value: returned }] : [])];
    return [...revision, { path: "name", op: "unchanged" }, { path: "trashed", op: "unchanged" }, { path: "parents", op: "unchanged" }];
  },
  rollback(_p, _m, before) {
    const revision = before.state["head_revision_id"];
    // F-5: revisjons-id-en kommer fra leverandøren (ukjent lengde): den tas bare med når notatet er under sladdegrensen (`fitNote`); den står uansett i før-snapshotet (`state.head_revision_id`).
    const note = (detail: string): string => `Gjenopprett forrige innhold fra Drive-revisjonshistorikken${detail}; det finnes ingen registrert Jarvis-handling for det.`;
    return {
      kind: "manual",
      steps: [],
      note: typeof revision === "string" ? fitNote(note(` (revisjon ${revision})`), note("")) : "Filen har ingen revisjons-ID; gjenopprett forrige innhold fra Drive-historikken manuelt."
    };
  }
});

/** `drive.create_file`: opprettelse (ingen eksisterende mål). Forelder leses kun når den er oppgitt (ikke-tom). */
export const driveCreateFileAdapter: ClassCAdapter = {
  key: "drive.create_file",
  unobservable: ["content"],
  validate(p) {
    if (typeof p["name"] !== "string" || p["name"].trim() === "") return "name_missing";
    if (p["parent_folder_id"] !== undefined && p["parent_folder_id"] !== "" && !safeId(p["parent_folder_id"])) return "parent_folder_id_invalid";
    return null;
  },
  before: {
    reads: (p) => (hasParent(p) ? [metaRead("parent", p["parent_folder_id"])] : []),
    judge(p, reads) {
      if (!hasParent(p)) return { block: null };
      const parent = metaOf(reads, "parent");
      if (parent === null) return { block: "parent_unreadable" };
      if (parent.mime_type !== GOOGLE_FOLDER_MIME) return { block: "parent_not_folder" };
      return { block: null, warnings: parent.trashed ? ["parent_trashed"] : [] };
    },
    snapshot(p, reads) {
      const parent = hasParent(p) ? metaOf(reads, "parent") : null;
      return { state: { file: null }, context: { parent_id: parent?.id ?? null, parent_name_present: parent !== null } };
    }
  },
  after: {
    reads(_p, mutation) {
      return mutation.external_id === null || mutation.external_id === "" || !safeId(mutation.external_id) ? null : [metaRead("file", mutation.external_id)];
    },
    snapshot(_p, _m, reads) {
      const meta = metaOf(reads, "file");
      if (meta === null) throw new Error("class_c_drive_metadata_unreadable");
      return { state: { file: { id: meta.id, name: fingerprintOf(meta.name), trashed: meta.trashed, parents: meta.parents } }, context: { mime_type: meta.mime_type, head_revision_id: meta.head_revision_id, modified_time: meta.modified_time } };
    }
  },
  expect(p, mutation, before) {
    // B-L10: eksplisitte forventninger per felt (ingen dekkende rot `file`). B-M1: forelderen er den KANONISKE id-en fra preflight-lesingen (parameteren kan være `root`).
    // Uten oppgitt forelder havner filen i standardmappen (id ukjent på forhånd): kun at foreldrelisten finnes kreves.
    const parents: ClassCExpectation = hasParent(p)
      ? { path: "file.parents", op: "equals", value: [String(before.context["parent_id"] ?? p["parent_folder_id"])] }
      : { path: "file.parents", op: "present" };
    return [
      { path: "file.id", op: "equals", value: mutation.external_id },
      { path: "file.name", op: "equals", value: fingerprintOf(String(p["name"])) },
      { path: "file.trashed", op: "equals", value: false },
      parents
    ];
  },
  rollback(_p, mutation) {
    if (mutation.external_id === null) return { kind: "manual", steps: [], note: "Ingen fil-ID ble returnert; undersøk i Drive." };
    return {
      kind: "compensating_action",
      steps: [{ tool_id: "drive", action: "trash", parameters: { file_id: mutation.external_id } }],
      note: "Legg den opprettede filen i papirkurven."
    };
  }
};

/**
 * WP-AUTH2b: `drive.create_folder` er samme form som `drive.create_file` (forelder leses kun når den er oppgitt og skal være en mappe; etterpå finnes mappen med riktig navn, ikke i papirkurven og kun i den mappen), men resultatet MÅ være en
 * mappe (`mimeType` = Drives mappetype) og det finnes ikke noe innhold å erklære som uobserverbart. Valideringen og før-delen er `create_file`s egne (samme objekt: ingen kopi som kan drifte); `create_file` er uendret.
 * Rollback: legg den opprettede mappen i papirkurven (innholdet følger med; kan gjenopprettes med `drive.untrash`).
 */
export const driveCreateFolderAdapter: ClassCAdapter = {
  key: "drive.create_folder",
  unobservable: [],
  validate: driveCreateFileAdapter.validate,
  before: driveCreateFileAdapter.before,
  after: {
    reads: driveCreateFileAdapter.after.reads,
    snapshot(_p, _m, reads) {
      const meta = metaOf(reads, "file");
      if (meta === null) throw new Error("class_c_drive_metadata_unreadable");
      return {
        state: { file: { id: meta.id, name: fingerprintOf(meta.name), trashed: meta.trashed, parents: meta.parents, mime_type: meta.mime_type } },
        context: { head_revision_id: meta.head_revision_id, modified_time: meta.modified_time }
      };
    }
  },
  expect: (p, mutation, before) => [...driveCreateFileAdapter.expect(p, mutation, before), { path: "file.mime_type", op: "equals", value: GOOGLE_FOLDER_MIME }],
  rollback(_p, mutation) {
    if (mutation.external_id === null) return { kind: "manual", steps: [], note: "Ingen mappe-ID ble returnert; undersøk i Drive." };
    return {
      kind: "compensating_action",
      steps: [{ tool_id: "drive", action: "trash", parameters: { file_id: mutation.external_id } }],
      note: "Legg den opprettede mappen i papirkurven (innholdet følger med)."
    };
  }
};

/**
 * WP-AUTH2b (D-41): `drive.untrash` (ny handling, registrert når klasse C-pipelinen er på) gjenoppretter en fil/mappe fra papirkurven (`trashed: false`). Samme lesehandling og samme målbevis som `trash`, men målet SKAL ligge i
 * papirkurven fra før (ligger det ikke der, er kallet en idempotent no-op: advarsel `not_trashed`, rollback `none`). Etterpå: `trashed` er usann, navn og foreldre uendret. Rollback: `drive.trash` (ferdig kall).
 * IKKE VERIFISERT mot ekte Drive: at foreldrene er uendret etter gjenoppretting når en forelder selv ligger i papirkurven (Drive kan da la filen stå uten gyldig forelder); en slik avvikende virkning gir `unexpected_change` (aldri skjult).
 * L7 (fiksrunde 3): preflight blokkerer KUN når leverandøren eksplisitt sier at brukeren ikke kan gjenopprette filen (`capabilities.canUntrash === false`, kode `capability_cannot_untrash`) OG filen faktisk ligger i papirkurven; en fil som
 * ikke gjør det er fortsatt en idempotent no-op (`not_trashed`). Ukjent blokkerer aldri. `explicitlyTrashed` (filen kan ligge der bare via en forelder) vises kun i `context`; virkningen av å gjenopprette den er `NOT VERIFIED`.
 */
export const driveUntrashAdapter: ClassCAdapter = existingTargetAdapter("drive.untrash", {
  expectTrashed: true,
  validate: (p) => (!safeId(p["file_id"]) ? "file_id_invalid" : null),
  judge: (_p, _reads, target) => (target.trashed && target.can_untrash === false ? { block: "capability_cannot_untrash" } : { block: null, warnings: target.trashed ? [] : ["not_trashed"] }),
  extraContext: explicitlyTrashedContext,
  state: (m) => ({ trashed: m.trashed, name: fingerprintOf(m.name), parents: m.parents }),
  expect: () => [{ path: "trashed", op: "equals", value: false }, { path: "name", op: "unchanged" }, { path: "parents", op: "unchanged" }],
  rollback(p, _m, before) {
    if (before.state["trashed"] === false) return { kind: "none", steps: [], note: "Filen lå ikke i papirkurven; ingenting ble endret." };
    return { kind: "compensating_action", steps: [{ tool_id: "drive", action: "trash", parameters: { file_id: p["file_id"] ?? null } }], note: "Legg filen tilbake i papirkurven med drive.trash." };
  }
});

export const driveClassCAdapters = (): ClassCAdapter[] => [driveCreateFileAdapter, driveCreateFolderAdapter, driveUpdateContentAdapter, driveRenameAdapter, driveMoveAdapter, driveTrashAdapter, driveUntrashAdapter];
