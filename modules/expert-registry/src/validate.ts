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

/** Et sikkert token til visning (sti/detalj fra biblioteket kan inneholde tekst fra utkastet): kun tegn uten kontroll- og formateringsfare, ellers `invalid`. */
export function safeToken(value: unknown, max: number): string {
  return typeof value === "string" && value.length > 0 && value.length <= max && /^[A-Za-z0-9_.:[\]-]+$/.test(value) ? value : "invalid";
}
