/**
 * WP-EX0a (K3, X08, plan kap. 8): de fire kunnskapslagene holdes SKILT. En ekspertpakke er gjenbrukbar domenekunnskap og blir aldri selskapsminne, og selskapsevidens blir
 * aldri global ekspertise bare fordi den er sammenfattet eller omskrevet.
 *
 * Skillet er haandhevet i TYPENE (merkede verdier - et `expertise`-element kan ikke tilordnes en `memory`-plass; testet med `@ts-expect-error`) og i KJOERETIDEN: et lag-element kan KUN utstedes av
 * `tagLayer` (modul-privat medlemskap, ikke en tagg man kan skrive selv), `assertLayer`/`composeContext` krever medlemskap OG riktig lag, og `composeContext` sjekker innholdet paa nytt for alle
 * ikke-ekspertise-plasser. Det finnes bevisst INGEN funksjon som flytter en verdi fra ett lag til et annet: `crossLayer` svarer alltid `layer_crossing_forbidden`. En pakke kan bare KOMPONERES ved siden
 * av de andre lagene i en kontekst.
 *
 * Aerlig om styrken: i et prosessrom uten isolasjon kan kode som kjoerer i SAMME prosess alltid omgaa en modul-privat tilstand (f.eks. ved aa patche funksjonene). Medlemskapet og innholdsvakten er
 * FORSVARSLINJER mot feil og mot en forfalsket `{layer, value}`-verdi, ikke et bevis mot fiendtlig kode i samme prosess; en uforfalskbar merking krever prosessisolasjon (EX0b/EX1), ikke dette biblioteket.
 */
import { PACK_SCHEMA_VERSION, type Claim, type ExpertPack } from "./pack-schema.ts";

export const KNOWLEDGE_LAYERS = Object.freeze(["memory", "company_knowledge", "expertise", "current_context"] as const);
export type KnowledgeLayer = (typeof KNOWLEDGE_LAYERS)[number];

declare const layerBrand: unique symbol;

/** En verdi merket med laget den hoerer til. `layer` er synlig i kjoeretiden; merkelappen `[layerBrand]` finnes kun i typene (kjoeretidsbeviset er medlemskapet i `issued`). */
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

/** Alle lag-elementer `tagLayer` har utstedt. Modul-privat: kun medlemskap her gjoer en `{layer, value}`-verdi til et lag-element. */
const issued = new WeakSet<object>();

/** Noekler som identifiserer en pakkeseksjon (claim, prosedyre, beslutningstre, eksempel, sjekkliste, kjent ukjent, kilde). Ett treff med tekstverdi er nok: fail-closed. */
const PACK_ID_KEYS: readonly string[] = Object.freeze(["claim_id", "procedure_id", "tree_id", "example_id", "checklist_id", "unknown_id", "source_id"]);
/** I tekst (raa JSON): en pakkenoekkel eller schema-versjonen som egenskap. Vanlig prosa som nevner `expert-pack/1` er ikke et treff. */
const TEXT_PACK_MARKERS: readonly RegExp[] = Object.freeze([new RegExp(`"schema_version"\\s*:\\s*"${PACK_SCHEMA_VERSION}"`), new RegExp(`"(?:${PACK_ID_KEYS.join("|")})"\\s*:`)]);
/** `Function`/`Date` hentes via instanser: renhetsvakten forbyr de to navnene som identifikator uten unntak (kodeevaluering og klokke), ogsaa som `.prototype`. */
const FUNCTION_PROTOTYPE = Object.getPrototypeOf(() => undefined) as object;
const DATE_PROTOTYPE = Object.getPrototypeOf(new Date(0)) as object;
/** Innebygde prototyper som ikke vandres (alle egenskapene er funksjoner eller fellesverktoey). */
const PROTOTYPES_TO_SKIP: ReadonlySet<unknown> = new Set([Object.prototype, Array.prototype, FUNCTION_PROTOTYPE, Map.prototype, Set.prototype, DATE_PROTOTYPE, RegExp.prototype, null]);

/** Er teksten (eller en JSON-kodet tekst inni den) pakkeinnhold? Fjerner backslash foerst, saa dobbeltkodet JSON (`{\"claim_id\":...}`) ogsaa treffer. */
function textLooksLikePack(text: string): boolean {
  const plain = text.includes("\\") ? text.replace(/\\/g, "") : text;
  return TEXT_PACK_MARKERS.some((re) => re.test(plain));
}

/** Arbeidsgrense for `containsPackContent`: maks antall verdier som vurderes per kall (en vanlig minneverdi har svaert faa; en lat/uendelig graf naar grensen). */
const MAX_SCAN_VALUES = 1_000_000;

/**
 * Ser verdien ut som ekspertpakke-innhold (en hel pakke, manifest, claim, prosedyre, beslutningstre, eksempel, sjekkliste, kjent ukjent eller kilde - alene eller gjemt i en struktur)? Brukes til aa NEKTE
 * at pakkeinnhold merkes som minne/selskapskunnskap/aktuell kontekst: en pakke er gjenbrukbar domenekunnskap og blir aldri selskapsminne.
 * Uten dybdegrense (fail-closed; iterativ saa dype strukturer ikke gir stakkoverflyt), sykel-sikker, gaar gjennom lister, `Map`/`Set`, egne (ogsaa ikke-tellbare) egenskaper og prototypekjeden, og tolker JSON-tekst.
 * En verdi som ikke lar seg inspisere (tilbakekalt proxy, kastende getter) regnes som pakkeinnhold. Arbeidsgrensen er `MAX_SCAN_VALUES` verdier per kall: en LAT graf (getter/Proxy som gir ferske objekter for hver
 * tilgang, eller en iterator uten slutt) har ingen ende, og en verdi som ikke lar seg ferdigskanne innen budsjettet regnes som pakkeinnhold (A-D3). Dette er en heuristikk: en forsvarslinje, ikke et bevis.
 */
export function containsPackContent(value: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  // Arbeidsbudsjett: hver verdi som legges paa stakken teller (roten er den foerste). `push` gir false naar budsjettet er brukt opp; kallerne svarer da `true` (fail-closed) og stopper lokken.
  let work = 1;
  const push = (x: unknown): boolean => {
    work += 1;
    if (work > MAX_SCAN_VALUES) return false;
    stack.push(x);
    return true;
  };
  const visitText = (text: string): boolean => {
    if (textLooksLikePack(text)) return true;
    const trimmed = text.trim();
    // Objekt, liste ELLER en JSON-streng (en pakke pakket inn i en streng: escapede noekler som `claim_id` leses foerst naar strengen er dekodet).
    if (trimmed.length > 1 && (trimmed[0] === "{" || trimmed[0] === "[" || trimmed[0] === '"')) {
      let parsed: { value: unknown } | null = null;
      try {
        parsed = { value: JSON.parse(trimmed) as unknown };
      } catch {
        // Ikke gyldig JSON: markoerene over er den eneste sjekken for denne teksten.
      }
      if (parsed !== null && !push(parsed.value)) return true;
    }
    return false;
  };
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (visitText(v)) return true;
      continue;
    }
    if (v === null || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        for (const x of v) if (!push(x)) return true;
        continue;
      }
      if (v instanceof Map) {
        for (const [k, x] of v) if (!push(k) || !push(x)) return true;
        continue;
      }
      if (v instanceof Set) {
        for (const x of v) if (!push(x)) return true;
        continue;
      }
      let owner: object | null = v;
      while (owner !== null && !PROTOTYPES_TO_SKIP.has(owner)) {
        for (const key of Reflect.ownKeys(owner)) {
          const d = Object.getOwnPropertyDescriptor(owner, key);
          if (d === undefined) continue;
          const prop: unknown = "value" in d ? d.value : d.get?.call(v);
          if (owner === v && typeof key === "string") {
            if (key === "schema_version" && prop === PACK_SCHEMA_VERSION) return true;
            if (PACK_ID_KEYS.includes(key) && typeof prop === "string") return true;
          }
          if (typeof prop !== "function" && !push(prop)) return true;
        }
        owner = Object.getPrototypeOf(owner) as object | null;
      }
    } catch {
      return true;
    }
  }
  return false;
}

/** Typenivaa: en verdi som er (eller inneholder) en ekspertpakke kan ikke gis til et ikke-ekspertise-lag. */
type NotAPack<T> = T extends ExpertPack ? never : T extends Claim ? never : T;

/** Merker en verdi med et lag. Eneste vei til en `LayerItem`. Pakkeinnhold kan kun merkes `expertise` (de andre lagene nekter det, ogsaa ved en cast). */
export function tagLayer<L extends KnowledgeLayer, T>(layer: L, value: T): LayerItem<L, T> {
  if (layer !== "expertise" && containsPackContent(value)) throw new LayerViolationError("pack_content_not_allowed", layer, "expertise");
  const item = Object.freeze({ layer, value }) as unknown as LayerItem<L, T>;
  issued.add(item);
  return item;
}

export const asMemory = <T>(value: NotAPack<T>): LayerItem<"memory", T> => tagLayer("memory", value as T);
export const asCompanyKnowledge = <T>(value: NotAPack<T>): LayerItem<"company_knowledge", T> => tagLayer("company_knowledge", value as T);
export const asExpertise = <T>(value: T): LayerItem<"expertise", T> => tagLayer("expertise", value);
export const asCurrentContext = <T>(value: NotAPack<T>): LayerItem<"current_context", T> => tagLayer("current_context", value as T);

/** Er verdien et lag-element UTSTEDT av `tagLayer` (medlemskap, ikke bare en `layer`-tagg)? En forfalsket `{layer: "memory", value}` eller en deserialisert kopi er det ikke. */
export function isLayerItem(value: unknown): value is AnyLayerItem {
  if (value === null || typeof value !== "object" || !issued.has(value)) return false;
  const v = value as { layer?: unknown };
  return isKnowledgeLayer(v.layer) && "value" in v;
}

/** Kjoeretidssjekk (ogsaa for ukjent/castet input): verdien maa vaere et UTSTEDT lag-element merket med NOEYAKTIG dette laget. */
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

/**
 * Setter sammen en kontekst. Kaster `LayerViolationError` hvis et element ikke er utstedt av `tagLayer`, ligger i feil plass (f.eks. en pakke i `memory`), eller hvis en ikke-ekspertise-plass inneholder
 * pakkeinnhold (verdien kan ha endret seg etter merking). Ingen element flyttes eller konverteres.
 */
export function composeContext(parts: ContextParts): ContextBundle {
  const take = <L extends KnowledgeLayer>(layer: L, items: ReadonlyArray<LayerItem<L, unknown>> | undefined): ReadonlyArray<LayerItem<L, unknown>> => {
    const list = items ?? [];
    for (const item of list) {
      assertLayer(item, layer);
      if (layer !== "expertise" && containsPackContent(item.value)) throw new LayerViolationError("pack_content_not_allowed", layer, "expertise");
    }
    return Object.freeze([...list]);
  };
  return Object.freeze({
    memory: take("memory", parts.memory),
    company_knowledge: take("company_knowledge", parts.company_knowledge),
    expertise: take("expertise", parts.expertise),
    current_context: take("current_context", parts.current_context)
  });
}
