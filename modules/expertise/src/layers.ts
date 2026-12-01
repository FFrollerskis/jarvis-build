/**
 * WP-EX0a (K3, X08, plan kap. 8): de fire kunnskapslagene holdes SKILT. En ekspertpakke er gjenbrukbar domenekunnskap og blir aldri selskapsminne, og selskapsevidens blir
 * aldri global ekspertise bare fordi den er sammenfattet eller omskrevet.
 *
 * Skillet er haandhevet to steder: i TYPENE (merkede verdier - et `expertise`-element kan ikke tilordnes en `memory`-plass; testet med `@ts-expect-error`) og i KJOERETIDEN
 * (`assertLayer`/`composeContext` avviser en verdi fra feil lag, ogsaa naar typene er omgaatt med en cast). Det finnes bevisst INGEN funksjon som flytter en
 * verdi fra ett lag til et annet: `crossLayer` svarer alltid `layer_crossing_forbidden`. En pakke kan bare KOMPONERES ved siden av de andre lagene i en kontekst.
 */
import { PACK_SCHEMA_VERSION, type Claim, type ExpertPack } from "./pack-schema.ts";

export const KNOWLEDGE_LAYERS = ["memory", "company_knowledge", "expertise", "current_context"] as const;
export type KnowledgeLayer = (typeof KNOWLEDGE_LAYERS)[number];

declare const layerBrand: unique symbol;

/** En verdi merket med laget den hoerer til. `layer` er synlig i kjoeretiden; merkelappen `[layerBrand]` finnes kun i typene. */
export interface LayerItem<L extends KnowledgeLayer, T> {
  readonly layer: L;
  readonly value: T;
  readonly [layerBrand]: L;
}
export type AnyLayerItem = LayerItem<KnowledgeLayer, unknown>;

export class LayerViolationError extends Error {
  constructor(
    readonly code: "layer_mismatch" | "layer_crossing_forbidden" | "not_a_layer_item" | "pack_content_not_allowed",
    readonly expected: KnowledgeLayer | null,
    readonly actual: string | null
  ) {
    super(`${code}: expected=${expected ?? "-"} actual=${actual ?? "-"}`);
    this.name = "LayerViolationError";
  }
}

export function isKnowledgeLayer(value: unknown): value is KnowledgeLayer {
  return typeof value === "string" && (KNOWLEDGE_LAYERS as readonly string[]).includes(value);
}

const PACK_PROBE_MAX_DEPTH = 4;

/**
 * Ser verdien ut som ekspertpakke-innhold (en hel pakke, eller en claim med proveniens/taint/scope)? Begrenset dybdesoek (sykel- og dybdesikker). Brukes til aa NEKTE at pakkeinnhold
 * merkes som minne/selskapskunnskap/aktuell kontekst: en pakke er gjenbrukbar domenekunnskap og blir aldri selskapsminne, ogsaa ikke ved at noen merker den slik med vilje.
 */
export function containsPackContent(value: unknown): boolean {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): boolean => {
    if (v === null || typeof v !== "object" || depth > PACK_PROBE_MAX_DEPTH || seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) return v.some((x) => walk(x, depth + 1));
    const rec = v as Record<string, unknown>;
    if (rec["schema_version"] === PACK_SCHEMA_VERSION) return true;
    if (typeof rec["claim_id"] === "string" && typeof rec["evidence_scope"] === "string" && typeof rec["taint"] === "object" && rec["taint"] !== null) return true;
    return Object.values(rec).some((x) => walk(x, depth + 1));
  };
  return walk(value, 0);
}

/** Typenivaa: en verdi som er (eller inneholder) en ekspertpakke kan ikke gis til et ikke-ekspertise-lag. */
type NotAPack<T> = T extends ExpertPack ? never : T extends Claim ? never : T;

/** Merker en verdi med et lag. Eneste vei til en `LayerItem`. Pakkeinnhold kan kun merkes `expertise` (de andre lagene nekter det, ogsaa ved en cast). */
export function tagLayer<L extends KnowledgeLayer, T>(layer: L, value: T): LayerItem<L, T> {
  if (layer !== "expertise" && containsPackContent(value)) throw new LayerViolationError("pack_content_not_allowed", layer, "expertise");
  return Object.freeze({ layer, value }) as unknown as LayerItem<L, T>;
}

export const asMemory = <T>(value: NotAPack<T>): LayerItem<"memory", T> => tagLayer("memory", value as T);
export const asCompanyKnowledge = <T>(value: NotAPack<T>): LayerItem<"company_knowledge", T> => tagLayer("company_knowledge", value as T);
export const asExpertise = <T>(value: T): LayerItem<"expertise", T> => tagLayer("expertise", value);
export const asCurrentContext = <T>(value: NotAPack<T>): LayerItem<"current_context", T> => tagLayer("current_context", value as T);

export function isLayerItem(value: unknown): value is AnyLayerItem {
  if (value === null || typeof value !== "object") return false;
  const v = value as { layer?: unknown; value?: unknown };
  return isKnowledgeLayer(v.layer) && "value" in v;
}

/** Kjoeretidssjekk (ogsaa for ukjent/castet input): verdien maa vaere merket med NOEYAKTIG dette laget. */
export function assertLayer<L extends KnowledgeLayer, T>(item: unknown, layer: L): asserts item is LayerItem<L, T> {
  if (!isLayerItem(item)) throw new LayerViolationError("not_a_layer_item", layer, null);
  if (item.layer !== layer) throw new LayerViolationError("layer_mismatch", layer, item.layer);
}

export type CrossLayerResult = { ok: false; code: "layer_crossing_forbidden"; from: KnowledgeLayer; to: KnowledgeLayer } | { ok: true; item: AnyLayerItem };

/**
 * Forsoek paa aa flytte et element fra ett lag til et annet. Det eneste tillatte «kryssing» er identitet (samme lag); alt annet - spesielt `expertise` -> `memory`/
 * `company_knowledge` og omvendt - avvises. (Selskapsevidens kan ikke bli global ekspertise ved omskriving; en pakke kan ikke bli selskapsminne.)
 */
export function crossLayer(item: AnyLayerItem, target: KnowledgeLayer): CrossLayerResult {
  if (item.layer === target) return { ok: true, item };
  return { ok: false, code: "layer_crossing_forbidden", from: item.layer, to: target };
}

/** Konteksten er fire SEPARATE plasser. Hver plass tar kun sitt eget lag (typet og sjekket i kjoeretiden). */
export interface ContextBundle {
  readonly memory: ReadonlyArray<LayerItem<"memory", unknown>>;
  readonly company_knowledge: ReadonlyArray<LayerItem<"company_knowledge", unknown>>;
  readonly expertise: ReadonlyArray<LayerItem<"expertise", unknown>>;
  readonly current_context: ReadonlyArray<LayerItem<"current_context", unknown>>;
}

export interface ContextParts {
  memory?: ReadonlyArray<LayerItem<"memory", unknown>>;
  company_knowledge?: ReadonlyArray<LayerItem<"company_knowledge", unknown>>;
  expertise?: ReadonlyArray<LayerItem<"expertise", unknown>>;
  current_context?: ReadonlyArray<LayerItem<"current_context", unknown>>;
}

/** Setter sammen en kontekst. Kaster `LayerViolationError` hvis et element ligger i feil plass (f.eks. en pakke i `memory`). Ingen element flyttes eller konverteres. */
export function composeContext(parts: ContextParts): ContextBundle {
  const take = <L extends KnowledgeLayer>(layer: L, items: ReadonlyArray<LayerItem<L, unknown>> | undefined): ReadonlyArray<LayerItem<L, unknown>> => {
    const list = items ?? [];
    for (const item of list) assertLayer(item, layer);
    return Object.freeze([...list]);
  };
  return Object.freeze({
    memory: take("memory", parts.memory),
    company_knowledge: take("company_knowledge", parts.company_knowledge),
    expertise: take("expertise", parts.expertise),
    current_context: take("current_context", parts.current_context)
  });
}
