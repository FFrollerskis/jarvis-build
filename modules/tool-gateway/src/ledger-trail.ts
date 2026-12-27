/**
 * WP-SECFIX25: sporet som går foran en effekt (se migrasjon 319). Hver skrivende handling (klasse B, C og D) reserverer en ledger-rad FØR leverandørkallet, med eller uten kallers idempotensnøkkel. Her ligger det som hører til
 * raden: den genererte nøkkelen for et kall uten egen nøkkel, stempelet om hvem som reserverte, og avtrykket som hindrer at en lik skriving utføres så lenge raden etter forrige forsøk sperrer (`BLOCKING_KEYLESS_ROWS`).
 */
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { canonicalStringify, isSafetySwitchAction, type IdentityContext, type JsonValue } from "@jarvis/contracts";
import { LEDGER_RESERVED_FLOOR_MINUTES } from "./ledger-reconcile.ts";

/** Forstavelsen på en generert nøkkel (kallet hadde ingen). En rad med kallers egen nøkkel har aldri noe avtrykk, så forstavelsen i en slik nøkkel betyr ingenting. */
export const KEYLESS_KEY_PREFIX = "keyless:";

export const newKeylessReservationKey = (): string => `${KEYLESS_KEY_PREFIX}${randomUUID()}`;

/**
 * Radene som hindrer en lik skriving uten nøkkel: forsøk uten ført utfall (pågår, eller ferdigstillingen feilet, også etter sveipet), og et ført men ubekreftet utfall når raden ble merket slik (`keyless_block_unverified`:
 * en gjentakelse kan gi en ny effekt, og avstemmingen er på så eieren kan avklare). Samme predikat som den delvise unike indeksen i migrasjon 319.
 */
export const BLOCKING_KEYLESS_ROWS = "(status IN ('reserved', 'unknown_outcome') OR (keyless_block_unverified AND status IN ('unverified', 'needs_resolution')))";

/**
 * Uten avstemmingen har eieren ingen vei til å avklare, så en sperre får ikke vare evig: etter et vindu slippes avtrykket. Statusen røres ikke (utfallet er fortsatt ukjent).
 * Gulvet er det samme som en reservasjon tidligst kan avstemmes ved (migrasjon 154), og databasen (migrasjon 319) håndhever det. En definisjon med lang frist får et lengre vindu, se `keylessBlockWindowMinutes`.
 */
export const KEYLESS_BLOCK_WINDOW_FLOOR_MINUTES = LEDGER_RESERVED_FLOOR_MINUTES;

/**
 * Vinduet for én definisjon, i hele minutter. Kallet og tilbakelesingen kan hver bruke hele `timeout_ms` mens raden står `reserved`, så vinduet dekker begge (rundet opp) pluss ett minutt til ferdigstillingen, og er aldri under gulvet.
 */
export function keylessBlockWindowMinutes(timeoutMs: number): number {
  return Math.max(KEYLESS_BLOCK_WINDOW_FLOOR_MINUTES, Math.ceil((2 * timeoutMs) / 60_000) + 1);
}

/** Slipper sperrene med dette avtrykket som er eldre enn definisjonens vindu. Må kjøres i SAMME transaksjon som den nye reservasjonen: den delvis unike indeksen gir da fortsatt høyst én effekt. */
export async function releaseStaleKeylessBlocks(client: pg.PoolClient, tenantId: string, fingerprint: string, timeoutMs: number): Promise<Array<{ idempotency_key: string; status: string }>> {
  const released = await client.query(
    "UPDATE tool_executions SET keyless_fingerprint = NULL WHERE tenant_id = $1 AND keyless_fingerprint = $2 AND executed_at < now() - make_interval(mins => $3::int) RETURNING idempotency_key, status",
    [tenantId, fingerprint, keylessBlockWindowMinutes(timeoutMs)]
  );
  return released.rows as Array<{ idempotency_key: string; status: string }>;
}

/** Transaksjonslokalt: triggeren på `tool_executions` stempler raden med hvem som reserverte den. Må kjøres i SAMME transaksjon som INSERT eller re-arm. */
export async function stampLedgerActor(client: pg.PoolClient, identity: IdentityContext, corr: { task_id?: string; trace_id?: string }): Promise<void> {
  await client.query(
    "SELECT set_config('jarvis.ledger_actor_person', $1, true), set_config('jarvis.ledger_actor_session', $2, true), set_config('jarvis.ledger_actor_kind', $3, true), set_config('jarvis.ledger_task_id', $4, true), set_config('jarvis.ledger_trace_id', $5, true)",
    [identity.person_id, identity.session_id ?? "", identity.person_id === "system" ? "system" : "person", corr.task_id ?? "", corr.trace_id ?? ""]
  );
}

/**
 * Hva som gjør to skrivinger uten nøkkel til «den samme»: verktøy, handling, tenant, person og parametrene (uten definisjonens egne flyktige felt, `digest_exclude_parameters`). Til forskjell fra ledgerens forespørselsdigest beholdes en
 * parameter som heter `idempotency_key`: finansverktøyet bærer betalingsintensjonens nøkkel der, og to intensjoner er to skrivinger. Sikkerhetsbrytere får `null` (de skal aldri stoppes av et tidligere forsøk).
 * Parametre som ikke kan gjøres om til kanonisk JSON kan ikke sammenlignes: da gjelder avtrykket hele (verktøy, handling, tenant, person), altså strengere, aldri løsere.
 */
export function keylessFingerprint(
  request: { tool_id: string; action: string; identity: Pick<IdentityContext, "tenant_id" | "person_id">; parameters: Record<string, JsonValue> }, exclude: readonly string[] | undefined
): string | null {
  if (isSafetySwitchAction(request.tool_id, request.action)) return null;
  const head: JsonValue[] = [request.tool_id, request.action, request.identity.tenant_id, request.identity.person_id];
  let body: string;
  try {
    const skip = new Set(exclude ?? []);
    const parameters = Object.fromEntries(Object.entries(request.parameters).filter(([name]) => !skip.has(name)));
    body = canonicalStringify([...head, parameters]);
  } catch {
    body = canonicalStringify(head);
  }
  return createHash("sha256").update(body, "utf8").digest("hex");
}
