/**
 * WP-AUTH2b: klasse C-adaptere for `business.resolve_open_loop` og `business.defer_open_loop` (JARVIS_CANONICAL, D-64: open loops er Jarvis' egen tilstand). Readback er den EKSISTERENDE klasse A-handlingen
 * `business.read_open_loop` (samme verktøy, så pipelinens lesevakt godtar den; ingen ny handling og ingen `preflight_action` på definisjonene). Tjenesten (`OpenLoopService`) oppdaterer KUN rader som er `open`
 * (`... WHERE status = 'open'`) og svarer `null` ellers uten å kaste: preflight-vurderingen gjør dette stille «ingenting skjedde» til en eksplisitt årsak (`open_loop_not_open`, blokkerer kun i `enforce`).
 *
 *   - resolve: etterpå er status `resolved`, en løsningsgrunn finnes (kun flagget `has_resolution_reason`; grunnen er fritekst og lagres aldri i bevis) og utfallet (`acted`/`dismissed`/ingen) er det som ble oppgitt. Fristen er uendret.
 *     Rollback: MANUELL (handlingen er ikke reverserbar: deteksjonen gjenåpner løkken selv hvis vilkåret fortsatt er sant; det finnes ingen gjenåpningshandling).
 *   - defer: etterpå er `due_at` det oppgitte tidspunktet (sammenlignet som UTC-øyeblikk når verdien har tidssone), og status er uendret. Rollback: sett fristen tilbake via samme handling.
 *     Uten tidssone (eller klokkeslett) tolker Postgres verdien i sesjonens tidssone, så det eksakte øyeblikket kan ikke påstås: fristen er da `unobservable` (`due_at_without_exact_instant`: verdiktet `unverified`, `coverage.complete=false`;
 *     fiksrunde 1, A-L6: en tidligere `present`-forventning besto også når fristen ikke ble flyttet). Kallet blokkeres IKKE (D-41: ingen kunstig sperre for eieren; advarselen `due_at_without_timezone_not_exact` står i preflight) -
 *     oppgi tidssone (`2030-05-01T10:00:00Z`) for et bevist resultat.
 *   - resolve: en løsningsgrunn er hvilken som helst IKKE-TOM streng (som verktøyskjemaet og transporten: `requireString`, uten trimming; fiksrunde 1, B-I1: adapteren er ikke strengere enn verktøyet er med flagget AV).
 *
 * FINANSAVLEDEDE LØKKER (WP-N1b): for en sky-/ukjent modell svarer `read_open_loop` KUN med det nøytrale merket `finance_withheld` (ingen felt). Da kan ingenting observeres: preflight fortsetter (ingen kunstig sperre for eieren, D-41),
 * etterkontrollen har forventningen `unobservable` og verdiktet blir `unverified` - aldri en stille suksess og aldri en lekkasje av det som holdes tilbake.
 *
 * TJENESTENS KVITTERING (fiksrunde 1, F-1 fra leads produksjonslesing): `UPDATE ... WHERE status = 'open' RETURNING *` gir `null` når løkken ikke lenger var åpen, og transporten kaster ikke på `null`. Uten kvitteringen kunne et tapt
 * kappløp (en annen aktør løste løkken med samme utfall mellom preflight og vår UPDATE) gi `verified` selv om VÅR skriving aldri skjedde. Etter-tilstanden har derfor `service_acknowledged` (= tjenestens svar er en rad for
 * nøyaktig denne løkken) og begge adapterne forventer `equals true`, som sletteadapterne i `class-c-adapter-pipeline.ts` gjør med `delete_acknowledged`. For en finansavledet løkke (`unobservable`) er verdiktet `unverified` uansett.
 */
import type { JsonValue } from "@jarvis/contracts";
import type { ClassCAdapter, ClassCMutation, ClassCRead, ClassCReads } from "@jarvis/tool-gateway";

type Obj = Record<string, JsonValue>;

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
const OUTCOMES: readonly string[] = ["acted", "dismissed"];

type Seen = { kind: "loop"; loop: Obj } | { kind: "withheld" } | { kind: "missing" };

function seenOf(reads: ClassCReads): Seen {
  const result = reads["loop"];
  if (result === undefined || !result.ok || !isObj(result.data)) return { kind: "missing" };
  // Merket har ingen `open_loop_id`; en ekte rad har alltid én.
  if (result.data["finance_withheld"] === true && typeof result.data["open_loop_id"] !== "string") return { kind: "withheld" };
  return { kind: "loop", loop: result.data };
}

function readParams(p: Record<string, JsonValue>): Record<string, JsonValue> {
  return { tenant_id: p["tenant_id"] ?? null, ...(p["memory_space"] !== undefined ? { memory_space: p["memory_space"] } : {}), open_loop_id: p["open_loop_id"] ?? null };
}

const readsOf = (p: Record<string, JsonValue>): ClassCRead[] => [{ id: "loop", action: "read_open_loop", parameters: readParams(p) }];

/** Tidspunkt fra Postgres er `Date`; fra en JSON-transport en streng. Begge normaliseres til UTC-ISO slik at før/etter kan sammenlignes (ugyldig/manglende = `null`). */
function instantOrNull(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Er oppgitt frist et eksakt øyeblikk (med klokkeslett OG tidssone)? Uten tidssone tolker Postgres verdien i sesjonens tidssone, og da kan ikke adapteren påstå et eksakt øyeblikk. */
function exactInstant(raw: string): string | null {
  if (!/\d{2}:\d{2}/.test(raw) || !/(?:Z|[+-]\d{2}(?::?\d{2})?)\s*$/i.test(raw)) return null;
  return instantOrNull(raw);
}

function stateOf(loop: Obj): Obj {
  return {
    status: typeof loop["status"] === "string" ? loop["status"] : null,
    due_at: instantOrNull(loop["due_at"]),
    resolution_outcome: typeof loop["resolution_outcome"] === "string" ? loop["resolution_outcome"] : null,
    has_resolution_reason: typeof loop["resolution_reason"] === "string" && loop["resolution_reason"] !== ""
  };
}

const contextOf = (loop: Obj): Obj => ({ open_loop_id: typeof loop["open_loop_id"] === "string" ? loop["open_loop_id"] : null, loop_type: typeof loop["loop_type"] === "string" ? loop["loop_type"] : null });

function loopParts() {
  return {
    reads: (p: Record<string, JsonValue>): ClassCRead[] => readsOf(p),
    judge(_p: Record<string, JsonValue>, reads: ClassCReads): { block: string | null; warnings?: string[] } {
      const seen = seenOf(reads);
      if (seen.kind === "missing") return { block: "open_loop_not_found" };
      if (seen.kind === "withheld") return { block: null, warnings: ["finance_withheld_unobservable"] };
      return seen.loop["status"] === "open" ? { block: null } : { block: "open_loop_not_open" };
    },
    snapshot(_p: Record<string, JsonValue>, reads: ClassCReads) {
      const seen = seenOf(reads);
      if (seen.kind === "withheld") return { state: { observable: false }, context: { finance_withheld: true } };
      return seen.kind === "loop" ? { state: stateOf(seen.loop), context: contextOf(seen.loop) } : { state: {}, context: {} };
    }
  };
}

/** Tjenestens egen kvittering: svaret er en rad for nøyaktig den løkken kallet gjaldt (`data: null` = ingenting ble skrevet; en annen rad eller et objekt uten id er heller ingen kvittering). */
const serviceAcknowledged = (p: Record<string, JsonValue>, data: JsonValue | null): boolean => isObj(data) && typeof p["open_loop_id"] === "string" && data["open_loop_id"] === p["open_loop_id"];

const afterParts = {
  reads: (p: Record<string, JsonValue>): ClassCRead[] => readsOf(p),
  snapshot(p: Record<string, JsonValue>, mutation: ClassCMutation, reads: ClassCReads) {
    const seen = seenOf(reads);
    if (seen.kind === "withheld") return { state: { observable: false }, context: { finance_withheld: true } };
    if (seen.kind === "missing") throw new Error("class_c_business_open_loop_unreadable");
    return { state: { ...stateOf(seen.loop), service_acknowledged: serviceAcknowledged(p, mutation.data) }, context: contextOf(seen.loop) };
  }
};

const isWithheld = (state: Obj): boolean => state["observable"] === false;
const WITHHELD = [{ path: "observable", op: "unobservable" as const, reason: "finance_withheld" }];

const parts = loopParts();

export const businessResolveOpenLoopAdapter: ClassCAdapter = {
  key: "business.resolve_open_loop",
  validate: (p) =>
    !nonEmpty(p["tenant_id"]) ? "tenant_id_missing"
    : !nonEmpty(p["open_loop_id"]) ? "open_loop_id_missing"
    : typeof p["resolution_reason"] !== "string" || p["resolution_reason"].length === 0 ? "resolution_reason_missing" // samme regel som transporten (`requireString`: ikke-tom, ikke trimmet)
    : p["outcome"] !== undefined && p["outcome"] !== null && !OUTCOMES.includes(String(p["outcome"])) ? "outcome_unknown"
    : null,
  before: parts,
  after: afterParts,
  expect(p, _m, before) {
    if (isWithheld(before.state)) return WITHHELD;
    return [
      { path: "status", op: "equals", value: "resolved" },
      { path: "has_resolution_reason", op: "equals", value: true },
      { path: "resolution_outcome", op: "equals", value: typeof p["outcome"] === "string" ? p["outcome"] : null },
      { path: "due_at", op: "unchanged" },
      { path: "service_acknowledged", op: "equals", value: true }
    ];
  },
  // F-5: kortere (var 194 tegn, nær sladdegrensen på 200): margin slik at en liten endring ikke kutter anvisningen.
  rollback: () => ({
    kind: "manual",
    steps: [],
    note: "Kan ikke angres: deteksjonen gjenåpner løkken automatisk hvis vilkåret fortsatt er sant. Løsningsgrunnen er fritekst og står kun i tjenestens egen rad (business_open_loops)."
  })
};

export const businessDeferOpenLoopAdapter: ClassCAdapter = {
  key: "business.defer_open_loop",
  validate: (p) => (!nonEmpty(p["tenant_id"]) ? "tenant_id_missing" : !nonEmpty(p["open_loop_id"]) ? "open_loop_id_missing" : !nonEmpty(p["due_at"]) ? "due_at_missing" : null),
  before: {
    reads: parts.reads,
    judge(p, reads) {
      const base = parts.judge(p, reads);
      if (base.block !== null) return base;
      const warnings = [...(base.warnings ?? [])];
      const raw = String(p["due_at"]);
      if (exactInstant(raw) === null) warnings.push("due_at_without_timezone_not_exact");
      return { block: null, warnings };
    },
    snapshot: parts.snapshot
  },
  after: afterParts,
  expect(p, _m, before) {
    if (isWithheld(before.state)) return WITHHELD;
    const exact = exactInstant(String(p["due_at"]));
    return [
      { path: "status", op: "unchanged" },
      exact !== null ? { path: "due_at", op: "equals", value: exact } : { path: "due_at", op: "unobservable", reason: "due_at_without_exact_instant" },
      { path: "service_acknowledged", op: "equals", value: true }
    ];
  },
  rollback(p, _m, before) {
    if (isWithheld(before.state)) return { kind: "manual", steps: [], note: "Løkken er finansavledet og ble ikke lest for denne modellen; forrige frist kunne ikke registreres. Se tjenestens egen rad." };
    const was = before.state["due_at"];
    const target = exactInstant(String(p["due_at"]));
    if (target !== null && was === target) return { kind: "none", steps: [], note: "Fristen var allerede det ønskede tidspunktet; ingenting ble endret." };
    if (typeof was !== "string") return { kind: "manual", steps: [], note: "Løkken hadde ingen frist før utsettelsen; en nullstilling av fristen finnes ikke som handling." };
    return {
      kind: "compensating_action",
      steps: [{ tool_id: "business", action: "defer_open_loop", parameters: { ...readParams(p), due_at: was } }],
      note: "Sett fristen tilbake til forrige tidspunkt."
    };
  }
};

export const businessOpenLoopClassCAdapters = (): ClassCAdapter[] => [businessResolveOpenLoopAdapter, businessDeferOpenLoopAdapter];
