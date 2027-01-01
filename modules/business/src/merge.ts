import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { canonicalStringify, type JsonValue, type MemorySpace } from "@jarvis/contracts";
import { findCardCharacterProblem, sanitizeParameterValue, scanForSecrets, writeAudit } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-JX4b del a: REVERSIBEL sammenslåing og oppdeling av selskaper og kontakter (runbook `docs/runbooks/WPJX4B_CRM_COMPLETION.md`, migrasjon 226).
 *
 * Garantier, alle i ÉN transaksjon:
 *  - **Merge** krever samme tenant og område, to AKTIVE rader (ingen av dem sammenslått fra før) og navnene eieren ser. Hver barne-rad som peker på kilden flyttes til målet og id-ene skrives i
 *    `business_merge_ledger` (append-only, kun id-er). Kilden blir stående som tombstone (`merged_into_id`). Ingen feltverdier slås sammen og ingen tekst kopieres.
 *  - **Split** flytter tilbake NØYAKTIG radene merge flyttet og som fortsatt peker på målet. Rader som er flyttet videre eller slettet rapporteres og overskrives aldri; rader laget etter merge blir stående og listes.
 *  - **Samtykke** flyttes aldri (`consent_decisions`/`consent_enforcement_events` er append-only): `@jarvis/consent` løser tilstanden over merge-gruppen fra ledgeren (strengeste vinner). En oppdeling skriver i tillegg
 *    restriktive beslutninger på kontaktene som arver en tilbaketrekking eller et avslag (injisert `recordSplitRestrictions`), så også en lesing per kontaktrad (eldre kode) får samme svar.
 *  - **Duplikatkandidater** er deterministiske med lukkede årsakskoder og slås ALDRI sammen automatisk.
 *  - Serialisert per tenant og område (advisory lock) og med radlås (`FOR UPDATE`); databasevaktene i 226 gjør at en samtidig skriving aldri kan feste en ny referanse til en sammenslått rad.
 * Ingen modell, ingen leverandør, ingen nettverk.
 */

export type MergeEntityType = "company" | "contact";
export const MERGE_ENTITY_TYPES: readonly MergeEntityType[] = Object.freeze(["company", "contact"]);
export type MergeMatchReason = "email_exact" | "phone_e164" | "name_same_company" | "company_domain";
export type MergeReasonCode = MergeMatchReason | "manual";
/** Rekkefølgen er styrken: den første som gjelder et par blir `reason_code`, og kandidatene sorteres etter den. */
const MATCH_ORDER: readonly MergeMatchReason[] = Object.freeze(["email_exact", "phone_e164", "name_same_company", "company_domain"]);

export type MergeErrorCode =
  | "invalid_input" | "record_not_found" | "already_merged" | "name_mismatch" | "merge_not_found" | "already_split"
  | "blocked_by_later_merge" | "merge_state_changed" | "idempotency_key_invalid" | "idempotency_key_conflict";

export class BusinessMergeError extends Error {
  constructor(readonly code: MergeErrorCode, detail?: string) {
    super(detail === undefined ? `business_merge:${code}` : `business_merge:${code}: ${detail}`);
    this.name = "BusinessMergeError";
  }
}

export interface SplitConsentRestriction {
  decision_id: string;
  contact_id: string;
  purpose: string;
  state: "withdrawn" | "denied";
}

/**
 * Samtykke-porten: skriver, i oppdelingens transaksjon, de restriksjonene kontaktene arver (`recordSplitRestrictions` fra `@jarvis/consent`). Injiseres av komposisjonen (ingen pakkeavhengighet
 * business -> consent; consent bruker business i sine tester) og er PÅKREVD, så ingen komposisjon kan glemme den.
 */
export type SplitConsentPort = (
  client: pg.PoolClient,
  input: { tenant_id: string; memory_space_id: string; merge_id: string; split_id: string; contact_ids: readonly string[]; actor_person_id: string }
) => Promise<readonly SplitConsentRestriction[]>;

export interface MergeContext {
  actor_person_id: string;
  task_id?: string | undefined;
  session_id?: string | undefined;
  idempotency_key?: string | undefined;
}

export interface MergeInput {
  entity_type: MergeEntityType;
  source_id: string;
  target_id: string;
  /** Navnene eieren ser på bekreftelseskortet: stemmer de ikke med radene, utføres ingenting. */
  source_name: string;
  target_name: string;
}

export interface MergeResult {
  merge_id: string;
  entity_type: MergeEntityType;
  source_id: string;
  target_id: string;
  reason_code: MergeReasonCode;
  /** Antall flyttede rader pr `tabell.kolonne` (aldri innhold). */
  moved: Record<string, number>;
  replayed?: true;
}

export interface SplitInput {
  merge_id: string;
  source_name: string;
  target_name: string;
}

export interface MergeRowRef { table: string; column: string; key: string[] }

export interface SplitResult {
  split_id: string;
  merge_id: string;
  entity_type: MergeEntityType;
  source_id: string;
  target_id: string;
  restored: Record<string, number>;
  /** Flyttet av merge, men peker ikke lenger på målet: står urørt. */
  changed: MergeRowRef[];
  /** Flyttet av merge, men finnes ikke lenger. */
  missing: MergeRowRef[];
  /** Laget etter merge og peker på målet: blir stående (flyttes ikke). */
  created_after_merge: MergeRowRef[];
  /** Restriktive samtykkebeslutninger oppdelingen skrev (kun kontakter; kun id-er og lukkede koder). */
  consent_restrictions: SplitConsentRestriction[];
  replayed?: true;
}

export interface CandidateRecord { id: string; name: string; email?: string; phone?: string; domain?: string; company_id?: string }

export interface MergeCandidate {
  entity_type: MergeEntityType;
  /** Forslaget: den NYESTE slås inn i den ELDSTE (`target`). Eieren velger. */
  source: CandidateRecord;
  target: CandidateRecord;
  reasons: MergeMatchReason[];
  /** Paret har vært slått sammen og delt opp igjen før. */
  previously_split?: true;
}

export interface ActiveMerge {
  merge_id: string;
  entity_type: MergeEntityType;
  source_id: string;
  source_name: string;
  target_id: string;
  target_name: string;
  reason_code: MergeReasonCode;
  created_at: string;
}

export interface CandidateList { candidates: MergeCandidate[]; truncated: boolean; active_merges: ActiveMerge[] }

export interface MoveSpec {
  readonly table: string;
  readonly column: "company_id" | "contact_id" | "linked_business_contact_id";
  /** Radens nøkkel (primærnøkkelen uten tenant). */
  readonly key: readonly string[];
}

const spec = (table: string, column: MoveSpec["column"], ...key: string[]): MoveSpec => Object.freeze({ table, column, key: Object.freeze(key) });

/** Hver kolonne en merge flytter. Katalogvakten (`wpjx4b-merge-catalog.test.ts`) krever at HVER referanse til et selskap eller en kontakt enten står her eller er begrunnet som «merge-bevisst lesing». */
export const MERGE_MOVES: Readonly<Record<MergeEntityType, readonly MoveSpec[]>> = Object.freeze({
  company: Object.freeze([
    spec("business_contacts", "company_id", "contact_id"),
    spec("business_leads", "company_id", "lead_id"),
    spec("business_opportunities", "company_id", "opportunity_id"),
    spec("business_activities", "company_id", "activity_id"),
    spec("business_followups", "company_id", "followup_id"),
    spec("business_open_loops", "company_id", "open_loop_id"),
    spec("support_tickets", "company_id", "ticket_id"),
    spec("contracts", "company_id", "contract_id"),
    spec("product_items", "company_id", "item_id"),
    spec("operations_vendors", "company_id", "vendor_id"),
    spec("product_usage_accounts", "company_id", "account_ref"),
    spec("business_churn_assessments", "company_id", "account_ref", "rule_version")
  ]),
  contact: Object.freeze([
    spec("business_leads", "contact_id", "lead_id"),
    spec("business_opportunities", "contact_id", "opportunity_id"),
    spec("business_activities", "contact_id", "activity_id"),
    spec("business_followups", "contact_id", "followup_id"),
    spec("business_open_loops", "contact_id", "open_loop_id"),
    spec("support_tickets", "contact_id", "ticket_id"),
    spec("contracts", "contact_id", "contract_id"),
    spec("product_items", "contact_id", "item_id"),
    spec("operations_vendors", "contact_id", "vendor_id"),
    spec("conversation_identities", "linked_business_contact_id", "identity_id")
  ])
});

/** Frie e-postdomener: et felles domene her sier ingenting om at to selskaper er det samme. */
const FREE_MAIL_DOMAINS: readonly string[] = Object.freeze([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.no", "live.com", "live.no", "msn.com", "yahoo.com", "yahoo.no", "icloud.com", "me.com", "proton.me",
  "protonmail.com", "aol.com", "gmx.com", "mail.com", "zoho.com", "yandex.com", "online.no", "getmail.no", "broadpark.no", "frisurf.no", "c2i.net", "lyse.net", "altibox.no", "start.no"
]);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const NAME_MAX = 500;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Flere rader enn dette pr type gir `truncated` i stedet for et stille utvalg som ser komplett ut. */
const MAX_SCANNED = 20_000;

const ENTITY = Object.freeze({
  company: Object.freeze({
    table: "business_companies", id: "company_id",
    select: "company_id AS id, name, NULL::text AS email, NULL::text AS phone, domain, NULL::text AS company_id, merged_into_id, created_at"
  }),
  contact: Object.freeze({
    table: "business_contacts", id: "contact_id",
    select: "contact_id AS id, name, email, phone, NULL::text AS domain, company_id, merged_into_id, created_at"
  })
});

/** `$4` er det nye målet (null ved split). */
const TOMBSTONE_SQL = Object.freeze({
  company: "UPDATE business_companies SET merged_into_id = $4 WHERE tenant_id = $1 AND memory_space_id = $2 AND company_id = $3",
  contact: "UPDATE business_contacts SET merged_into_id = $4 WHERE tenant_id = $1 AND memory_space_id = $2 AND contact_id = $3"
});

/** Samme lukkede nøkkelform som pipeline-tjenesten: nøkkelen lagres i endringsloggen, så den er et token og aldri fritekst. */
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:=-]{7,127}$/;

function idempotencyKeyOf(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!IDEMPOTENCY_KEY_RE.test(raw)) throw new BusinessMergeError("idempotency_key_invalid", "8-128 tegn: a-z A-Z 0-9 . _ : = -");
  return raw;
}

const INSERT_LEDGER_SQL = `INSERT INTO business_merge_ledger
  (merge_id, tenant_id, memory_space_id, entity_type, action, source_id, target_id, moved, reason_code, performed_by_person_id, source, task_id, session_id, reverses_merge_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;
const INSERT_CHANGE_SQL = `INSERT INTO business_change_log
  (change_id, tenant_id, memory_space_id, entity_type, entity_id, action, idempotency_key, request_hash, actor_person_id, changed_fields, before_state, after_state)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;

type Moved = Record<string, string[][]>;

/** Endringsloggens `after_state` for en merge/split (kun id-er). Split lagrer også hva den IKKE flyttet tilbake, så en gjentatt forespørsel får nøyaktig samme kvittering. */
interface StoredAfter {
  merge_id?: unknown;
  split_id?: unknown;
  changed?: MergeRowRef[];
  missing?: MergeRowRef[];
  created_after_merge?: MergeRowRef[];
  consent_restrictions?: SplitConsentRestriction[];
}

interface RecordRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  domain: string | null;
  company_id: string | null;
  merged_into_id: string | null;
  created_at: Date;
}

interface LedgerRow {
  merge_id: string;
  entity_type: MergeEntityType;
  action: "merge" | "split";
  source_id: string;
  target_id: string;
  moved: Moved;
  reason_code: MergeReasonCode | "split_requested";
  reverses_merge_id: string | null;
}

export function normalizeName(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

export function normalizeEmail(value: string | null): string | null {
  if (value === null) return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** Domenenøkkel for selskapskandidater: uten skjema, sti, port og `www.`; `null` for frie e-postdomener og for tekst som ikke er et domene. */
export function companyDomainKey(value: string | null): string | null {
  if (value === null) return null;
  const host = (value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0] ?? "").replace(/^[^@]*@/, "").replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.+$/, "");
  if (!/^[^\s@/:]+\.[^\s@/:.]{2,}$/.test(host)) return null;
  return FREE_MAIL_DOMAINS.includes(host) ? null : host;
}

/** Hvordan navnet sammenlignes mot det eieren så: kun Unicode-form og mellomrom (aldri store/små bokstaver). */
function shownName(value: string): string {
  return value.normalize("NFC").replace(/\s+/g, " ").trim();
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID_RE.test(value)) throw new BusinessMergeError("invalid_input", `${field}: ugyldig id`);
  return value;
}

function requireName(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > NAME_MAX) throw new BusinessMergeError("invalid_input", `${field}: ugyldig navn`);
  return value;
}

export function parseEntityType(value: unknown): MergeEntityType {
  if (value === "company" || value === "contact") return value;
  throw new BusinessMergeError("invalid_input", "entity_type: company eller contact");
}

export function parseMergeInput(raw: Record<string, unknown>): MergeInput {
  const entity_type = parseEntityType(raw["entity_type"]);
  const source_id = requireId(raw["source_id"], "source_id");
  const target_id = requireId(raw["target_id"], "target_id");
  if (source_id === target_id) throw new BusinessMergeError("invalid_input", "source_id og target_id er samme rad");
  return { entity_type, source_id, target_id, source_name: requireName(raw["source_name"], "source_name"), target_name: requireName(raw["target_name"], "target_name") };
}

export function parseSplitInput(raw: Record<string, unknown>): SplitInput {
  return { merge_id: requireId(raw["merge_id"], "merge_id"), source_name: requireName(raw["source_name"], "source_name"), target_name: requireName(raw["target_name"], "target_name") };
}

function auditId(value: string | undefined): string | null {
  return value !== undefined && ID_RE.test(value) ? value : null;
}

function requestHash(kind: string, tenantId: string, space: string, input: object): string {
  return createHash("sha256").update(canonicalStringify({ kind, tenantId, space, input } as unknown as JsonValue)).digest("hex");
}

/** Revisjonsradene merkes med personen og økten (task_id står i selve hendelsen). */
function auditSubject(tenantId: string, context: MergeContext): { tenant_id: string; person_id: string; session_id?: string } {
  return { tenant_id: tenantId, person_id: context.actor_person_id, ...(context.session_id !== undefined ? { session_id: context.session_id } : {}) };
}

function countsOf(moved: Moved): Record<string, number> {
  return Object.fromEntries(Object.entries(moved).map(([name, rows]) => [name, rows.length]));
}

const keyText = (parts: readonly unknown[]): string => JSON.stringify(parts);

/** `(k1, k2) IN (SELECT c0, c1 FROM unnest($n::text[], $m::text[]) AS u(c0, c1))` - like godt for én og flere nøkkeldeler. */
function keyFilter(move: MoveSpec, firstParameter: number): string {
  const columns = move.key.map((_, i) => `c${i}`).join(", ");
  const arrays = move.key.map((_, i) => `$${firstParameter + i}::text[]`).join(", ");
  return `(${move.key.join(", ")}) IN (SELECT ${columns} FROM unnest(${arrays}) AS u(${columns}))`;
}

const keyArrays = (move: MoveSpec, rows: readonly string[][]): string[][] => move.key.map((_, i) => rows.map((row) => row[i] as string));
const keyOf = (move: MoveSpec, row: Record<string, unknown>): string[] => move.key.map((column) => String(row[column]));

export class BusinessMergeService {
  constructor(private readonly pool: pg.Pool, private readonly options: { recordSplitRestrictions: SplitConsentPort; normalizePhone?: (raw: string) => string | null }) {}

  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Lesing
  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Deterministiske duplikatforslag (lukkede årsakskoder) og de sammenslåingene som fortsatt kan deles opp. Kun lesing. */
  async listCandidates(tenantId: string, space: MemorySpace, options: { entity_type?: unknown; limit?: unknown } = {}): Promise<CandidateList> {
    const types = options.entity_type === undefined ? MERGE_ENTITY_TYPES : [parseEntityType(options.entity_type)];
    const limit = typeof options.limit === "number" && Number.isFinite(options.limit) ? Math.min(Math.max(Math.trunc(options.limit), 1), MAX_LIMIT) : DEFAULT_LIMIT;
    return withMemoryTransaction(this.pool, tenantId, [space], async (client) => {
      const ledger = (await client.query(
        `SELECT m.merge_id, m.entity_type, m.source_id, m.target_id, m.reason_code, m.created_at,
                EXISTS (SELECT 1 FROM business_merge_ledger s WHERE s.tenant_id = m.tenant_id AND s.reverses_merge_id = m.merge_id) AS reversed
           FROM business_merge_ledger m WHERE m.tenant_id = $1 AND m.memory_space_id = $2 AND m.action = 'merge' ORDER BY m.created_at DESC, m.merge_id`,
        [tenantId, space]
      )).rows as Array<{ merge_id: string; entity_type: MergeEntityType; source_id: string; target_id: string; reason_code: MergeReasonCode; created_at: Date; reversed: boolean }>;
      const splitPairs = ledger.filter((m) => m.reversed).map((m) => keyText([m.entity_type, ...[m.source_id, m.target_id].sort()]));
      let truncated = false;
      const candidates: MergeCandidate[] = [];
      const names = new Map<string, string>();
      for (const type of types) {
        const { table, id, select } = ENTITY[type];
        const rows = (await client.query(
          `SELECT ${select} FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2 ORDER BY created_at, ${id} LIMIT ${MAX_SCANNED + 1}`, [tenantId, space]
        )).rows as RecordRow[];
        if (rows.length > MAX_SCANNED) {
          truncated = true;
          rows.length = MAX_SCANNED;
        }
        for (const row of rows) names.set(keyText([type, row.id]), row.name);
        candidates.push(...this.#candidatePairs(type, rows.filter((row) => row.merged_into_id === null), splitPairs));
      }
      candidates.sort((a, b) => MATCH_ORDER.indexOf(a.reasons[0] as MergeMatchReason) - MATCH_ORDER.indexOf(b.reasons[0] as MergeMatchReason)
        || (a.target.id < b.target.id ? -1 : a.target.id > b.target.id ? 1 : 0) || (a.source.id < b.source.id ? -1 : a.source.id > b.source.id ? 1 : 0));
      if (candidates.length > limit) truncated = true;
      const open = ledger.filter((m) => !m.reversed && types.includes(m.entity_type));
      if (open.length > limit) truncated = true;
      const active = open.slice(0, limit).map((m) => ({
        merge_id: m.merge_id, entity_type: m.entity_type,
        source_id: m.source_id, source_name: names.get(keyText([m.entity_type, m.source_id])) ?? "",
        target_id: m.target_id, target_name: names.get(keyText([m.entity_type, m.target_id])) ?? "",
        reason_code: m.reason_code, created_at: new Date(m.created_at).toISOString()
      }));
      return { candidates: candidates.slice(0, limit), truncated, active_merges: active };
    });
  }

  /** `rows` er aktive rader, eldste først: den eldste i hver gruppe er foreslått mål. */
  #candidatePairs(type: MergeEntityType, rows: readonly RecordRow[], splitPairs: readonly string[]): MergeCandidate[] {
    const groups = new Map<string, RecordRow[]>();
    for (const row of rows) {
      for (const [reason, value] of this.#matchKeys(type, row)) {
        const group = keyText([reason, value]);
        groups.set(group, [...(groups.get(group) ?? []), row]);
      }
    }
    const pairs = new Map<string, { source: RecordRow; target: RecordRow; reasons: MergeMatchReason[] }>();
    for (const [group, members] of groups) {
      const [target, ...others] = members;
      if (target === undefined) continue;
      for (const source of others) {
        const pair = keyText([source.id, target.id]);
        const entry = pairs.get(pair) ?? { source, target, reasons: [] };
        entry.reasons.push((JSON.parse(group) as [MergeMatchReason, string])[0]);
        pairs.set(pair, entry);
      }
    }
    return [...pairs.values()].map(({ source, target, reasons }) => ({
      entity_type: type, source: candidateRecord(source), target: candidateRecord(target),
      reasons: MATCH_ORDER.filter((r) => reasons.includes(r)),
      ...(splitPairs.includes(keyText([type, ...[source.id, target.id].sort()])) ? { previously_split: true as const } : {})
    }));
  }

  /** (årsak, normalisert verdi) for en rad: samme årsak og verdi = kandidat. */
  #matchKeys(type: MergeEntityType, row: RecordRow): Array<[MergeMatchReason, string]> {
    const keys: Array<[MergeMatchReason, string]> = [];
    if (type === "company") {
      const domain = companyDomainKey(row.domain);
      if (domain !== null) keys.push(["company_domain", domain]);
      return keys;
    }
    const email = normalizeEmail(row.email);
    if (email !== null) keys.push(["email_exact", email]);
    const phone = row.phone === null ? null : (this.options.normalizePhone?.(row.phone) ?? null);
    if (phone !== null) keys.push(["phone_e164", phone]);
    if (row.company_id !== null) keys.push(["name_same_company", keyText([row.company_id, normalizeName(row.name)])]);
    return keys;
  }

  #reasonFor(type: MergeEntityType, a: RecordRow, b: RecordRow): MergeReasonCode {
    const left = this.#matchKeys(type, a);
    const right = this.#matchKeys(type, b).map(keyText);
    const shared = left.filter((key) => right.includes(keyText(key))).map(([reason]) => reason);
    return MATCH_ORDER.find((reason) => shared.includes(reason)) ?? "manual";
  }

  /** Klasse C-preflight og readback for merge: kun id-er og tilstand (havner i revisjonen), aldri navn. */
  async inspectMerge(tenantId: string, space: MemorySpace, raw: Record<string, unknown>): Promise<JsonValue> {
    const input = parseMergeInput(raw);
    return withMemoryTransaction(this.pool, tenantId, [space], async (client) => {
      const { table, id } = ENTITY[input.entity_type];
      const rows = (await client.query(
        `SELECT ${id} AS id, merged_into_id FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2 AND ${id} = ANY($3::text[])`, [tenantId, space, [input.source_id, input.target_id]]
      )).rows as Array<{ id: string; merged_into_id: string | null }>;
      const state = (recordId: string): JsonValue => {
        const row = rows.find((r) => r.id === recordId);
        return row === undefined ? null : { id: row.id, merged_into_id: row.merged_into_id };
      };
      return { entity_type: input.entity_type, source: state(input.source_id), target: state(input.target_id) };
    });
  }

  /** Klasse C-preflight og readback for split. */
  async inspectSplit(tenantId: string, space: MemorySpace, raw: Record<string, unknown>): Promise<JsonValue> {
    const input = parseSplitInput(raw);
    return withMemoryTransaction(this.pool, tenantId, [space], async (client) => {
      const merge = await this.#ledgerRow(client, tenantId, space, input.merge_id);
      if (merge === null) return null;
      const reversed = await this.#reversed(client, tenantId, input.merge_id);
      const { table, id } = ENTITY[merge.entity_type];
      const source = (await client.query(`SELECT merged_into_id FROM ${table} WHERE tenant_id = $1 AND ${id} = $2`, [tenantId, merge.source_id])).rows[0] as { merged_into_id: string | null } | undefined;
      return {
        merge_id: merge.merge_id, action: merge.action, entity_type: merge.entity_type, source_id: merge.source_id, target_id: merge.target_id,
        reversed, source_merged_into_id: source?.merged_into_id ?? null
      };
    });
  }

  /**
   * Det bekreftelseskortet i tillegg viser om BEGGE sider: firma (kontakter), opprettet-dato og antall koblede rader - aldri e-post eller telefon - og for kontakter at samtykke vurderes samlet.
   * `null` = radene finnes ikke (da avvises utførelsen uansett). Kun lesing.
   */
  async describeForCard(tenantId: string, space: MemorySpace, action: "merge_records" | "split_merge", raw: Record<string, unknown>): Promise<string[] | null> {
    return withMemoryTransaction(this.pool, tenantId, [space], async (client) => {
      let type: MergeEntityType;
      let sourceId: string;
      let targetId: string;
      let moved: number | null = null;
      if (action === "merge_records") {
        type = parseEntityType(raw["entity_type"]);
        sourceId = requireId(raw["source_id"], "source_id");
        targetId = requireId(raw["target_id"], "target_id");
      } else {
        const merge = await this.#ledgerRow(client, tenantId, space, requireId(raw["merge_id"], "merge_id"));
        if (merge === null || merge.action !== "merge") return null;
        type = merge.entity_type;
        sourceId = merge.source_id;
        targetId = merge.target_id;
        moved = Object.values(merge.moved).reduce((sum, rows) => sum + rows.length, 0);
      }
      const { table, id } = ENTITY[type];
      const sides: MergeCardSide[] = [];
      for (const [label, recordId] of [["Kilde", sourceId], ["Mål", targetId]] as const) {
        const row = (await client.query(
          type === "contact"
            ? `SELECT c.created_at, c.company_id, k.name AS company_name FROM business_contacts c
                 LEFT JOIN business_companies k ON k.tenant_id = c.tenant_id AND k.company_id = c.company_id
                WHERE c.tenant_id = $1 AND c.memory_space_id = $2 AND c.contact_id = $3`
            : `SELECT created_at, NULL::text AS company_id, NULL::text AS company_name FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2 AND ${id} = $3`,
          [tenantId, space, recordId]
        )).rows[0] as { created_at: Date; company_id: string | null; company_name: string | null } | undefined;
        if (row === undefined) return null;
        let linked = 0;
        for (const move of MERGE_MOVES[type]) {
          const counted = await client.query(`SELECT count(*)::int AS n FROM ${move.table} WHERE tenant_id = $1 AND memory_space_id = $2 AND ${move.column} = $3`, [tenantId, space, recordId]);
          linked += (counted.rows[0] as { n: number }).n;
        }
        sides.push({ label, company: row.company_id, company_name: row.company_name, created: new Date(row.created_at).toISOString().slice(0, 10), linked });
      }
      const tail: string[] = [];
      if (moved !== null) tail.push(`Flyttet ved sammenslåingen: ${moved} ${moved === 1 ? "rad" : "rader"}.`);
      if (type === "contact") {
        tail.push(action === "merge_records"
          ? "Samtykke vurderes samlet etter sammenslåingen: strengeste gjelder."
          : "Samtykke: tilbaketrekkinger og avslag fra sammenslåingen videreføres til begge.");
      }
      return mergeCardLines(type, sides, tail);
    });
  }

  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Endring
  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  async mergeRecords(tenantId: string, space: MemorySpace, raw: Record<string, unknown>, context: MergeContext): Promise<MergeResult> {
    const input = parseMergeInput(raw);
    const key = idempotencyKeyOf(context.idempotency_key);
    const hash = requestHash("merge", tenantId, space, input);
    return withMemoryTransaction(this.pool, tenantId, [space], async (client) => {
      await this.#lock(client, tenantId, space);
      const replay = await this.#replay(client, tenantId, key, hash);
      if (replay !== null) {
        const { row } = replay;
        // Samme nøkkel etter en oppdeling: den lagrede sammenslåingen gjelder ikke lenger, så det meldes aldri at den er utført. Ingenting endres; et nytt forsøk trenger en ny nøkkel (eller ingen).
        if (await this.#reversed(client, tenantId, row.merge_id)) throw new BusinessMergeError("idempotency_key_conflict", "sammenslåingen nøkkelen gjelder er delt opp igjen: bruk en ny nøkkel");
        return { merge_id: row.merge_id, entity_type: row.entity_type, source_id: row.source_id, target_id: row.target_id, reason_code: row.reason_code as MergeReasonCode, moved: countsOf(row.moved), replayed: true as const };
      }
      const { source, target } = await this.#lockPair(client, tenantId, space, input.entity_type, input.source_id, input.target_id);
      if (source === undefined || target === undefined) throw new BusinessMergeError("record_not_found");
      if (source.merged_into_id !== null || target.merged_into_id !== null) throw new BusinessMergeError("already_merged");
      if (shownName(source.name) !== shownName(input.source_name)) throw new BusinessMergeError("name_mismatch", "source_name stemmer ikke med raden");
      if (shownName(target.name) !== shownName(input.target_name)) throw new BusinessMergeError("name_mismatch", "target_name stemmer ikke med raden");
      const reason = this.#reasonFor(input.entity_type, source, target);
      const moved: Moved = {};
      for (const move of MERGE_MOVES[input.entity_type]) {
        const result = await client.query(
          `UPDATE ${move.table} SET ${move.column} = $4 WHERE tenant_id = $1 AND memory_space_id = $2 AND ${move.column} = $3 RETURNING ${move.key.join(", ")}`,
          [tenantId, space, input.source_id, input.target_id]
        );
        if (result.rows.length > 0) moved[`${move.table}.${move.column}`] = result.rows.map((row) => keyOf(move, row as Record<string, unknown>));
      }
      await client.query(TOMBSTONE_SQL[input.entity_type], [tenantId, space, input.source_id, input.target_id]);
      const merge_id = `biz-mg-${randomUUID()}`;
      await client.query(INSERT_LEDGER_SQL, [
        merge_id, tenantId, space, input.entity_type, "merge", input.source_id, input.target_id, JSON.stringify(moved), reason,
        context.actor_person_id, "business.merge_records", auditId(context.task_id), auditId(context.session_id), null
      ]);
      await client.query(INSERT_CHANGE_SQL, [
        `biz-chg-${randomUUID()}`, tenantId, space, input.entity_type, input.source_id, "merge", key ?? null, hash, context.actor_person_id,
        ["merged_into_id"], JSON.stringify({ merged_into_id: null }), JSON.stringify({ merged_into_id: input.target_id, merge_id })
      ]);
      await writeAudit(client, auditSubject(tenantId, context), {
        type: "business.records_merged", decision: "ALLOW", tool_id: "business", action: "merge_records",
        ...(context.task_id !== undefined ? { task_id: context.task_id } : {}),
        payload: { merge_id, entity_type: input.entity_type, source_id: input.source_id, target_id: input.target_id, reason_code: reason, moved: countsOf(moved) }
      });
      return { merge_id, entity_type: input.entity_type, source_id: input.source_id, target_id: input.target_id, reason_code: reason, moved: countsOf(moved) };
    });
  }

  async splitMerge(tenantId: string, space: MemorySpace, raw: Record<string, unknown>, context: MergeContext): Promise<SplitResult> {
    const input = parseSplitInput(raw);
    const key = idempotencyKeyOf(context.idempotency_key);
    const hash = requestHash("split", tenantId, space, input);
    return withMemoryTransaction(this.pool, tenantId, [space], async (client) => {
      await this.#lock(client, tenantId, space);
      const replay = await this.#replay(client, tenantId, key, hash);
      if (replay !== null) {
        const { row, after } = replay;
        return {
          split_id: row.merge_id, merge_id: row.reverses_merge_id as string, entity_type: row.entity_type, source_id: row.source_id, target_id: row.target_id, restored: countsOf(row.moved),
          changed: after.changed ?? [], missing: after.missing ?? [], created_after_merge: after.created_after_merge ?? [], consent_restrictions: after.consent_restrictions ?? [], replayed: true as const
        };
      }
      const merge = await this.#ledgerRow(client, tenantId, space, input.merge_id);
      if (merge === null || merge.action !== "merge") throw new BusinessMergeError("merge_not_found");
      if (await this.#reversed(client, tenantId, input.merge_id)) throw new BusinessMergeError("already_split");
      const { source, target } = await this.#lockPair(client, tenantId, space, merge.entity_type, merge.source_id, merge.target_id);
      if (source === undefined || target === undefined) throw new BusinessMergeError("record_not_found");
      if (target.merged_into_id !== null) throw new BusinessMergeError("blocked_by_later_merge", "målet er senere slått sammen med en annen rad: del den opp først");
      if (source.merged_into_id !== merge.target_id) throw new BusinessMergeError("merge_state_changed");
      if (shownName(source.name) !== shownName(input.source_name)) throw new BusinessMergeError("name_mismatch", "source_name stemmer ikke med raden");
      if (shownName(target.name) !== shownName(input.target_name)) throw new BusinessMergeError("name_mismatch", "target_name stemmer ikke med raden");
      // Pekeren fjernes FØRST: databasevakten avviser ellers å flytte en referanse tilbake til en sammenslått rad.
      await client.query(TOMBSTONE_SQL[merge.entity_type], [tenantId, space, merge.source_id, null]);
      const restored: Moved = {};
      const changed: MergeRowRef[] = [];
      const missing: MergeRowRef[] = [];
      const createdAfter: MergeRowRef[] = [];
      for (const move of MERGE_MOVES[merge.entity_type]) {
        const name = `${move.table}.${move.column}`;
        const listed = merge.moved[name] ?? [];
        const where = (row: string[]): MergeRowRef => ({ table: move.table, column: move.column, key: row });
        if (listed.length > 0) {
          const back = await client.query(
            `UPDATE ${move.table} SET ${move.column} = $4 WHERE tenant_id = $1 AND memory_space_id = $2 AND ${move.column} = $3 AND ${keyFilter(move, 5)} RETURNING ${move.key.join(", ")}`,
            [tenantId, space, merge.target_id, merge.source_id, ...keyArrays(move, listed)]
          );
          const moved = back.rows.map((row) => keyOf(move, row as Record<string, unknown>));
          if (moved.length > 0) restored[name] = moved;
          const restoredKeys = moved.map(keyText);
          const rest = listed.filter((row) => !restoredKeys.includes(keyText(row)));
          if (rest.length > 0) {
            const present = (await client.query(
              `SELECT ${move.key.join(", ")} FROM ${move.table} WHERE tenant_id = $1 AND memory_space_id = $2 AND ${keyFilter(move, 3)}`,
              [tenantId, space, ...keyArrays(move, rest)]
            )).rows.map((row) => keyText(keyOf(move, row as Record<string, unknown>)));
            for (const row of rest) (present.includes(keyText(row)) ? changed : missing).push(where(row));
          }
        }
        const newer = (await client.query(
          `SELECT ${move.key.join(", ")} FROM ${move.table} WHERE tenant_id = $1 AND memory_space_id = $2 AND ${move.column} = $3
              AND created_at > (SELECT created_at FROM business_merge_ledger WHERE tenant_id = $1 AND merge_id = $4) ORDER BY ${move.key.join(", ")}`,
          [tenantId, space, merge.target_id, merge.merge_id]
        )).rows.map((row) => keyOf(move, row as Record<string, unknown>));
        const listedKeys = listed.map(keyText);
        for (const row of newer) if (!listedKeys.includes(keyText(row))) createdAfter.push(where(row));
      }
      const split_id = `biz-mg-${randomUUID()}`;
      await client.query(INSERT_LEDGER_SQL, [
        split_id, tenantId, space, merge.entity_type, "split", merge.source_id, merge.target_id, JSON.stringify(restored), "split_requested",
        context.actor_person_id, "business.split_merge", auditId(context.task_id), auditId(context.session_id), merge.merge_id
      ]);
      // Samtykke: skrives etter at oppdelingsraden gjelder, i samme transaksjon (feiler den, skjer heller ikke oppdelingen).
      const consentRestrictions = merge.entity_type === "contact"
        ? [...await this.options.recordSplitRestrictions(client, {
          tenant_id: tenantId, memory_space_id: space, merge_id: merge.merge_id, split_id, contact_ids: [merge.source_id, merge.target_id], actor_person_id: context.actor_person_id
        })]
        : [];
      await client.query(INSERT_CHANGE_SQL, [
        `biz-chg-${randomUUID()}`, tenantId, space, merge.entity_type, merge.source_id, "split", key ?? null, hash, context.actor_person_id,
        ["merged_into_id"], JSON.stringify({ merged_into_id: merge.target_id }),
        JSON.stringify({ merged_into_id: null, split_id, merge_id: merge.merge_id, changed, missing, created_after_merge: createdAfter, consent_restrictions: consentRestrictions })
      ]);
      await writeAudit(client, auditSubject(tenantId, context), {
        type: "business.merge_split", decision: "ALLOW", tool_id: "business", action: "split_merge",
        ...(context.task_id !== undefined ? { task_id: context.task_id } : {}),
        payload: {
          split_id, merge_id: merge.merge_id, entity_type: merge.entity_type, source_id: merge.source_id, target_id: merge.target_id,
          restored: countsOf(restored), changed: changed.length, missing: missing.length, created_after_merge: createdAfter.length, consent_restrictions: consentRestrictions
        }
      });
      return {
        split_id, merge_id: merge.merge_id, entity_type: merge.entity_type, source_id: merge.source_id, target_id: merge.target_id,
        restored: countsOf(restored), changed, missing, created_after_merge: createdAfter, consent_restrictions: consentRestrictions
      };
    });
  }

  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Hjelpere
  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Serialiserer merge/split pr tenant og område: to samtidige endringer kan aldri danne en sirkel eller flytte hverandres rader. */
  async #lock(client: pg.PoolClient, tenantId: string, space: string): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7340003))", [`${tenantId}|${space}|business_merge`]);
  }

  async #lockPair(client: pg.PoolClient, tenantId: string, space: string, type: MergeEntityType, sourceId: string, targetId: string): Promise<{ source: RecordRow | undefined; target: RecordRow | undefined }> {
    const { table, id, select } = ENTITY[type];
    const rows = (await client.query(
      `SELECT ${select} FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2 AND ${id} = ANY($3::text[]) ORDER BY ${id} FOR UPDATE`,
      [tenantId, space, [sourceId, targetId]]
    )).rows as RecordRow[];
    return { source: rows.find((r) => r.id === sourceId), target: rows.find((r) => r.id === targetId) };
  }

  async #ledgerRow(client: pg.PoolClient, tenantId: string, space: string, mergeId: string): Promise<LedgerRow | null> {
    const { rows } = await client.query(
      `SELECT merge_id, entity_type, action, source_id, target_id, moved, reason_code, reverses_merge_id
         FROM business_merge_ledger WHERE tenant_id = $1 AND memory_space_id = $2 AND merge_id = $3`,
      [tenantId, space, mergeId]
    );
    return (rows[0] as LedgerRow | undefined) ?? null;
  }

  async #reversed(client: pg.PoolClient, tenantId: string, mergeId: string): Promise<boolean> {
    return (await client.query("SELECT 1 FROM business_merge_ledger WHERE tenant_id = $1 AND reverses_merge_id = $2", [tenantId, mergeId])).rows.length > 0;
  }

  /** Samme nøkkel + samme innhold = samme effekt, aldri to ganger (den lagrede raden returneres); samme nøkkel med annet innhold avvises. */
  async #replay(client: pg.PoolClient, tenantId: string, key: string | undefined, hash: string): Promise<{ row: LedgerRow; after: StoredAfter } | null> {
    if (key === undefined) return null;
    const prior = (await client.query("SELECT request_hash, after_state, memory_space_id FROM business_change_log WHERE tenant_id = $1 AND idempotency_key = $2", [tenantId, key]))
      .rows[0] as { request_hash: string | null; after_state: StoredAfter | null; memory_space_id: string } | undefined;
    if (prior === undefined) return null;
    const ledgerId = prior.after_state?.split_id ?? prior.after_state?.merge_id;
    if (prior.request_hash !== hash || typeof ledgerId !== "string") throw new BusinessMergeError("idempotency_key_conflict");
    const row = await this.#ledgerRow(client, tenantId, prior.memory_space_id, ledgerId);
    if (row === null) throw new BusinessMergeError("idempotency_key_conflict");
    return { row, after: prior.after_state as StoredAfter };
  }
}

/** Bekreftelseslageret kutter kortets tilleggsvisning til så mange UTF-16-enheter (`summarizeCall`, `display`). */
const CARD_DISPLAY_MAX_CHARS = 400;

const cardNoteText = (lines: readonly string[]): string => lines.map((line) => `⟦${line}⟧`).join("\n");

/** Et firmanavn på kortet (kun visning): skjulte tegn sies i klartekst, og kortets egne merker `⟦ ⟧` kan ikke etterlignes. `max` er tegn (kodepunkter). */
function cardName(value: string, max: number): string {
  if (findCardCharacterProblem(value) !== null) return "(navnet har skjulte tegn)";
  const shown = sanitizeParameterValue(value, max).replace(/[⟦⟧]/g, "");
  return shown === "" ? "(uten visbart navn)" : shown;
}

/** Én side på bekreftelseskortet. */
export interface MergeCardSide { label: string; company: string | null; company_name: string | null; created: string; linked: number }

/**
 * Kortets linjer: begge sider og de faste linjene (`tail`). Kortets lagrede visning kuttes (`CARD_DISPLAY_MAX_CHARS`), så firmanavnene kortes trinnvis til alt får plass og samtykkelinjen sist aldri faller bort.
 * Lengden måles slik teksten lagres (etter hemmelighetsskanningen, som kan gjøre den lengre).
 */
export function mergeCardLines(type: MergeEntityType, sides: readonly MergeCardSide[], tail: readonly string[]): string[] {
  const render = (nameMax: number): string[] => [
    ...sides.map((side) => {
      const firm = type !== "contact" ? "" : side.company === null ? "uten firma · " : side.company_name === null ? "firma ukjent · " : `firma ${cardName(side.company_name, nameMax)} · `;
      return `${side.label}: ${firm}opprettet ${side.created} · ${side.linked} ${side.linked === 1 ? "koblet rad" : "koblede rader"}`;
    }),
    ...tail
  ];
  let lines = render(60);
  for (const nameMax of [40, 30, 20, 10]) {
    if (scanForSecrets(cardNoteText(lines)).text.length <= CARD_DISPLAY_MAX_CHARS) break;
    lines = render(nameMax);
  }
  return lines;
}

/**
 * Komposisjonens kobling til `MeshToolGuards.describeCard`: opplysningene bekreftelseskortet i tillegg viser for merge og split (KUN visning, aldri en del av bindingen), merket som kortets egen tekst.
 * Kun for identitetens egen tenant.
 */
export function crmMergeCardNote(service: BusinessMergeService): (key: string, parameters: Record<string, JsonValue>, identity: unknown) => Promise<string | undefined> {
  return async (key, parameters, identity) => {
    if (key !== "business.merge_records" && key !== "business.split_merge") return undefined;
    const tenantId = parameters["tenant_id"];
    if (typeof tenantId !== "string" || (identity as { tenant_id?: unknown } | undefined)?.tenant_id !== tenantId) return undefined;
    const space = (parameters["memory_space"] !== undefined ? String(parameters["memory_space"]) : "business") as MemorySpace;
    const lines = await service.describeForCard(tenantId, space, key === "business.merge_records" ? "merge_records" : "split_merge", parameters);
    return lines === null ? undefined : cardNoteText(lines);
  };
}

function candidateRecord(row: RecordRow): CandidateRecord {
  return {
    id: row.id, name: row.name,
    ...(row.email !== null ? { email: row.email } : {}),
    ...(row.phone !== null ? { phone: row.phone } : {}),
    ...(row.domain !== null ? { domain: row.domain } : {}),
    ...(row.company_id !== null ? { company_id: row.company_id } : {})
  };
}
