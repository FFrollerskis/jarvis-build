/**
 * WP-AUTH2b: felles fabrikk for klasse C-adaptere til `set_status`-handlinger i Jarvis' egne domenetjenester (JARVIS_CANONICAL, D-64) som har en deterministisk tilstandsmaskin og en eksisterende klasse A-lesehandling
 * for én rad: `operations.set_status` (`get_task`), `product.set_status` (`get_item`) og `contract.set_status` (`get_contract`). Samme form som `growth.set_campaign_status` (AUTH2a), men uten tre nesten like kopier som kan drifte:
 * tilstandsmaskinen og statuslisten sendes inn av domenemodulen (den ENE sannheten), og fabrikken eier KUN pipelinereglene.
 *
 *   - mål-/kapabilitetsbevis: tenant, rad-id og en kjent målstatus;
 *   - preflight: raden finnes, nåstatus er kjent og overgangen er lovlig (ellers `invalid_transition:<fra>_to_<til>` FØR noe reserveres - samme avslag tjenesten ville gitt, men med bevis og uten kall);
 *   - etterkontroll: lesehandlingen viser den ønskede statusen. Har tabellen et lukketidspunkt (`closing`: statusene som setter `closed_at`), er `closed` en del av tilstanden: endres statusen, følger `closed` om den nye statusen er
 *     lukkende (tjenesten setter/nullstiller `closed_at`); er statusen uendret (tjenesten gjør ingenting), er `closed` uendret;
 *   - rollback: tilbake til forrige status via samme handling, kun når tilstandsmaskinen tillater overgangen tilbake (ellers manuell prosedyre med de lovlige overgangene). `actor_person_id` følger med når det ble oppgitt.
 * Radens fritekst (tittel, beskrivelse) leses aldri inn i bevis: kun status og flagget `closed`.
 */
import type { JsonValue } from "@jarvis/contracts";
import type { ClassCAdapter, ClassCExpectation, ClassCReads } from "./class-c-pipeline.ts";

type Obj = Record<string, JsonValue>;

export interface StatusMachineSpec<S extends string> {
  /** `tool_id.action` (bokstavlig streng ved kallstedet). */
  readonly key: string;
  readonly tool_id: string;
  /** Navnet på id-parameteren (`task_id`, `item_id`, `contract_id`). */
  readonly id_field: string;
  /** Den eksisterende klasse A-lesehandlingen for én rad (`get_task`, `get_item`, `get_contract`). */
  readonly read_action: string;
  /** Navnet på raden i avslagskoden (`task` gir `task_not_found`). */
  readonly noun: string;
  readonly statuses: readonly S[];
  /** Domenets egen tilstandsmaskin (samme funksjon som tjenesten bruker). */
  readonly can_transition: (from: S, to: S) => boolean;
  /** Domenets egen overgangstabell (kun til manuell prosedyre i rollback-notatet). */
  readonly transitions: Readonly<Record<S, readonly S[]>>;
  /** Statusene som setter lukketidspunktet (`closed_at`); utelatt = tabellen har ikke et slikt felt. */
  readonly closing?: ReadonlySet<string>;
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);

export function statusMachineAdapter<S extends string>(spec: StatusMachineSpec<S>): ClassCAdapter {
  const isStatus = (value: unknown): value is S => typeof value === "string" && (spec.statuses as readonly string[]).includes(value);
  const rowOf = (reads: ClassCReads): Obj | null => {
    const result = reads["row"];
    if (result === undefined || !result.ok) return null;
    return isObj(result.data) ? result.data : null;
  };
  /** Scope-feltene gatewayen allerede har bundet til identiteten, videreført uendret til lesingen (samme som mutasjonen). */
  const readParams = (p: Record<string, JsonValue>): Record<string, JsonValue> => ({ tenant_id: p["tenant_id"] ?? null, ...(p["memory_space"] !== undefined ? { memory_space: p["memory_space"] } : {}), [spec.id_field]: p[spec.id_field] ?? null });
  const read = (p: Record<string, JsonValue>) => [{ id: "row", action: spec.read_action, parameters: readParams(p) }];
  /** Tidsstempler fra Postgres er `Date`-objekter, fra en JSON-transport strenger: begge betyr «lukketidspunkt satt». */
  const closedOf = (value: unknown): boolean => (value instanceof Date ? !Number.isNaN(value.getTime()) : typeof value === "string" && value !== "");
  const stateOf = (row: Obj): Obj => ({ status: typeof row["status"] === "string" ? row["status"] : null, ...(spec.closing !== undefined ? { closed: closedOf(row["closed_at"]) } : {}) });
  const contextOf = (row: Obj): Obj => ({ [spec.id_field]: typeof row[spec.id_field] === "string" ? row[spec.id_field] as string : null });

  return {
    key: spec.key,

    validate: (p) => (!nonEmpty(p["tenant_id"]) ? "tenant_id_missing" : !nonEmpty(p[spec.id_field]) ? `${spec.id_field}_missing` : !isStatus(p["status"]) ? "status_unknown" : null),

    before: {
      reads: read,
      judge(p, reads) {
        const row = rowOf(reads);
        if (row === null) return { block: `${spec.noun}_not_found` };
        if (!isStatus(row["status"])) return { block: "unknown_current_status" };
        const from = row["status"];
        const to = p["status"] as S;
        if (!spec.can_transition(from, to)) return { block: `invalid_transition:${from}_to_${to}` };
        return { block: null, warnings: from === to ? ["status_unchanged"] : [] };
      },
      snapshot(_p, reads) {
        const row = rowOf(reads) ?? {};
        return { state: stateOf(row), context: contextOf(row) };
      }
    },

    after: {
      reads: read,
      snapshot(_p, _m, reads) {
        const row = rowOf(reads);
        if (row === null) throw new Error(`class_c_${spec.noun}_unreadable`);
        return { state: stateOf(row), context: contextOf(row) };
      }
    },

    expect(p, _m, before): ClassCExpectation[] {
      const next = String(p["status"]);
      const expectations: ClassCExpectation[] = [{ path: "status", op: "equals", value: next }];
      if (spec.closing !== undefined) {
        expectations.push(before.state["status"] === next ? { path: "closed", op: "unchanged" } : { path: "closed", op: "equals", value: spec.closing.has(next) });
      }
      return expectations;
    },

    rollback(p, _m, before) {
      const was = before.state["status"];
      const now = String(p["status"]);
      if (was === now) return { kind: "none", steps: [], note: "Raden hadde allerede den ønskede statusen; ingenting ble endret." };
      if (!isStatus(was)) return { kind: "manual", steps: [], note: "Forrige status var ukjent; undersøk radens historikk." };
      if (!spec.can_transition(now as S, was)) {
        return { kind: "manual", steps: [], note: `Overgangen ${now} til ${was} er ikke lovlig i livssyklusen (fra ${now}: ${spec.transitions[now as S]?.join(", ") ?? "ingen"}); bruk en administrativ korreksjon.` };
      }
      return {
        kind: "compensating_action",
        steps: [{ tool_id: spec.tool_id, action: "set_status", parameters: { ...readParams(p), ...(p["actor_person_id"] !== undefined ? { actor_person_id: p["actor_person_id"] } : {}), status: was } }],
        note: "Sett raden tilbake til forrige status."
      };
    }
  };
}
