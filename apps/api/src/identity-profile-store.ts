// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { assertOrgDirectWrite, enterErasureFence, RetrievalGuard, scanForSecrets, writeAudit } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-JX6a (JX6-02): den versjonerte identitets- og oppdragsprofilen (`identity_profile_versions`, migrasjon 225). Eierskrevet tekst om hvem Jarvis er.
 * Profilen er DATA, aldri autoritet: ingen policy, tillatelse, ruting, verktøyutvalg eller systemprompt leser den (eneste leser er selvdiagnosens merkede lesefelt).
 * Append-only: en ny versjon (også en tilbakerulling) er en ny rad. Rommet er alltid `personal`.
 */
export const IDENTITY_PROFILE_LIMITS = { name: 80, role: 200, mission: 2000, values: 2000, working_style: 2000 } as const;

export interface IdentityProfileInput {
  name: string;
  role: string;
  mission: string;
  values?: string;
  working_style?: string;
}

export interface IdentityProfileVersion {
  version: number;
  name: string;
  role: string;
  mission: string;
  values: string;
  working_style: string;
  active: boolean;
  previous_version: number | null;
  restored_from_version: number | null;
  source: "owner_write" | "owner_rollback";
  author_person_id: string;
  created_at: string;
  deactivated_at: string | null;
}

export type IdentityProfileFailure =
  | { ok: false; error: "invalid_field" | "secret_detected"; field: string }
  | { ok: false; error: "version_conflict"; active_version: number | null }
  | { ok: false; error: "version_not_found" | "already_active" };

export type IdentityProfileResult = { ok: true; profile: IdentityProfileVersion } | IdentityProfileFailure;

type Field = keyof typeof IDENTITY_PROFILE_LIMITS;
type Content = Record<Field, string>;

const FIELDS: readonly Field[] = ["name", "role", "mission", "values", "working_style"];
const REQUIRED: ReadonlySet<Field> = new Set<Field>(["name", "role", "mission"]);
const SINGLE_LINE: ReadonlySet<Field> = new Set<Field>(["name", "role"]);
// Usynlige og retningsstyrende tegn kan skjule innhold for den som leser teksten, men likevel nå en modell: formattegn, alt Unicode merker som ignorerbart (tagg-tegn, variasjonsvelgere, fyllertegn) og linje-/avsnittsskiller.
// ZWJ (U+200D) og VS16 (U+FE0F) tillates for sammensatte emoji (samme mønster som `content-sensitivity.ts`, der de fjernes før klassifisering).
const HIDDEN = /\p{Cf}|\p{Default_Ignorable_Code_Point}|\p{Zl}|\p{Zp}/u;
const EMOJI_JOINERS = /\u200d|\ufe0f/g;

function acceptableText(field: Field, value: string): boolean {
  const checked = SINGLE_LINE.has(field) ? value : value.replace(/[\n\r\t]/g, "");
  return !/\p{Cc}/u.test(checked) && !HIDDEN.test(checked.replace(EMOJI_JOINERS, ""));
}

/** Ren validering: kun de fem kjente feltene, lengder i tegn (som databasens `char_length`), ingen kontrolltegn, og ingen hemmeligheter. Lagrer aldri en redigert versjon av noe avvist. */
export function parseIdentityProfileInput(input: unknown): { ok: true; content: Content } | IdentityProfileFailure {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, error: "invalid_field", field: "input" };
  const raw = input as Record<string, unknown>;
  const unknownKey = Object.keys(raw).find((k) => !(FIELDS as readonly string[]).includes(k));
  if (unknownKey !== undefined) return { ok: false, error: "invalid_field", field: /^[a-z_]{1,40}$/.test(unknownKey) ? unknownKey : "input" };
  const content = {} as Content;
  for (const field of FIELDS) {
    const value = raw[field] ?? "";
    if (typeof value !== "string") return { ok: false, error: "invalid_field", field };
    const text = value.trim();
    const length = [...text].length;
    if ((REQUIRED.has(field) && length === 0) || length > IDENTITY_PROFILE_LIMITS[field] || !acceptableText(field, text)) return { ok: false, error: "invalid_field", field };
    if (scanForSecrets(text).findings.length > 0) return { ok: false, error: "secret_detected", field };
    content[field] = text;
  }
  return { ok: true, content };
}

const COLUMNS = "tenant_id, memory_space_id, version, person_id, source, name, role_title, mission, values_text, working_style, previous_version, restored_from_version, active, created_at, deactivated_at";

interface Row {
  tenant_id: string; memory_space_id: string;
  version: number; person_id: string; source: "owner_write" | "owner_rollback"; name: string; role_title: string; mission: string; values_text: string; working_style: string;
  previous_version: number | null; restored_from_version: number | null; active: boolean; created_at: Date; deactivated_at: Date | null;
}

const toVersion = (r: Row): IdentityProfileVersion => ({
  version: r.version, name: r.name, role: r.role_title, mission: r.mission, values: r.values_text, working_style: r.working_style,
  active: r.active, previous_version: r.previous_version, restored_from_version: r.restored_from_version, source: r.source, author_person_id: r.person_id,
  created_at: r.created_at.toISOString(), deactivated_at: r.deactivated_at === null ? null : r.deactivated_at.toISOString()
});

export const IDENTITY_PROFILE_HISTORY_MAX = 100;

export class IdentityProfileStore {
  private readonly pool: pg.Pool;
  private readonly guard: RetrievalGuard;

  constructor(pool: pg.Pool, options: { guard?: RetrievalGuard } = {}) {
    this.pool = pool;
    this.guard = options.guard ?? RetrievalGuard.forPool(pool);
  }

  private read<T>(tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withMemoryTransaction(this.pool, tenantId, ["personal"], fn);
  }

  /** Rader utenfor forespurt tenant og rommet `personal` slippes aldri videre (tredje forsvarslinje over SQL-filteret og RLS). */
  private admit(rows: readonly Row[], entry: string, tenantId: string): Row[] {
    return this.guard.admit(rows, { entry, tenantId, spaces: ["personal"] });
  }

  async active(tenantId: string): Promise<IdentityProfileVersion | null> {
    return this.read(tenantId, async (client) => {
      const r = await client.query<Row>(`SELECT ${COLUMNS} FROM identity_profile_versions WHERE tenant_id = $1 AND active`, [tenantId]);
      const row = this.admit(r.rows, "app:IdentityProfileStore.active", tenantId)[0];
      return row ? toVersion(row) : null;
    });
  }

  /** Nyeste versjon først. */
  async history(tenantId: string, limit = 20): Promise<IdentityProfileVersion[]> {
    const bounded = Math.min(Math.max(Math.trunc(limit) || 1, 1), IDENTITY_PROFILE_HISTORY_MAX);
    return this.read(tenantId, async (client) => {
      const r = await client.query<Row>(`SELECT ${COLUMNS} FROM identity_profile_versions WHERE tenant_id = $1 ORDER BY version DESC LIMIT $2`, [tenantId, bounded]);
      return this.admit(r.rows, "app:IdentityProfileStore.history", tenantId).map(toVersion);
    });
  }

  /** Ny versjon fra eierens tekst. `expectedVersion`: aktiv versjon kalleren så (0 = ingen profil); avvik gir `version_conflict`. */
  async save(identity: IdentityContext, input: unknown, expectedVersion?: number): Promise<IdentityProfileResult> {
    const parsed = parseIdentityProfileInput(input);
    if (!parsed.ok) return parsed;
    return this.write(identity, expectedVersion, async () => ({ ok: true, content: parsed.content, source: "owner_write", restoredFrom: null }));
  }

  /** Ruller tilbake ved å lage en NY versjon med innholdet til `version`; gamle rader endres aldri. */
  async rollback(identity: IdentityContext, version: number, expectedVersion?: number): Promise<IdentityProfileResult> {
    if (!Number.isSafeInteger(version) || version < 1) return { ok: false, error: "version_not_found" };
    return this.write(identity, expectedVersion, async (client) => {
      const r = await client.query<Row>(`SELECT ${COLUMNS} FROM identity_profile_versions WHERE tenant_id = $1 AND version = $2`, [identity.tenant_id, version]);
      const target = this.admit(r.rows, "app:IdentityProfileStore.rollback", identity.tenant_id)[0];
      if (!target) return { ok: false, error: "version_not_found" };
      if (target.active) return { ok: false, error: "already_active" };
      // Gammel tekst skannes på nytt (dagens skanner), så ingen skrivevei går utenom kontrollen.
      const parsed = parseIdentityProfileInput({ name: target.name, role: target.role_title, mission: target.mission, values: target.values_text, working_style: target.working_style });
      if (!parsed.ok) return parsed;
      return { ok: true, content: parsed.content, source: "owner_rollback", restoredFrom: version };
    });
  }

  private async write(
    identity: IdentityContext,
    expectedVersion: number | undefined,
    pick: (client: pg.PoolClient) => Promise<{ ok: true; content: Content; source: "owner_write" | "owner_rollback"; restoredFrom: number | null } | IdentityProfileFailure>
  ): Promise<IdentityProfileResult> {
    const tenant = identity.tenant_id;
    // Direkte skriver (ikke via ToolGateway): en organisasjon uten skrivetilgang tar ikke imot profilen (samme port som chat og minne; uten JARVIS_MC_MEMBERSHIP_V2 en ren gjennomgang).
    await assertOrgDirectWrite(identity.tenant_id, "identity_profile");
    return withMemoryTransaction<IdentityProfileResult>(this.pool, tenant, ["personal"], async (client) => {
      await enterErasureFence(client, tenant);
      // Én skriver om gangen per tenant: versjonsnummeret og «den aktive» leses og skrives uten hull.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis_identity_profile:${tenant}`]);
      const state = (await client.query<{ active_version: number | null; last_version: number }>(
        "SELECT max(version) FILTER (WHERE active) AS active_version, coalesce(max(version), 0) AS last_version FROM identity_profile_versions WHERE tenant_id = $1",
        [tenant]
      )).rows[0]!;
      if (expectedVersion !== undefined && (state.active_version ?? 0) !== expectedVersion) return { ok: false, error: "version_conflict", active_version: state.active_version };
      const picked = await pick(client);
      if (!picked.ok) return picked;
      if (state.active_version !== null) {
        await client.query("UPDATE identity_profile_versions SET active = false, deactivated_at = clock_timestamp() WHERE tenant_id = $1 AND version = $2 AND active", [tenant, state.active_version]);
      }
      const c = picked.content;
      const inserted = await client.query<Row>(
        `INSERT INTO identity_profile_versions (tenant_id, version, person_id, memory_space_id, session_id, task_id, source, name, role_title, mission, values_text, working_style, previous_version, restored_from_version, active)
         VALUES ($1, $2, $3, 'personal', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true)
         RETURNING ${COLUMNS}`,
        [tenant, state.last_version + 1, identity.person_id, identity.session_id, null, picked.source, c.name, c.role, c.mission, c.values, c.working_style, state.active_version, picked.restoredFrom]
      );
      const profile = toVersion(inserted.rows[0]!);
      await writeAudit(client, identity, {
        type: picked.source === "owner_rollback" ? "identity_profile.rolled_back" : "identity_profile.version_saved",
        decision: "allow", tool_id: "identity_profile", action: picked.source === "owner_rollback" ? "rollback" : "save",
        payload: { version: profile.version, previous_version: profile.previous_version, restored_from_version: profile.restored_from_version }
      });
      return { ok: true, profile };
    }, { isolation: "read committed" });
  }
}
