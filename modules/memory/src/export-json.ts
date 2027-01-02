// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { scanForSecrets, scanStructuredForSecrets, withTenantTransaction } from "@jarvis/core";
import { withMemoryTransaction } from "./spaces.ts";

/**
 * WP-H3 (JARVIS-060): STRUKTURERT eksport av minnet som JSON i minnet (ingen fil, ingen disk) - til eierens egen rute `POST /owner/memory-data` (action `export`). Den har en stabil, versjonert kontrakt
 * (`contract_version`), tar med proveniens og merkelapper (person, tenant, minneområde, kilde, sesjon) per rad, sletteminner (tombstones) og en ærlig liste over hva som IKKE er med. Markdown-visningen av de samme
 * dataene er en ren funksjon (`export-markdown.ts`). Den skriver ALDRI noe (hver lesing kjører som `READ ONLY`), og den importerer verken `node:fs` eller `node:child_process` (låst av en kildevakt i `wph3-memory-export-db.test.ts`).
 *
 * INNHOLDSVERN: alt eksporten returnerer er det minnet allerede lagrer (emne, innhold, nøkkelord, kildereferanse, verbatim eierytringer) - ingenting hentes fra andre lagre. Hver rad går gjennom hemmelighetsskanneren
 * (`scanStructuredForSecrets`, skann FØRST, kutt etterpå) før den legges i svaret; funn telles (`totals.redacted_values`), verdier lagres/vises aldri. Embeddings/vektorer eksporteres ikke (avledet, modellavhengig).
 * `health` er isolert: eksporteres kun med `includeHealth: true`, alltid i en EGEN lesing (aldri sammen med andre områder); uten det står kun ANTALL helse-minner (`excluded`).
 *
 * TENANT/RLS: leseren er den vanlige runtime-poolen (app-rollen); hver lesing setter `jarvis.tenant_id` og `jarvis.memory_spaces` (ett område om gangen), så en annen tenants rader eller et ikke-valgt område er usynlige
 * uansett hva spørringen sier. `person` = identitetens EGEN person (aldri en annen). Tak: `maxRowsPerSection` per seksjon, `MEMORY_EXPORT_MAX_FIELD_CHARS` per tekstfelt og `MEMORY_EXPORT_MAX_TOTAL_CHARS` totalt; en seksjon som
 * kuttes står som `truncated: true` (aldri en stille avkorting).
 *
 * KJENT GAP (ikke skjult): minnet har ingen `task_id`-kolonne (CLAUDE.md regel 4 krever `task_id`/`session_id`): `tags.task_id` er alltid `null` og `tags.session_id` utledes KUN fra kildereferansen (samtale-kilder og
 * `memory.propose`-kilder bærer sesjons-id). Det står i `notes` i selve eksporten.
 */

export const MEMORY_EXPORT_CONTRACT_VERSION = 1;
export const MEMORY_EXPORT_KIND = "jarvis.memory_export";
export const MEMORY_EXPORT_DEFAULT_MAX_ROWS = 2_000;
export const MEMORY_EXPORT_HARD_MAX_ROWS = 10_000;
export const MEMORY_EXPORT_MAX_FIELD_CHARS = 20_000;
export const MEMORY_EXPORT_MAX_TOTAL_CHARS = 8_000_000;

/** Seksjonene som får merkelapper (`tags`) etter at kildene er lest; tegnbudsjettet reserverer plass til dem på forhånd (merkelappene er ikke kjent når raden telles). */
const TAGGED_SECTIONS: ReadonlySet<string> = new Set(["memory_items", "decisions", "commitments", "relations", "memory_episodes"]);
const TAGS_RESERVE_CHARS = 600;

/** Områdene som eksporteres uten at `includeHealth` er satt (helse er isolert og krever et eksplisitt valg). */
const NON_HEALTH_SPACES: readonly MemorySpace[] = ["personal", "business", "project", "home", "guest", "shared"];

export type MemoryExportScope =
  | { type: "person" }
  | { type: "tenant" }
  | { type: "memory_space"; space: MemorySpace };

export interface MemoryExportOptions {
  /** Helse-området er med KUN når dette er `true` (og da i en egen, isolert lesing). */
  includeHealth?: boolean;
  /** Tak per seksjon (standard `MEMORY_EXPORT_DEFAULT_MAX_ROWS`, aldri over `MEMORY_EXPORT_HARD_MAX_ROWS`). */
  maxRowsPerSection?: number;
  /** Tegnbudsjett for hele eksporten (standard og øvre grense `MEMORY_EXPORT_MAX_TOTAL_CHARS`; kan bare strammes inn). */
  maxTotalChars?: number;
}

export interface MemoryExportSection {
  count: number;
  /** `true` når taket (rader eller totalt tegnbudsjett) kuttet seksjonen. */
  truncated: boolean;
  rows: Array<Record<string, unknown>>;
}

export interface MemoryExportTags {
  person_id: string | null;
  tenant_id: string;
  memory_space: string | null;
  source_id: string | null;
  source_kind: string | null;
  session_id: string | null;
  /** Alltid `null`: minnet har ingen `task_id`-kolonne (se filhodet). */
  task_id: null;
}

export interface MemoryExport {
  contract_version: typeof MEMORY_EXPORT_CONTRACT_VERSION;
  kind: typeof MEMORY_EXPORT_KIND;
  generated_at: string;
  scope: { type: MemoryExportScope["type"]; tenant_id: string; person_id: string | null; memory_space: string | null; memory_spaces: string[] };
  limits: { max_rows_per_section: number; max_field_chars: number; max_total_chars: number };
  totals: { rows: number; sections: number; truncated_sections: string[]; redacted_values: number; field_truncations: number };
  sections: Record<string, MemoryExportSection>;
  /** Områder og lagre som IKKE er med i denne eksporten, med årsak (aldri stille utelatt). */
  excluded: Array<{ area: string; reason: string; count?: number }>;
  notes: string[];
}

/** Hvor en seksjon bor: i et minneområde (RLS på tenant + område) eller kun tenant-skopet. */
type SectionHome = "space" | "tenant";

interface SectionSpec {
  name: string;
  table: string;
  home: SectionHome;
  columns: readonly string[];
  order: string;
  /** WHERE-uttrykk (tenant er alltid med). `$1` = tenant, `$2` = person (kun person-skopet). `null` = hører ikke til dette skopet. */
  where: { person: string | null; all: string };
}

const OWN_ITEMS = "SELECT memory_item_id FROM memory_items WHERE tenant_id = $1 AND owner_person_id = $2";

const SPACE_SECTIONS: readonly SectionSpec[] = [
  {
    name: "memory_items", table: "memory_items", home: "space", order: "created_at, memory_item_id",
    columns: [
      "memory_item_id", "space", "owner_person_id", "type", "subject", "content", "status", "version", "has_conflict", "sensitivity", "trust_level", "confidence", "importance", "keywords", "observed_at", "valid_from", "valid_to",
      "retention_rule", "event_time_raw", "evidence_episode_id", "last_accessed_at", "access_count", "source_id", "created_at", "updated_at"
    ],
    where: { person: "owner_person_id = $2", all: "TRUE" }
  },
  {
    name: "memory_versions", table: "memory_versions", home: "space", order: "changed_at, version_id",
    columns: ["memory_item_id", "space", "version", "subject", "content", "valid_from", "valid_to", "change_kind", "changed_at"],
    where: { person: `memory_item_id IN (${OWN_ITEMS})`, all: "TRUE" }
  },
  {
    name: "memory_episodes", table: "memory_episodes", home: "space", order: "observed_at, episode_id",
    columns: ["episode_id", "space", "owner_person_id", "session_id", "channel", "role", "content", "observed_at", "sensitivity", "trust_level", "status", "retention_rule", "created_at"],
    where: { person: "owner_person_id = $2", all: "TRUE" }
  },
  {
    name: "memory_links", table: "memory_links", home: "space", order: "created_at, from_item_id, to_item_id, kind",
    columns: ["space", "from_item_id", "to_item_id", "kind", "score", "created_by", "created_at"],
    where: { person: `(from_item_id IN (${OWN_ITEMS}) OR to_item_id IN (${OWN_ITEMS}))`, all: "TRUE" }
  },
  {
    name: "memory_item_entities", table: "memory_item_entities", home: "space", order: "memory_item_id, entity_id",
    columns: ["memory_item_id", "entity_id", "space"],
    where: { person: `memory_item_id IN (${OWN_ITEMS})`, all: "TRUE" }
  },
  {
    name: "entities", table: "entities", home: "space", order: "entity_id",
    columns: ["entity_id", "space", "kind", "name", "canonical_key"],
    where: { person: `entity_id IN (SELECT entity_id FROM memory_item_entities WHERE tenant_id = $1 AND memory_item_id IN (${OWN_ITEMS}))`, all: "TRUE" }
  },
  {
    name: "relations", table: "relations", home: "space", order: "relation_id",
    columns: ["relation_id", "space", "from_entity", "to_entity", "kind", "source_id", "valid_from", "valid_to"],
    where: { person: null, all: "TRUE" }
  },
  {
    name: "summaries", table: "summaries", home: "space", order: "created_at, summary_id",
    columns: ["summary_id", "space", "scope", "scope_key", "content", "evidence_item_ids", "generated_by", "created_at"],
    where: { person: null, all: "TRUE" }
  },
  {
    name: "memory_profiles", table: "memory_profiles", home: "space", order: "space",
    columns: ["space", "content", "version", "source_item_ids", "generated_at"],
    where: { person: null, all: "TRUE" }
  },
  {
    name: "decisions", table: "decisions", home: "space", order: "decided_at, decision_id",
    columns: ["decision_id", "space", "content", "decided_at", "source_id", "status"],
    where: { person: null, all: "TRUE" }
  },
  {
    name: "commitments", table: "commitments", home: "space", order: "due_at NULLS LAST, commitment_id",
    columns: ["commitment_id", "space", "content", "due_at", "status", "source_id"],
    where: { person: null, all: "TRUE" }
  },
  {
    name: "deadlines", table: "deadlines", home: "space", order: "due_at, deadline_id",
    columns: ["deadline_id", "space", "title", "due_at", "status"],
    where: { person: null, all: "TRUE" }
  }
];

/** Slettekvitteringene (tombstones): KUN identifikatorer og tellere - aldri innhold (docs/DATA_ERASURE.md §6). Tenant-skopet (ingen space-kolonne). */
const TOMBSTONE_SECTION: SectionSpec = {
  name: "erasure_tombstones", table: "erasure_requests", home: "tenant", order: "started_at, request_id",
  columns: ["request_id", "scope_type", "scope_summary", "status", "record_counts", "actor_person_id", "error", "started_at", "completed_at"],
  where: { person: "(actor_person_id = $2 OR scope_summary ->> 'person_id' = $2)", all: "TRUE" }
};

/** Kildene (proveniens) som radene i de andre seksjonene peker på. Tenant-skopet; hentes SIST, på id. */
const SOURCE_COLUMNS = "source_id, kind, ref, trust_level, created_at";

/** JSON-trygg verdi: Date -> ISO, bigint -> streng, ikke-endelige tall -> null, Buffer utelates; objekter/lister går rekursivt (jsonb-felt). */
function jsonSafe(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (depth >= 8) return null;
  if (Array.isArray(value)) return value.map((v) => jsonSafe(v, depth + 1));
  if (typeof value === "object") {
    if (Buffer.isBuffer(value)) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = jsonSafe(v, depth + 1);
    return out;
  }
  return null;
}

/** Kutter tekstfeltene (etter skanning). Returnerer antall felt som ble kuttet. */
function clipStrings(value: unknown, depth = 0): { value: unknown; clipped: number } {
  if (typeof value === "string") {
    return value.length > MEMORY_EXPORT_MAX_FIELD_CHARS ? { value: `${value.slice(0, MEMORY_EXPORT_MAX_FIELD_CHARS)}[avkortet]`, clipped: 1 } : { value, clipped: 0 };
  }
  if (depth >= 8 || value === null || typeof value !== "object") return { value, clipped: 0 };
  let clipped = 0;
  if (Array.isArray(value)) {
    const out = value.map((v) => {
      const r = clipStrings(v, depth + 1);
      clipped += r.clipped;
      return r.value;
    });
    return { value: out, clipped };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const r = clipStrings(v, depth + 1);
    clipped += r.clipped;
    out[k] = r.value;
  }
  return { value: out, clipped };
}

/** Merkelapp-verdier som kommer fra rå kildereferanser går også gjennom hemmelighetsskanneren (skann først, kutt etterpå). */
function safeTag(value: string | null): string | null {
  return value === null ? null : scanForSecrets(value).text.slice(0, 200);
}

/** Sesjons-id fra en kildereferanse: samtale-kilder bærer den som `ref`; `memory.propose[.owner]:<sesjon>` bærer den etter kolon. Alt annet: `null` (aldri gjettet). */
export function sessionIdFromSource(kind: string | null, ref: string | null): string | null {
  if (ref === null || ref.length === 0) return null;
  if (kind === "conversation") return ref;
  if (kind === "tool") {
    const m = /^memory\.propose(?:\.owner)?:(.+)$/.exec(ref);
    return m ? (m[1] as string) : null;
  }
  return null;
}

export class MemoryJsonExporter {
  private readonly now: () => Date;

  constructor(private readonly pool: pg.Pool, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Eksporterer minnet for identitetens tenant (og person). `scope.person` = identitetens EGEN person; en annen person kan ikke velges. */
  async export(identity: IdentityContext, scope: MemoryExportScope, options: MemoryExportOptions = {}): Promise<MemoryExport> {
    const tenantId = identity.tenant_id;
    const personId = scope.type === "person" ? identity.person_id : null;
    const includeHealth = options.includeHealth === true;
    if (scope.type === "memory_space" && scope.space === "health" && !includeHealth) throw new Error("health_requires_include_health");
    const cap = Math.max(1, Math.min(MEMORY_EXPORT_HARD_MAX_ROWS, Math.floor(options.maxRowsPerSection ?? MEMORY_EXPORT_DEFAULT_MAX_ROWS)));
    const budget = Math.max(1_000, Math.min(MEMORY_EXPORT_MAX_TOTAL_CHARS, Math.floor(options.maxTotalChars ?? MEMORY_EXPORT_MAX_TOTAL_CHARS)));

    const spaces: MemorySpace[] = scope.type === "memory_space" ? [scope.space] : [...NON_HEALTH_SPACES, ...(includeHealth ? (["health"] as const) : [])];
    const rowsBySection = new Map<string, Array<Record<string, unknown>>>();
    const truncated = new Set<string>();
    const state = { used: 0, redacted: 0, clippedFields: 0, budgetSpent: false };
    const take = (name: string, row: Record<string, unknown>): boolean => {
      const list = rowsBySection.get(name) ?? [];
      rowsBySection.set(name, list);
      if (list.length >= cap || state.budgetSpent) {
        truncated.add(name);
        return false;
      }
      const scanned = scanStructuredForSecrets(jsonSafe(row));
      for (const f of scanned.findings) state.redacted += f.count;
      const clipped = clipStrings(scanned.value);
      state.clippedFields += clipped.clipped;
      const cost = JSON.stringify(clipped.value).length + (TAGGED_SECTIONS.has(name) ? TAGS_RESERVE_CHARS : 0);
      if (state.used + cost > budget) {
        state.budgetSpent = true;
        truncated.add(name);
        return false;
      }
      state.used += cost;
      list.push(clipped.value as Record<string, unknown>);
      return true;
    };

    // 1) Minneområdene, ETT OM GANGEN (health alltid alene), skrivebeskyttet.
    for (const space of spaces) {
      await withMemoryTransaction(this.pool, tenantId, [space], async (client) => {
        await client.query("SET LOCAL transaction_read_only = on");
        for (const spec of SPACE_SECTIONS) {
          const where = personId === null ? spec.where.all : spec.where.person;
          if (where === null) continue;
          const have = rowsBySection.get(spec.name)?.length ?? 0;
          const want = cap - have;
          // Taket er nådd: spør etter ÉN rad for å vite om noe ble kuttet (aldri en stille avkorting).
          const rows = await this.select(client, spec, where, tenantId, personId, want > 0 ? want + 1 : 1);
          const room = Math.max(0, want);
          rows.slice(0, room).forEach((row) => take(spec.name, row));
          if (rows.length > room) truncated.add(spec.name);
        }
      });
    }

    // 2) Tenant-skopet: kildene radene peker på, og sletteminnene. Alltid i en tenant-transaksjon (ingen space-kolonne).
    const sourceIds = new Set<string>();
    for (const rows of rowsBySection.values()) for (const r of rows) if (typeof r["source_id"] === "string") sourceIds.add(r["source_id"] as string);
    const tenantRead = await withTenantTransaction(this.pool, tenantId, async (client) => {
      await client.query("SET LOCAL transaction_read_only = on");
      const sources = sourceIds.size === 0 ? [] : (await client.query(
        `SELECT ${SOURCE_COLUMNS} FROM memory_sources WHERE tenant_id = $1 AND source_id = ANY($2::text[]) ORDER BY created_at, source_id LIMIT $3`, [tenantId, [...sourceIds], cap + 1]
      )).rows as Array<Record<string, unknown>>;
      const where = personId === null ? TOMBSTONE_SECTION.where.all : (TOMBSTONE_SECTION.where.person as string);
      const tombstones = await this.select(client, TOMBSTONE_SECTION, where, tenantId, personId, cap + 1);
      // Fingeravtrykkene (resurrection-suppression) er irreversible hasher: eksporten viser kun antall per kilde, aldri hashene. Ikke en del av person-skopet (ingen personkolonne).
      const fingerprints = personId !== null ? [] : (await client.query(
        `SELECT source_type, source_instance_id, (count(*))::int AS fingerprints, min(created_at) AS first_at, max(created_at) AS last_at
           FROM erasure_fingerprints WHERE tenant_id = $1 GROUP BY source_type, source_instance_id ORDER BY source_type, source_instance_id LIMIT $2`, [tenantId, cap + 1]
      )).rows as Array<Record<string, unknown>>;
      return { sources, tombstones, fingerprints };
    });
    const sourceMap = new Map<string, { kind: string | null; ref: string | null }>();
    for (const s of tenantRead.sources) sourceMap.set(String(s["source_id"]), { kind: typeof s["kind"] === "string" ? (s["kind"] as string) : null, ref: typeof s["ref"] === "string" ? (s["ref"] as string) : null });
    tenantRead.sources.slice(0, cap).forEach((row) => take("sources", row));
    if (tenantRead.sources.length > cap) truncated.add("sources");
    tenantRead.tombstones.slice(0, cap).forEach((row) => take("erasure_tombstones", row));
    if (tenantRead.tombstones.length > cap) truncated.add("erasure_tombstones");
    if (personId === null) {
      tenantRead.fingerprints.slice(0, cap).forEach((row) => take("erasure_fingerprint_counts", row));
      if (tenantRead.fingerprints.length > cap) truncated.add("erasure_fingerprint_counts");
    }

    // 3) Merkelapper (person, tenant, minneområde, kilde, sesjon) på radene som har en eier/kilde/sesjon. Beregnes fra ROFVERDIENE i kildekartet (ikke fra de redigerte kopiene).
    const itemSections = ["memory_items", "decisions", "commitments", "relations"] as const;
    for (const name of itemSections) {
      for (const row of rowsBySection.get(name) ?? []) {
        const sourceId = typeof row["source_id"] === "string" ? (row["source_id"] as string) : null;
        const src = sourceId === null ? undefined : sourceMap.get(sourceId);
        const tags: MemoryExportTags = {
          person_id: typeof row["owner_person_id"] === "string" ? (row["owner_person_id"] as string) : null, tenant_id: tenantId,
          memory_space: typeof row["space"] === "string" ? (row["space"] as string) : null, source_id: sourceId, source_kind: src?.kind ?? null,
          session_id: src === undefined ? null : safeTag(sessionIdFromSource(src.kind, src.ref)), task_id: null
        };
        row["tags"] = tags;
      }
    }
    for (const row of rowsBySection.get("memory_episodes") ?? []) {
      const tags: MemoryExportTags = {
        person_id: typeof row["owner_person_id"] === "string" ? (row["owner_person_id"] as string) : null, tenant_id: tenantId,
        memory_space: typeof row["space"] === "string" ? (row["space"] as string) : null, source_id: null, source_kind: "conversation",
        session_id: typeof row["session_id"] === "string" ? safeTag(row["session_id"] as string) : null, task_id: null
      };
      row["tags"] = tags;
    }

    // 4) Helse som ikke er bedt om: kun ANTALL (egen, isolert lesing).
    const excluded: MemoryExport["excluded"] = [];
    if (!includeHealth && scope.type !== "memory_space") {
      const healthCount = await withMemoryTransaction(this.pool, tenantId, ["health"], async (client) => {
        await client.query("SET LOCAL transaction_read_only = on");
        const r = await client.query(
          `SELECT (count(*))::int AS n FROM memory_items WHERE tenant_id = $1${personId === null ? "" : " AND owner_person_id = $2"}`, personId === null ? [tenantId] : [tenantId, personId]
        );
        return Number((r.rows[0] as { n: number }).n);
      });
      excluded.push({ area: "health", reason: "not_requested_use_include_health", count: healthCount });
    }
    excluded.push(
      { area: "knowledge_documents", reason: "separate_area_not_in_memory_export" },
      { area: "messages_and_sessions", reason: "conversation_transcripts_not_in_memory_export" },
      { area: "embeddings_and_vectors", reason: "derived_model_dependent_not_exported" },
      { area: "audit_events", reason: "append_only_security_log_not_exported" }
    );
    if (personId !== null) {
      excluded.push({ area: "tenant_level_structures", reason: "summaries_profiles_decisions_commitments_deadlines_relations_have_no_person_column_use_tenant_scope" });
    }

    const sections: Record<string, MemoryExportSection> = {};
    const order = [...SPACE_SECTIONS.map((s) => s.name), "sources", "erasure_tombstones", ...(personId === null ? ["erasure_fingerprint_counts"] : [])];
    let totalRows = 0;
    for (const name of order) {
      if (personId !== null && SPACE_SECTIONS.find((s) => s.name === name)?.where.person === null) continue;
      const rows = rowsBySection.get(name) ?? [];
      sections[name] = { count: rows.length, truncated: truncated.has(name), rows };
      totalRows += rows.length;
    }

    return {
      contract_version: MEMORY_EXPORT_CONTRACT_VERSION,
      kind: MEMORY_EXPORT_KIND,
      generated_at: this.now().toISOString(),
      scope: { type: scope.type, tenant_id: tenantId, person_id: personId, memory_space: scope.type === "memory_space" ? scope.space : null, memory_spaces: spaces },
      limits: { max_rows_per_section: cap, max_field_chars: MEMORY_EXPORT_MAX_FIELD_CHARS, max_total_chars: budget },
      totals: { rows: totalRows, sections: Object.keys(sections).length, truncated_sections: Object.keys(sections).filter((n) => truncated.has(n)), redacted_values: state.redacted, field_truncations: state.clippedFields },
      sections,
      excluded,
      notes: [
        "Minnet har ingen task_id-kolonne: tags.task_id er alltid null. tags.session_id utledes kun fra kildereferansen (samtale og memory.propose).",
        "Tekst som lignet en hemmelighet er erstattet av [REDACTED:type] før den kom i denne eksporten; verdiene lagres aldri.",
        "Slettekvitteringene (erasure_tombstones) viser kun identifikatorer og tellere, aldri innhold. Fingeravtrykkene (hasher) eksporteres ikke, kun antall per kilde.",
        "Eksporten er en lesing: den endrer ingenting og skriver ingen fil. Lagre svaret selv hvis du vil beholde det."
      ]
    };
  }

  private async select(client: pg.PoolClient, spec: SectionSpec, where: string, tenantId: string, personId: string | null, limit: number): Promise<Array<Record<string, unknown>>> {
    const params: unknown[] = [tenantId];
    if (personId !== null) params.push(personId);
    params.push(limit);
    const sql = `SELECT ${spec.columns.join(", ")} FROM ${spec.table} WHERE tenant_id = $1 AND (${where}) ORDER BY ${spec.order} LIMIT $${params.length}`;
    const result = await client.query(sql, params);
    return result.rows as Array<Record<string, unknown>>;
  }
}
