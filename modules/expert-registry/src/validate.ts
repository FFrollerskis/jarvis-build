import { RegistryError } from "./errors.ts";
import type { ActorMeta } from "./store.ts";

/**
 * WP-EX0b: lukkede formater for alt kalleren bestemmer (tenant, person, kilde, oppgave, sesjon, idempotensnøkkel). Databasen har SAMME mønstre som CHECK-er (migrasjon 190), men en feil skal komme som `invalid_input` før en transaksjon åpnes,
 * ikke som en databasefeil. Verdiene gjengis aldri i feilen (kun navnet på feltet).
 */
export const REF_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
export const SOURCE_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/;
export const TASK_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SYSTEM_PERSON = "system";

export interface ActorInput {
  /** Personen (eller `system`) revisjonen merkes med. */
  readonly person_id: string;
  /** Hvor kallet kom fra: et lukket token, f.eks. `cli`. */
  readonly source: string;
  readonly task_id?: string | null;
  readonly session_id?: string | null;
}

export const actorRefOf = (personId: string): string => (personId === SYSTEM_PERSON ? `service:${SYSTEM_PERSON}` : `user:${personId}`);

export function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== "string" || !REF_ID_PATTERN.test(tenantId)) throw new RegistryError("invalid_input", "tenant_id");
}

export function assertIdempotencyKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(key)) throw new RegistryError("invalid_input", "idempotency_key");
}

/** Validerer aktøren og gir metadataene som lagres på radene. Kaster `invalid_input` med feltnavnet. */
export function actorMetaOf(actor: ActorInput): ActorMeta {
  if (typeof actor.person_id !== "string" || !REF_ID_PATTERN.test(actor.person_id)) throw new RegistryError("invalid_input", "person_id");
  if (typeof actor.source !== "string" || !SOURCE_PATTERN.test(actor.source)) throw new RegistryError("invalid_input", "source");
  const task = actor.task_id ?? null;
  const session = actor.session_id ?? null;
  if (task !== null && (typeof task !== "string" || !TASK_PATTERN.test(task))) throw new RegistryError("invalid_input", "task_id");
  if (session !== null && (typeof session !== "string" || !TASK_PATTERN.test(session))) throw new RegistryError("invalid_input", "session_id");
  return { actor_ref: actorRefOf(actor.person_id), source: actor.source, task_id: task, session_id: session };
}

/**
 * Strukturelle grenser for et utkast. De kontrolleres FØRST i `prepare` (før hemmelighetsskanning og kompilering), iterativt og med avbrudd ved første brudd: kostnaden avhenger aldri av hvor stort utkastet er, så en liste på en million elementer eller en
 * dybde på hundre tusen nivåer avvises før noe annet arbeid gjøres, og avvisningen er en lukket `pack_too_large` (aldri en lagringsfeil, aldri en kastet feil). Tallene er ikke valgt fritt:
 *  - `MAX_PACK_CLAIMS` og `MAX_PACK_SOURCES` er tallene i CHECK-en `expert_versions_counts_ck` (migrasjon 190); en test leser dem fra migrasjonsteksten og feiler ved avvik.
 *  - `MAX_DRAFT_ARRAY` er den høyeste listegrensen i pakkeskjemaet (claims); en test leser skjemaet og feiler om en grense ligger over.
 *  - `MAX_DRAFT_DEPTH` er hemmelighetsskannerens dybdegrense (en test leser den), og `MAX_DRAFT_NODES` er skannerens nodegrense. Skanneren teller kun beholdere og tall i lister, ikke strengblader; her telles ALLE verdier, så taket binder også kompileringen,
 *    som koster i størrelsesorden ti mikrosekunder per strengnode (målt).
 * En realistisk pakke avvises ikke av disse: den største målte (5000 minimale claims) har ca. 90 000 verdier. En kunstig tett eller duplikatrik pakke (tall koster bare to byte hver i kanonisk tekst) kan likevel overstige `MAX_DRAFT_NODES` og avvises som `pack_too_large` med detalj `nodes`: grensen er bevisst (lead-beslutning), ikke en garanti om at alt som var gyldig før den kom fortsatt godtas.
 */
export const MAX_PACK_CLAIMS = 5000;
export const MAX_PACK_SOURCES = 2000;
export const MAX_DRAFT_ARRAY = 5000;
export const MAX_DRAFT_DEPTH = 64;
export const MAX_DRAFT_NODES = 500_000;

/** Hvilken strukturell grense et utkast brøt (lukket liste; brukes som `detail` på `pack_too_large`). */
export type DraftLimit = "claims" | "sources" | "array" | "nodes" | "depth";

/**
 * Første strukturelle grense utkastet bryter, eller null. Ren og iterativ (ingen rekursjon på ubetrodd dybde): en eksplisitt stabel, én telling av alle verdier (roten teller) og avbrudd så snart en grense er brutt, så arbeidet er begrenset av `MAX_DRAFT_NODES`
 * uansett utkastets form. En liste sin lengde sjekkes FØR elementene leses (en sparsom liste på milliarder elementer koster ingenting), og barn telles når de legges på stabelen. Binære buffere (typede lister) er blader, som i skanneren: indeksene deres
 * telles ikke som nøkler. Et utkast som ikke lar seg lese (kastende egenskap, tilbakekalt proxy) kaster videre: kalleren avviser det lukket.
 */
export function draftLimitExceeded(draft: unknown): DraftLimit | null {
  if (draft !== null && typeof draft === "object" && !Array.isArray(draft)) {
    const top = draft as Record<string, unknown>;
    const claims = top["claims"];
    if (Array.isArray(claims) && claims.length > MAX_PACK_CLAIMS) return "claims";
    const sources = top["sources"];
    if (Array.isArray(sources) && sources.length > MAX_PACK_SOURCES) return "sources";
  }
  const values: unknown[] = [draft];
  const depths: number[] = [0];
  let nodes = 1;
  while (values.length > 0) {
    const value = values.pop();
    const depth = depths.pop() as number;
    if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) continue;
    if (depth >= MAX_DRAFT_DEPTH) return "depth";
    if (Array.isArray(value)) {
      if (value.length > MAX_DRAFT_ARRAY) return "array";
      nodes += value.length;
      if (nodes > MAX_DRAFT_NODES) return "nodes";
      for (let i = 0; i < value.length; i += 1) {
        values.push(value[i]);
        depths.push(depth + 1);
      }
    } else {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      nodes += keys.length;
      if (nodes > MAX_DRAFT_NODES) return "nodes";
      for (const key of keys) {
        values.push(record[key]);
        depths.push(depth + 1);
      }
    }
  }
  return null;
}

/** Et sikkert token til visning (sti/detalj fra biblioteket kan inneholde tekst fra utkastet): kun tegn uten kontroll- og formateringsfare, ellers `invalid`. */
export function safeToken(value: unknown, max: number): string {
  return typeof value === "string" && value.length > 0 && value.length <= max && /^[A-Za-z0-9_.:[\]-]+$/.test(value) ? value : "invalid";
}
