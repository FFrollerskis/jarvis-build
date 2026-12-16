// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { scanForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import type { AutonomyClearAuditHook } from "@jarvis/situations";

/**
 * WP-H2 (gjennomgang L1): revisjonsraden som skrives og COMMITTES FØR eierens autonomi-binding slettes (`ExecutiveService.revokeAutonomyBinding` kaller den; `main.ts` injiserer den som `autonomyAudit`).
 * Én kort tenant-transaksjon mot den append-only `audit_events`-tabellen (`writeAudit`, samme primitiv som resten av revisjonen) - kaster den, utføres ingen sletting (fail-closed i tjenesten).
 *
 * Før-bildet (domene, verktøy, handling, aktiv/av, parametre) er bindingens EGNE verdier, eierens egen konfigurasjon, så den kan gjenopprettes med `set_autonomy_policy`. Hver streng i raden går likevel
 * gjennom hemmelighetsskanneren (`scanForSecrets`) før den lagres, og et for stort parameterobjekt erstattes av en størrelsesmerknad (revisjonsraden er ikke et lager).
 */

/** Øvre grense for den serialiserte lengden på ett parameterobjekt i revisjonsraden. */
export const AUTONOMY_AUDIT_MAX_VALUE_CHARS = 4_000;
const MAX_DEPTH = 6;
/** WP-H3 (N6): høyst så mange elementer/nøkler per liste/objekt i en revisjonsverdi; resten erstattes av en markør (aldri en stille avkorting). */
const MAX_ENTRIES = 50;
/** Nøkkelen som bærer avkortingsmarkøren i et objekt (en liste får markøren som siste element). */
export const AUTONOMY_AUDIT_TRUNCATION_KEY = "[avkortet]";

/** Redigerer hemmeligheter i alle strenger (blader og nøkler) i en JSON-lignende verdi, og kapper dybde og størrelse (med en markør som sier hvor mye som ble utelatt). Aldri kaster. */
export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scanForSecrets(value).text;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) return "[avkortet: for dypt]";
  if (Array.isArray(value)) {
    const kept: unknown[] = value.slice(0, MAX_ENTRIES).map((v) => redactAuditValue(v, depth + 1));
    if (value.length > MAX_ENTRIES) kept.push(`[avkortet: ${value.length - MAX_ENTRIES} elementer til]`);
    return kept;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, v] of entries.slice(0, MAX_ENTRIES)) out[scanForSecrets(key).text] = redactAuditValue(v, depth + 1);
    if (entries.length > MAX_ENTRIES) out[AUTONOMY_AUDIT_TRUNCATION_KEY] = `[avkortet: ${entries.length - MAX_ENTRIES} nøkler til]`;
    return out;
  }
  return null;
}

/** Et før-bilde (`before`, og hvert element i `before_scoped`) med et for stort parameterobjekt (serialisert) får det erstattet av en størrelsesmerknad. */
function capBeforeImage(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const image = value as Record<string, unknown>;
  const serializedParameters = JSON.stringify(image["parameters"] ?? null);
  return serializedParameters.length > AUTONOMY_AUDIT_MAX_VALUE_CHARS ? { ...image, parameters: null, parameters_omitted: `for stort (${serializedParameters.length} tegn)` } : image;
}

/** Hvert objekt-/liste-felt i `payload.before` og hvert element i `payload.before_scoped` (WP-G4b: regel-/kategoribindinger i samme domene) større enn grensen (serialisert) erstattes av en størrelsesmerknad; resten redigeres. */
export function redactAuditPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(payload)) {
    let value = redactAuditValue(raw);
    if (key === "before") value = capBeforeImage(value);
    else if ((key === "before_scoped" || key === "removed") && Array.isArray(value)) value = value.map(capBeforeImage);
    out[key] = value;
  }
  return out;
}

export type AutonomyAuditWriter = (
  identity: IdentityContext,
  entry: { type: string; tool_id: string; action: string; payload: Record<string, unknown> }
) => Promise<void>;

export function createAutonomyAudit(pool: pg.Pool): AutonomyAuditWriter {
  return (identity, entry) =>
    withTenantTransaction<void>(pool, identity.tenant_id, (client) =>
      writeAudit(client, identity, { type: entry.type, decision: "ALLOW", tool_id: entry.tool_id, action: entry.action, capability_class: "C", payload: redactAuditPayload(entry.payload) })
    );
}

/** Tidsstempel fra databasen (Date) eller en streng som ISO 8601; `null` når det mangler. Aldri `Date.toString()`. */
function isoOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

/**
 * WP-H3 (WPH2 N6): revisjonsraden `autonomy_binding.revoked`, skrevet med den GITTE klienten = i SAMME transaksjon som `DELETE ... RETURNING *` (`SituationEngine.clearAutonomyPolicyScopes`). Atomisk: kaster `writeAudit`, rulles
 * slettingen tilbake. Raden viser NØYAKTIG det som ble slettet (også en binding eieren la til etter at `revoke_requested`-raden leste før-bildet), med ISO-datoer og samme redigering/avkorting som før-bildet. Injiseres på motoren
 * KUN med `JARVIS_CONTROL_AUTONOMY_REVOKE=on` (flagget AV = tilbakekallet er uendret fra main).
 */
export const autonomyClearAuditInTx: AutonomyClearAuditHook = async (client, entry) => {
  const removed = [...entry.removed].sort((a, b) => a.scope_key.localeCompare(b.scope_key, "en")).map((r) => ({
    scope_key: r.scope_key, tool_id: r.tool_id, action: r.action, enabled: r.enabled === true, parameters: r.parameters ?? null,
    actor_person_id: r.actor_person_id ?? null, expires_at: isoOrNull(r.expires_at), updated_at: isoOrNull(r.updated_at)
  }));
  await writeAudit(client, entry.identity, {
    type: "autonomy_binding.revoked", decision: "ALLOW", tool_id: "situations", action: "clear_autonomy_policy", capability_class: "C",
    payload: redactAuditPayload({
      domain: entry.domain, memory_space: entry.memory_space, removed_count: removed.length, removed,
      recovery: "set_autonomy_policy med verdiene i hvert element i `removed` (domene, tool_id, action, enabled, parameters; `scope_key` rule:<regel> eller category:<kategori> gir `rule`/`category`)"
    })
  });
};
