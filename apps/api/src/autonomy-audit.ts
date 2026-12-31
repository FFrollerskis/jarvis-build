// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { canonicalizeStrict, type IdentityContext, type JsonValue } from "@jarvis/contracts";
import { scanForSecrets, scanStructuredForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import type { AutonomyClearAuditHook, AutonomyGrantAuditHook, AutonomyGrantOptions, RevokedAutonomyBinding, RevokedAutonomyImage, SituationAutonomyPolicy } from "@jarvis/situations";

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

/** Hvert objekt-/liste-felt i `payload.before` (og `after`) og hvert element i `payload.before_scoped`/`removed`/`restored` større enn grensen (serialisert) erstattes av en størrelsesmerknad; resten redigeres. */
export function redactAuditPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(payload)) {
    let value = redactAuditValue(raw);
    if (key === "before" || key === "after") value = capBeforeImage(value);
    else if ((key === "before_scoped" || key === "removed" || key === "restored") && Array.isArray(value)) value = value.map(capBeforeImage);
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
 * Fingeravtrykk av parameterobjektet slik det FAKTISK er (før redigering og avkorting). Kun for et objekt uten hemmelighetsfunn: finnes det en, utelates fingeravtrykket og bindingen kan ikke gjenopprettes
 * fra raden (verdien lagres aldri, og et fingeravtrykk av den skrives heller ikke).
 */
function parametersDigest(parameters: unknown): string | undefined {
  try {
    if (scanStructuredForSecrets(parameters).findings.length > 0) return undefined;
    return createHash("sha256").update(canonicalizeStrict(parameters), "utf8").digest("hex");
  } catch {
    return undefined;
  }
}

/** Alt som skal til for å vise (og, når verdien er uredigert, gjenskape) en bindingsrad. */
function bindingImage(row: SituationAutonomyPolicy): Record<string, unknown> {
  const parameters = row.parameters ?? null;
  const digest = parametersDigest(parameters);
  return {
    scope_key: row.scope_key, tool_id: row.tool_id, action: row.action, enabled: row.enabled === true, parameters,
    ...(digest !== undefined ? { parameters_digest: digest } : {}),
    actor_person_id: row.actor_person_id ?? null, expires_at: isoOrNull(row.expires_at), updated_at: isoOrNull(row.updated_at),
    max_acts_per_day: row.max_acts_per_day, acts_window_start: isoOrNull(row.acts_window_start), acts_in_window: row.acts_in_window
  };
}

/** Raden `autonomy_binding.revoked` (skrevet med den gitte klienten = i samme transaksjon som slettingen). */
async function writeRevoked(client: pg.PoolClient, entry: Parameters<AutonomyClearAuditHook>[1], removed: unknown[], recovery: string): Promise<void> {
  await writeAudit(client, entry.identity, {
    type: "autonomy_binding.revoked", decision: "ALLOW", tool_id: "situations", action: "clear_autonomy_policy", capability_class: "C",
    payload: redactAuditPayload({ domain: entry.domain, memory_space: entry.memory_space, removed_count: removed.length, removed, recovery })
  });
}

const byScope = (rows: readonly SituationAutonomyPolicy[]): SituationAutonomyPolicy[] => [...rows].sort((a, b) => a.scope_key.localeCompare(b.scope_key, "en"));

/**
 * WP-H3 (WPH2 N6): revisjonsraden `autonomy_binding.revoked`, skrevet med den GITTE klienten = i SAMME transaksjon som `DELETE ... RETURNING *` (`SituationEngine.clearAutonomyPolicyScopes`). Atomisk: kaster `writeAudit`, rulles
 * slettingen tilbake. Raden viser NØYAKTIG det som ble slettet (også en binding eieren la til etter at `revoke_requested`-raden leste før-bildet), med ISO-datoer og samme redigering/avkorting som før-bildet. Injiseres på motoren
 * KUN med `JARVIS_CONTROL_AUTONOMY_REVOKE=on` (flagget AV = tilbakekallet er uendret fra main).
 */
export const autonomyClearAuditInTx: AutonomyClearAuditHook = async (client, entry) => {
  const removed = byScope(entry.removed).map((r) => ({
    scope_key: r.scope_key, tool_id: r.tool_id, action: r.action, enabled: r.enabled === true, parameters: r.parameters ?? null,
    actor_person_id: r.actor_person_id ?? null, expires_at: isoOrNull(r.expires_at), updated_at: isoOrNull(r.updated_at)
  }));
  await writeRevoked(client, entry, removed, "set_autonomy_policy med verdiene i hvert element i `removed` (domene, tool_id, action, enabled, parameters; `scope_key` rule:<regel> eller category:<kategori> gir `rule`/`category`)");
};

/**
 * WP-AUTONOMY1: samme rad, men med alt gjenopprettingen trenger (fingeravtrykk, døgntak og forbruk; se `readRevokedAutonomy`). Brukes i stedet KUN med grant på, og teksten lover ett-trinns gjenoppretting bare når domenet
 * ikke har flere bindinger (gjenopprettingen avslår ellers med `domain_has_bindings`).
 */
export const autonomyClearAuditRestorableInTx: AutonomyClearAuditHook = async (client, entry) => {
  const remaining = await client.query(`SELECT 1 FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 LIMIT 1`, [entry.removed[0]?.tenant_id, entry.memory_space, entry.domain]);
  await writeRevoked(client, entry, byScope(entry.removed).map(bindingImage), remaining.rows.length === 0
    ? "gjenopprettes i ett steg med executive.restore_autonomy_binding {domain} (kontrollsenteret: «Gjenopprett autonomi») så lenge domenet ikke har bindinger, eller gi en ny binding med executive.set_autonomy_binding (verdiene i `removed`; `scope_key` rule:<regel> eller category:<kategori> gir `rule`/`category`)"
    : "domenet har fortsatt bindinger, så gjenoppretting i ett steg avslås (domain_has_bindings): gi det fjernede på nytt med executive.set_autonomy_binding (verdiene i `removed`; `scope_key` rule:<regel> eller category:<kategori> gir `rule`/`category`)");
};

/** WP-AUTONOMY1: revisjonsraden `autonomy_binding.granted` (ny eller erstattet, med før-bildet) eller `autonomy_binding.restored`, i SAMME transaksjon som skrivingen (kaster den, skrives ingenting). */
export const autonomyGrantAuditInTx: AutonomyGrantAuditHook = async (client, entry) => {
  const granted = entry.kind === "granted";
  await writeAudit(client, entry.identity, {
    type: granted ? "autonomy_binding.granted" : "autonomy_binding.restored", decision: "ALLOW", tool_id: "situations",
    action: granted ? "set_autonomy_policy" : "restore_autonomy_policy", capability_class: "C",
    payload: redactAuditPayload(
      entry.kind === "granted"
        ? {
            domain: entry.domain, memory_space: entry.memory_space, scope_key: entry.scope_key, replaced: entry.before !== null,
            before: entry.before === null ? null : bindingImage(entry.before), after: bindingImage(entry.after),
            recovery: entry.before === null ? "fjern med executive.revoke_autonomy_binding {domain}" : "sett forrige verdier (`before`) med executive.set_autonomy_binding"
          }
        : {
            domain: entry.domain, memory_space: entry.memory_space, restored_count: entry.after.length, restored: entry.after.map(bindingImage), source_audit_id: entry.source_audit_id,
            recovery: "fjern med executive.revoke_autonomy_binding {domain}"
          }
    )
  });
};

/** Høyst så gamle tilbakekall kan gjenopprettes (utløpstid på en binding er høyst 365 dager). */
export const AUTONOMY_RESTORE_WINDOW_DAYS = 365;
/** Kontrollsenteret lister kun tilbakekall fra de siste 90 dagene (eldre gjenopprettes fortsatt med `executive.restore_autonomy_binding`). */
export const AUTONOMY_RESTORE_LIST_DAYS = 90;

/** Én rad i revisjonsbildet; alt annet (eldre form, redigert, avkortet) gjør HELE bildet ufullstendig. */
const RevokedRow = z.object({
  scope_key: z.string().regex(/^(\*|rule:[a-z_]{3,30}:[a-z_]{3,60}|category:[a-z][a-z_]{2,40})$/),
  tool_id: z.string().min(1), action: z.string().min(1), enabled: z.boolean(), parameters: z.record(z.unknown()), parameters_digest: z.string().regex(/^[0-9a-f]{64}$/),
  expires_at: z.string().datetime().nullable(), max_acts_per_day: z.number().int().min(1).max(500), acts_window_start: z.string().datetime().nullable(), acts_in_window: z.number().int().min(0)
});

function parseRevokedPayload(payload: Record<string, unknown>): RevokedAutonomyBinding[] | null {
  const removed = payload["removed"];
  if (!Array.isArray(removed) || removed.length === 0 || removed.length !== payload["removed_count"]) return null;
  const bindings: RevokedAutonomyBinding[] = [];
  for (const raw of removed) {
    const parsed = RevokedRow.safeParse(raw);
    if (!parsed.success || parametersDigest(parsed.data.parameters) !== parsed.data.parameters_digest) return null;
    bindings.push({
      scope_key: parsed.data.scope_key, tool_id: parsed.data.tool_id, action: parsed.data.action, enabled: parsed.data.enabled, parameters: parsed.data.parameters as Record<string, JsonValue>,
      expires_at: parsed.data.expires_at, max_acts_per_day: parsed.data.max_acts_per_day, acts_window_start: parsed.data.acts_window_start, acts_in_window: parsed.data.acts_in_window
    });
  }
  return new Set(bindings.map((b) => b.scope_key)).size === bindings.length ? bindings : null;
}

/** Motorens leser: siste tilbakekall for ETT domene med motorens egen transaksjonsklient (under domenelåsen). */
export const readRevokedAutonomyInTx: AutonomyGrantOptions["readRevoked"] = async (client, tenantId, memorySpace, domain) => {
  const found = await readRevokedAutonomy(async (sql, params) => (await client.query(sql, params)).rows as Array<Record<string, unknown>>, tenantId, memorySpace, domain);
  return found[0]?.image ?? null;
};

export interface RevokedAutonomyDomain {
  domain: string;
  image: RevokedAutonomyImage;
}

/**
 * Siste tilbakekall pr. domene for (tenant, rom), eller for ett domene. `query` kjører med samme klient/tenant-kontekst som kalleren (gjenopprettingen: i transaksjonen under domenelåsen).
 */
export async function readRevokedAutonomy(
  query: (sql: string, params: unknown[]) => Promise<Array<Record<string, unknown>>>,
  tenantId: string,
  memorySpace: string,
  domain: string | null = null,
  windowDays: number = AUTONOMY_RESTORE_WINDOW_DAYS
): Promise<RevokedAutonomyDomain[]> {
  const rows = await query(
    `SELECT DISTINCT ON (payload->>'domain') audit_id, at, payload FROM audit_events
      WHERE tenant_id = $1 AND type = 'autonomy_binding.revoked' AND payload->>'memory_space' = $2 AND ($3::text IS NULL OR payload->>'domain' = $3) AND at >= now() - make_interval(days => $4::integer)
      ORDER BY payload->>'domain', audit_id DESC LIMIT 50`,
    [tenantId, memorySpace, domain, windowDays]
  );
  return rows.map((row) => {
    const payload = (row["payload"] ?? {}) as Record<string, unknown>;
    const meta = { source_audit_id: String(row["audit_id"]), revoked_at: isoOrNull(row["at"]) ?? "" };
    const bindings = parseRevokedPayload(payload);
    return { domain: String(payload["domain"] ?? ""), image: bindings === null ? { complete: false, ...meta } : { complete: true, ...meta, bindings } };
  });
}
