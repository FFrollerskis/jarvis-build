/**
 * WP-AUTH2b: klasse C-adaptere for resten av salgs-pipelinens skrivehandlinger (JARVIS_CANONICAL, D-64: tilstanden eies av `BusinessPipelineService`): `business.close_lead`, `business.close_opportunity`,
 * `business.delete_lead`, `business.delete_opportunity` og `business.update_opportunity_stage`. Samme form som `business.update_lead_status` (AUTH2a): den EKSISTERENDE lesehandlingen `inspect_lead`/`inspect_opportunity`
 * (allerede handlingens `preflight_action`; saneret snapshot uten fritekst) og de SAMME konstantene som tjenesten (`LEAD_TERMINAL`, `OPPORTUNITY_TERMINAL`, ...). Ingen kopi av reglene kan drifte.
 *
 *   - lukk (`close_*`): terminal status/stadium, lukketidspunkt satt og lukkegrunn etter tjenestens regel (oppgitt grunn gir grunn; uten grunn nullstilles den KUN når utfallet endres); `final_value_ore` gir ny verdi.
 *     Rollback: gjenåpne via `update_lead_status`/`update_opportunity_stage` til forrige verdi (lukkegrunnen er fritekst og lagres aldri i bevis: den ligger i `business_change_log`). Hadde muligheten ingen verdi før kallet satte en,
 *     er trinn 2 `update_opportunity` med `value_ore: null` (fiksrunde 1, F-2: `update_opportunity` tillater null, mens stadie-/lukkehandlingene kun kan sette en verdi).
 *   - flytt stadium (`update_opportunity_stage`): stadiet, `closed` følger tjenestens terminalregel, lukkegrunnen nullstilles når en terminal opportunity åpnes igjen, og valgfri verdi (samme trinn 2 ved rollback uten tidligere verdi).
 *   - slett (`delete_*`): «borte» uttrykkes UTEN endring av adapter-grensesnittet: `inspect_*` gir `data: null` for en rad som ikke finnes (`{ok: true, data: null}`), etter-snapshotet setter roten til `null` og forventningen er
 *     `absent`; de gamle blad-stiene under roten er dekket av rot-forventningen. I tillegg kreves tjenestens egen bekreftelse (`deleted: true` for riktig id). Sletting er permanent: rollback er MANUELL
 *     (full før-tilstand ligger i `business_change_log.before_state`, `change_id` står i notatet); det finnes ingen kompenserende handling som kan gjenskape fritekst som ikke er lagret her.
 * Innholdet (tittel, neste handling, lukkegrunn) er aldri i bevis, og tittelen heller ikke som avtrykk (F-7): lesehandlingens `title_sha256_12` er et USALTET SHA-256 av fritekst som kan regnes ut fra en kandidatliste, og revisjonsraden kan ikke slettes.
 * Bevis er kun id-en, tilstandsfeltene og flagget `has_close_reason`.
 */
import type { JsonValue } from "@jarvis/contracts";
import type { ClassCAdapter, ClassCExpectation, ClassCRead, ClassCReads, ClassCRollbackStep } from "@jarvis/tool-gateway";
import { LEAD_CLOSE_OUTCOMES, LEAD_STATUSES, LEAD_TERMINAL, OPPORTUNITY_CLOSE_OUTCOMES, OPPORTUNITY_STAGES, OPPORTUNITY_TERMINAL } from "./pipeline-service.ts";

type Obj = Record<string, JsonValue>;
type Kind = "lead" | "opportunity";

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);

interface KindSpec {
  readonly idKey: "lead_id" | "opportunity_id";
  readonly read: "inspect_lead" | "inspect_opportunity";
  readonly column: "status" | "stage";
  readonly terminal: ReadonlySet<string>;
  readonly known: readonly string[];
}

const SPEC: Readonly<Record<Kind, KindSpec>> = {
  lead: { idKey: "lead_id", read: "inspect_lead", column: "status", terminal: LEAD_TERMINAL, known: LEAD_STATUSES },
  opportunity: { idKey: "opportunity_id", read: "inspect_opportunity", column: "stage", terminal: OPPORTUNITY_TERMINAL, known: OPPORTUNITY_STAGES }
};

/** Raden fra `inspect_*` (ok og et objekt), ellers `null` (ikke funnet eller ulesbar). */
function entityOf(reads: ClassCReads): Obj | null {
  const result = reads["entity"];
  if (result === undefined || !result.ok) return null;
  return isObj(result.data) ? result.data : null;
}

/** Scope-feltene gatewayen allerede har bundet til identiteten, videreført uendret til lesingen (samme som mutasjonen). */
function readParams(kind: Kind, p: Record<string, JsonValue>): Record<string, JsonValue> {
  const idKey = SPEC[kind].idKey;
  return { tenant_id: p["tenant_id"] ?? null, ...(p["memory_space"] !== undefined ? { memory_space: p["memory_space"] } : {}), [idKey]: p[idKey] ?? null };
}

const readsOf = (kind: Kind, p: Record<string, JsonValue>): ClassCRead[] => [{ id: "entity", action: SPEC[kind].read, parameters: readParams(kind, p) }];

function oreOrNull(value: JsonValue | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : null;
}

/** Sammenlignet tilstand (aldri fritekst): kolonnen (status/stadium), lukket (har lukketidspunkt), om en lukkegrunn finnes og (kun opportunity) verdien i øre. */
function stateOf(kind: Kind, entity: Obj): Obj {
  const column = SPEC[kind].column;
  return {
    [column]: typeof entity[column] === "string" ? entity[column] : null,
    closed: typeof entity["closed_at"] === "string",
    has_close_reason: entity["has_close_reason"] === true,
    ...(kind === "opportunity" ? { value_ore: oreOrNull(entity["value_ore"]) } : {})
  };
}

/** Kun id-en (F-7: ingen tittelavtrykk; lesehandlingen gir et usaltet `title_sha256_12` som aldri kopieres inn i bevis). */
const contextOf = (kind: Kind, entity: Obj): Obj => {
  const idKey = SPEC[kind].idKey;
  return { [idKey]: typeof entity[idKey] === "string" ? entity[idKey] : null };
};

/** Tjenesten avviser tom/for lang grunn og ikke-heltall; her skjer det FØR noe reserveres (tjenesten kontrollerer resten, f.eks. kontrolltegn og øvre grense for beløp). */
function reasonInvalid(p: Record<string, JsonValue>): string | null {
  const reason = p["reason"];
  if (reason === undefined || reason === null) return null;
  return typeof reason === "string" && reason.length >= 1 && reason.length <= 500 ? null : "reason_invalid";
}

function oreInvalid(p: Record<string, JsonValue>, field: string): string | null {
  const value = p[field];
  if (value === undefined || value === null) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? null : `${field}_invalid`;
}

const hasReason = (p: Record<string, JsonValue>): boolean => p["reason"] !== undefined && p["reason"] !== null;
const hasOre = (p: Record<string, JsonValue>, field: string): boolean => p[field] !== undefined && p[field] !== null;

/**
 * F-2: rollback-trinn som fjerner en verdi som ikke fantes før kallet. `business.update_opportunity` tillater `value_ore: null` (verktøyskjemaet: `z.number().int().min(0).nullable().optional()`, tjenestens patch er `nullable`),
 * mens `update_opportunity_stage`/`close_opportunity` kun kan SETTE en verdi. Trinnet kjøres etter gjenåpningen (trinn 1).
 */
const clearValueStep = (p: Record<string, JsonValue>): ClassCRollbackStep => ({ tool_id: "business", action: "update_opportunity", parameters: { ...readParams("opportunity", p), value_ore: null } });

/** Felles før-del for adaptere som endrer en eksisterende rad. */
function existingEntityParts(kind: Kind) {
  const spec = SPEC[kind];
  return {
    reads: (p: Record<string, JsonValue>): ClassCRead[] => readsOf(kind, p),
    judge(_p: Record<string, JsonValue>, reads: ClassCReads): { block: string | null; warnings?: string[] } {
      const entity = entityOf(reads);
      if (entity === null) return { block: `${kind}_not_found` };
      if (typeof entity[spec.column] !== "string" || !spec.known.includes(String(entity[spec.column]))) return { block: "unknown_current_status" };
      return { block: null };
    },
    snapshot(_p: Record<string, JsonValue>, reads: ClassCReads) {
      const entity = entityOf(reads) ?? {};
      return { state: stateOf(kind, entity), context: contextOf(kind, entity) };
    }
  };
}

function afterParts(kind: Kind) {
  return {
    reads: (p: Record<string, JsonValue>): ClassCRead[] => readsOf(kind, p),
    snapshot(_p: Record<string, JsonValue>, _m: unknown, reads: ClassCReads) {
      const entity = entityOf(reads);
      if (entity === null) throw new Error(`class_c_business_${kind}_unreadable`);
      return { state: stateOf(kind, entity), context: contextOf(kind, entity) };
    }
  };
}

/** Forventet `has_close_reason` etter tjenestens regel: oppgitt grunn gir grunn; uten grunn nullstilles den kun når verdien endres; ellers urørt. */
function closeReasonExpectation(p: Record<string, JsonValue>, wasColumn: JsonValue | undefined, nextColumn: string): ClassCExpectation {
  if (hasReason(p)) return { path: "has_close_reason", op: "equals", value: true };
  return wasColumn !== nextColumn ? { path: "has_close_reason", op: "equals", value: false } : { path: "has_close_reason", op: "unchanged" };
}

/** Nøkkelen er en bokstavlig streng ved kallstedet (runbook-tabellen peker på linjen som deklarerer handlingen). */
function closeAdapter(key: "business.close_lead" | "business.close_opportunity", kind: Kind): ClassCAdapter {
  const spec = SPEC[kind];
  const outcomes: readonly string[] = kind === "lead" ? LEAD_CLOSE_OUTCOMES : OPPORTUNITY_CLOSE_OUTCOMES;
  const update = kind === "lead" ? "update_lead_status" : "update_opportunity_stage";
  const updateField = kind === "lead" ? "status" : "stage";
  const parts = existingEntityParts(kind);
  return {
    key,
    validate: (p) => (!nonEmpty(p["tenant_id"]) ? "tenant_id_missing" : !nonEmpty(p[spec.idKey]) ? `${spec.idKey}_missing` : !outcomes.includes(String(p["outcome"])) ? "outcome_unknown" : reasonInvalid(p) ?? (kind === "opportunity" ? oreInvalid(p, "final_value_ore") : null)),
    before: {
      reads: parts.reads,
      judge(p, reads) {
        const base = parts.judge(p, reads);
        if (base.block !== null) return base;
        const entity = entityOf(reads) ?? {};
        return { block: null, warnings: entity[spec.column] === p["outcome"] && typeof entity["closed_at"] === "string" ? ["already_closed_with_outcome"] : [] };
      },
      snapshot: parts.snapshot
    },
    after: afterParts(kind),
    expect(p, _m, before) {
      const outcome = String(p["outcome"]);
      return [
        { path: spec.column, op: "equals", value: outcome },
        { path: "closed", op: "equals", value: true },
        closeReasonExpectation(p, before.state[spec.column], outcome),
        ...(kind === "opportunity" ? [hasOre(p, "final_value_ore") ? ({ path: "value_ore", op: "equals", value: p["final_value_ore"] ?? null } as ClassCExpectation) : ({ path: "value_ore", op: "unchanged" } as ClassCExpectation)] : [])
      ];
    },
    rollback(p, _m, before) {
      const was = before.state[spec.column];
      const outcome = String(p["outcome"]);
      const sameState = was === outcome && before.state["closed"] === true;
      if (sameState && !hasReason(p) && !hasOre(p, "final_value_ore")) return { kind: "none", steps: [], note: "Raden var allerede lukket med samme utfall; ingenting ble endret." };
      if (sameState) return { kind: "manual", steps: [], note: "Raden var allerede lukket; grunn/verdi ble overskrevet. Forrige tekst er fritekst som ikke lagres i bevis: hent den fra business_change_log (before_state)." };
      if (typeof was !== "string" || !spec.known.includes(was)) return { kind: "manual", steps: [], note: "Forrige status var ukjent; se endringsloggen (business_change_log)." };
      const previousOre = before.state["value_ore"];
      const setsValue = kind === "opportunity" && hasOre(p, "final_value_ore");
      const restoreOre = setsValue && typeof previousOre === "number" && previousOre !== p["final_value_ore"];
      // F-2: hadde muligheten ingen verdi før lukkingen, fjerner trinn 2 den verdien kallet satte (`update_opportunity` tillater `value_ore: null`); et tidligere notat sa feilaktig at en nullstilling ikke finnes.
      const clearOre = setsValue && previousOre === null;
      return {
        kind: "compensating_action",
        steps: [
          { tool_id: "business", action: update, parameters: { ...readParams(kind, p), [updateField]: was, ...(restoreOre ? { value_ore: previousOre } : {}) } },
          ...(clearOre ? [clearValueStep(p)] : [])
        ],
        note: `Sett tilbake til forrige ${updateField}; lukketidspunkt og lukkegrunn følger tjenestens regler (forrige grunn: business_change_log).${clearOre ? " Trinn 2 fjerner verdien lukkingen satte (value_ore: null)." : ""}`
      };
    }
  };
}

export const businessCloseLeadAdapter: ClassCAdapter = closeAdapter("business.close_lead", "lead");
export const businessCloseOpportunityAdapter: ClassCAdapter = closeAdapter("business.close_opportunity", "opportunity");

/** `business.update_opportunity_stage`: samme form som `update_lead_status`, pluss valgfri endelig verdi og tjenestens nullstilling av lukkegrunnen når en lukket mulighet åpnes igjen. */
export const businessUpdateOpportunityStageAdapter: ClassCAdapter = (() => {
  const kind: Kind = "opportunity";
  const parts = existingEntityParts(kind);
  return {
    key: "business.update_opportunity_stage",
    validate: (p) => (!nonEmpty(p["tenant_id"]) ? "tenant_id_missing" : !nonEmpty(p["opportunity_id"]) ? "opportunity_id_missing" : !(OPPORTUNITY_STAGES as readonly string[]).includes(String(p["stage"])) ? "stage_unknown" : oreInvalid(p, "value_ore")),
    before: {
      reads: parts.reads,
      judge(p, reads) {
        const base = parts.judge(p, reads);
        if (base.block !== null) return base;
        const entity = entityOf(reads) ?? {};
        return { block: null, warnings: entity["stage"] === p["stage"] ? ["stage_unchanged"] : [] };
      },
      snapshot: parts.snapshot
    },
    after: afterParts(kind),
    expect(p, _m, before) {
      const next = String(p["stage"]);
      const willBeTerminal = OPPORTUNITY_TERMINAL.has(next);
      // Tjenesten: ut av terminal => lukketidspunkt og lukkegrunn nullstilles; inn i/mellom terminale => lukketidspunktet settes (på nytt ved endret utfall) og grunnen beholdes.
      const clearsReason = !willBeTerminal && (before.state["closed"] === true || before.state["has_close_reason"] === true);
      return [
        { path: "stage", op: "equals", value: next },
        { path: "closed", op: "equals", value: willBeTerminal },
        clearsReason ? { path: "has_close_reason", op: "equals", value: false } : { path: "has_close_reason", op: "unchanged" },
        hasOre(p, "value_ore") ? { path: "value_ore", op: "equals", value: p["value_ore"] ?? null } : { path: "value_ore", op: "unchanged" }
      ];
    },
    rollback(p, _m, before) {
      const was = before.state["stage"];
      const stageSame = was === p["stage"];
      const previousOre = before.state["value_ore"];
      const oreChanged = hasOre(p, "value_ore") && previousOre !== p["value_ore"];
      if (stageSame && !oreChanged) return { kind: "none", steps: [], note: "Muligheten hadde allerede det ønskede stadiet og verdien; ingenting ble endret." };
      if (typeof was !== "string" || !(OPPORTUNITY_STAGES as readonly string[]).includes(was)) return { kind: "manual", steps: [], note: "Forrige stadium var ukjent; se endringsloggen (business_change_log)." };
      const restoreOre = oreChanged && typeof previousOre === "number";
      // F-2 (samme trinn som `close_opportunity`): uten tidligere verdi fjerner trinn 2 verdien kallet satte; `update_opportunity_stage` selv kan ikke nullstille en verdi.
      const clearOre = oreChanged && previousOre === null;
      return {
        kind: "compensating_action",
        steps: [
          { tool_id: "business", action: "update_opportunity_stage", parameters: { ...readParams(kind, p), stage: was, ...(restoreOre ? { value_ore: previousOre } : {}) } },
          ...(clearOre ? [clearValueStep(p)] : [])
        ],
        note: clearOre ? "Sett muligheten tilbake til forrige stadium; trinn 2 fjerner verdien kallet satte (value_ore: null)." : "Sett muligheten tilbake til forrige stadium (og verdi); lukketidspunkt og lukkegrunn følger tjenestens regler."
      };
    }
  };
})();

/** Tjenestens egen bekreftelse av sletting (`PipelineDeleteResult`): `deleted: true` for nøyaktig den id-en det gjaldt. */
function deleteAcknowledged(kind: Kind, p: Record<string, JsonValue>, data: JsonValue | null): boolean {
  return isObj(data) && data["deleted"] === true && data["entity_id"] === p[SPEC[kind].idKey];
}

function deleteAdapter(key: "business.delete_lead" | "business.delete_opportunity", kind: Kind): ClassCAdapter {
  const spec = SPEC[kind];
  const parts = existingEntityParts(kind);
  return {
    key,
    validate: (p) => (!nonEmpty(p["tenant_id"]) ? "tenant_id_missing" : !nonEmpty(p[spec.idKey]) ? `${spec.idKey}_missing` : null),
    before: {
      reads: parts.reads,
      judge: (_p, reads) => (entityOf(reads) === null ? { block: `${kind}_not_found` } : { block: null }),
      snapshot(_p, reads) {
        const entity = entityOf(reads);
        return { state: { [kind]: entity === null ? null : stateOf(kind, entity) }, context: entity === null ? {} : contextOf(kind, entity) };
      }
    },
    after: {
      reads: (p) => readsOf(kind, p),
      snapshot(p, mutation, reads) {
        // `data: null` fra `inspect_*` er «raden finnes ikke» (`{ok: true, data: null}`): roten settes til `null`. En rad som fortsatt finnes beholdes som objekt (da svikter forventningen `absent`).
        // Pipelinen stopper allerede en FEILET lesing (`unverified` før snapshotet kalles); et svar som verken er `null` eller et objekt er uforståelig og må aldri leses som «borte».
        const raw = reads["entity"];
        if (raw === undefined || !raw.ok || (raw.data !== null && !isObj(raw.data))) throw new Error(`class_c_business_${kind}_unreadable`);
        const entity = entityOf(reads);
        const data = isObj(mutation.data) ? mutation.data : {};
        return {
          state: { [kind]: entity === null ? null : stateOf(kind, entity), delete_acknowledged: deleteAcknowledged(kind, p, mutation.data) },
          context: { change_id: typeof data["change_id"] === "string" ? data["change_id"] : null, replayed: data["replayed"] === true, detached: isObj(data["detached"]) ? data["detached"] : null, removed: isObj(data["removed"]) ? data["removed"] : null }
        };
      }
    },
    expect: () => [{ path: kind, op: "absent" }, { path: "delete_acknowledged", op: "equals", value: true }],
    rollback(_p, mutation) {
      const changeId = isObj(mutation.data) && typeof mutation.data["change_id"] === "string" ? mutation.data["change_id"] : null;
      // F-5: under sladdegrensen (200 tegn; ellers `rollback.complete = false`) også med en ekte endrings-id (`biz-chg-<uuid>`, 44 tegn): anvisningen først. Hva som ble frikoblet/fjernet står i `context.detached`/`context.removed` i etter-snapshotet.
      return {
        kind: "manual",
        steps: [],
        note: `Slettingen er permanent: gjenopprett manuelt fra business_change_log.before_state${changeId === null ? "" : ` (change_id ${changeId})`}; open loops og score regnes på nytt.`
      };
    }
  };
}

export const businessDeleteLeadAdapter: ClassCAdapter = deleteAdapter("business.delete_lead", "lead");
export const businessDeleteOpportunityAdapter: ClassCAdapter = deleteAdapter("business.delete_opportunity", "opportunity");

export const businessPipelineClassCAdapters = (): ClassCAdapter[] => [businessCloseLeadAdapter, businessCloseOpportunityAdapter, businessDeleteLeadAdapter, businessDeleteOpportunityAdapter, businessUpdateOpportunityStageAdapter];
