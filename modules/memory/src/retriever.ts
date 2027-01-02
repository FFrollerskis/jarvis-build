import type pg from "pg";
import { PROTECTED_DATA_HIDDEN_NOTE, channelShowsProtectedData, type IdentityContext, type MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard, type RetrievalScope } from "@jarvis/core";
import { assertLocalEmbedding, type EmbeddingProvider } from "./embedding.ts";
import type { ItemSensitivity } from "./memory-writer.ts";
import { estimateTokens, orTsQuery, queryTerms } from "./query-terms.ts";
import { excludedFromSummaries } from "./resensitize-sweep.ts";
import { withMemoryTransaction } from "./spaces.ts";
import { hasPgVector, similaritySql, vectorArg } from "./vectors.ts";

export interface RetrievedVersion {
  version: number;
  content: string;
  valid_from: string;
  valid_to: string;
}

export type RetrievedKind = "item" | "episode" | "summary";

export interface RetrievedItem {
  /** For `kind: "item"` er dette memory_item_id; for episoder/sammendrag deres egen id. */
  memory_item_id: string;
  kind: RetrievedKind;
  subject: string;
  content: string;
  type: string;
  space: string;
  score: number;
  valid_from: string;
  valid_to: string | null;
  has_conflict: boolean;
  importance: number;
  observed_at: string;
  keywords: string[];
  /** `normal` | `sensitive` | `special` når laget bærer kolonnen (items/episoder); udefinert for sammendrag. */
  sensitivity?: string;
  source: { kind: string; ref: string; trust_level: string };
  versions?: RetrievedVersion[];
  via?: "search" | "relation" | "link";
}

export interface SearchOptions {
  spaces: MemorySpace[];
  query: string;
  /** Tidsreferanse: «hva var sant da» - filtrerer på valid_from/valid_to og søker versjoner. */
  timeref?: Date;
  limit?: number;
  /** D-386: hvilke lag som søkes. Standard: alle tre. */
  kinds?: RetrievedKind[];
  /** D-386: oppdater `last_accessed_at`/`access_count` på items som returneres (standard: ja). */
  touch?: boolean;
  /** WP-SECFIX5b: hold verbatim-episoder fra ÉN samtale til og med et tidspunkt ute (eierens «ny samtale»). Andre lag og andre samtaler berøres ikke. */
  excludeEpisodes?: { session_id: string; up_to: string };
  /** WP-SECFIX19: kalles med ANTALLET kandidater (aldri innhold) som ble holdt unna kanalen (`channelShowsProtectedData`); aldri på eierens kanaler. Kun til tellingen i `contextWithMeta`, aldri til noe modellen ser. */
  onHiddenOnChannel?: (count: number) => void;
}

export interface ContextOptions {
  /** D-384: laveste score for at strengt minne (helse/special) regnes som direkte treff. */
  restrictedMinScore?: number;
  /** D-386: tokenbudsjett for hele minneblokken (profil + treff). */
  budgetTokens?: number;
  /** D-449: `false` = les uten å oppdatere «sist brukt» (ruteavgjørelsen for hurtigbanen leser minnet uten å bruke det). Standard: som før (oppdateres). */
  touch?: boolean;
}

export interface ContextResult {
  text: string;
  spaces: string[];
  sensitivities: string[];
  withheld_restricted: number;
  profile_included: boolean;
  item_count: number;
}

/** D-384: laveste normaliserte score for at strengt minne (helse/special) regnes som et direkte treff på eierens melding. */
export const RESTRICTED_MEMORY_MIN_SCORE = 0.3;
/** D-386: standard tokenbudsjett for minneblokken i chat. Tale bruker et lavere budsjett (se conversation.ts). */
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 1200;
const PROFILE_MAX_TOKENS = 400;
/** Antall kommende forpliktelser i kontekstblokken, og hvor mange som leses når noen må filtreres bort (WP-SECFIX19). */
const UPCOMING_SHOWN = 5;
const UPCOMING_CANDIDATES = 100;
const RRF_K = 60;
const RECENCY_HALF_LIFE_DAYS = 90;
const LEG_LIMIT = 40;
const SUMMARY_LEG_LIMIT = 10;
const LINK_LIMIT = 6;
const VERSION_LEG_LIMIT = 10;
/**
 * WP-SECFIX19: utenfor eierens kanaler leses så mange ganger flere kandidater per bein (fortsatt bundet) FØR filtreringen, så skjulte rader ikke fortrenger de åpne. Treffer det enda flere skjulte enn dette,
 * kan de fortsatt gjøre det (runbook WPSECFIX5 §4d).
 */
const RESTRICTED_CANDIDATE_FACTOR = 10;
/** Lengste ventetid på en lås i «sist brukt»-oppdateringen. Den er bare statistikk: utløper fristen, hoppes hele oppdateringen over. */
const LAST_USED_LOCK_TIMEOUT = "100ms";
/** Feilene som betyr at oppdateringen ikke fikk låsen (`lock_timeout`, vranglås). Alt annet kastes videre. */
const LOCK_WAIT_ERRORS: ReadonlySet<string> = new Set(["55P03", "40P01"]);

const TYPE_LABEL: Readonly<Record<string, string>> = {
  semantic: "fakta", episodic: "hendelse", preference: "preferanse", procedure: "rutine", relation: "relasjon",
  project: "prosjekt", operational: "praktisk", decision: "beslutning", commitment: "forpliktelse", insight: "innsikt"
};

interface Scored extends RetrievedItem {
  rrf: number;
  last_accessed_at: string | null;
  /** WP-MC8b: raden sin tenant (kun internt, for validering FØR retur; fjernes før svaret forlater retrieveren). */
  tenant_id: string;
}

/** WP-SECFIX19: det et minneelement vurderes på når det avgjøres om det kan vises utenfor eierens kanaler. */
interface ProtectionRow {
  memory_item_id: string;
  tenant_id: string;
  space: string;
  subject: string;
  content: string;
  keywords: string[] | null;
  sensitivity: ItemSensitivity;
  previous: string[] | null;
}

/** WP-MC8b: valgfrie avhengigheter. Utelatt = standardvakten (konsoll + revisjonsrad) på samme pool. */
export interface MemoryRetrieverOptions {
  guard?: RetrievalGuard;
  /**
   * WP-SECFIX5b: tidspunktet (tekst) for den nyeste «ny samtale»-grensen i identitetens samtale, eller `null`. Brukes KUN av `contextWithMeta`: episoder fra samtalen til og med grensen legges ikke i kontekstblokken.
   * Et eksplisitt søk (`memory.search` -> `search`) er uendret. Utelatt = ingen grense.
   */
  conversationBoundary?: (identity: IdentityContext) => Promise<string | null>;
}

type Row = Record<string, unknown>;

function isoDate(value: string | Date): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString().slice(0, 10);
}

function isoMinute(value: string | Date): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * «Sist brukt» er statistikk og skal verken velte søket eller en skriving. `SKIP LOCKED` hopper over rader andre holder, men stanser ikke all venting: er en rad
 * endret mens setningen kjørte og har en nøkkellås på, venter Postgres på den nyeste versjonen, og da kan søket og en skriving vente på hverandre. Derfor går
 * oppdateringen bak et lagringspunkt med kort `lock_timeout`; får den ikke låsen, rulles bare den tilbake. Etter en vellykket oppdatering settes fristen tilbake
 * til forrige verdi, og tilbakerullingen gjør det samme selv: den korte fristen gjelder ingen senere setning i transaksjonen.
 */
async function bestEffortLastUsed(client: pg.PoolClient, update: () => Promise<unknown>): Promise<void> {
  await client.query("SAVEPOINT last_used");
  try {
    const previous = (await client.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value")).rows[0]?.value ?? "0";
    await client.query("SELECT set_config('lock_timeout', $1, true)", [LAST_USED_LOCK_TIMEOUT]);
    await update();
    await client.query("SELECT set_config('lock_timeout', $1, true)", [previous]);
    await client.query("RELEASE SAVEPOINT last_used");
  } catch (err) {
    if (!LOCK_WAIT_ERRORS.has((err as { code?: string }).code ?? "")) throw err;
    await client.query("ROLLBACK TO SAVEPOINT last_used");
  }
}

/**
 * Context Builder v2 / hybrid retrieval (MEMORY_ARCHITECTURE §7, D-386):
 *   fulltekst (ELLER-termer, stemmet norsk + eksakte nøkkelord) + vektor (modellbevisst, lokal) over TRE lag
 *   (faktaminner, verbatim episoder, sammendrag) → reciprocal-rank-fusjon → viktighet × ferskhet → relasjons-/
 *   lenkeutvidelse (1 hopp) → tid → versjoner ved motstrid. Alt under tenant- OG space-RLS; karantene og
 *   invaliderte rader er aldri med. Items som returneres får `last_accessed_at` oppdatert (ting eieren vender
 *   tilbake til holder seg «varme»).
 */
export class MemoryRetriever {
  private readonly guard: RetrievalGuard;
  private readonly conversationBoundary: MemoryRetrieverOptions["conversationBoundary"];

  constructor(
    private readonly pool: pg.Pool,
    private readonly embeddings: EmbeddingProvider,
    options: MemoryRetrieverOptions = {}
  ) {
    assertLocalEmbedding(embeddings);
    this.guard = options.guard ?? RetrievalGuard.forPool(pool);
    this.conversationBoundary = options.conversationBoundary;
  }

  /** WP-SECFIX5b: hvilke episoder i egen samtale som ligger bak «ny samtale». Kan grensen ikke leses, holdes HELE samtalens episoder ute (fail-closed: gammelt innhold skal aldri tilbake ved en feil). */
  private async episodesBehindBoundary(identity: IdentityContext): Promise<SearchOptions["excludeEpisodes"]> {
    if (!this.conversationBoundary) return undefined;
    try {
      const at = await this.conversationBoundary(identity);
      return at === null ? undefined : { session_id: identity.session_id, up_to: at };
    } catch (err) {
      console.error(JSON.stringify({ msg: "memory_conversation_boundary_failed", error: err instanceof Error ? err.name : "unknown" }));
      return { session_id: identity.session_id, up_to: "infinity" };
    }
  }

  /**
   * WP-SECFIX19: hvilke minne-id-er som kan vises på en kanal utenfor eierens. Beskyttet = helse-rommet, merket `special` eller slik tekst etter dagens ordforråd, regnet over emne, innhold, nøkkelord og ALLE tidligere versjoner
   * (samme definisjon som sammendragene og sveipet bruker, `excludedFromSummaries`). En id er åpen kun når raden faktisk ble lest og vurdert åpen (fail-closed: manglende rad regnes som beskyttet).
   */
  private async openItemIds(client: pg.PoolClient, scope: RetrievalScope, ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const result = await client.query(
      `SELECT m.memory_item_id, m.tenant_id, m.space, m.subject, m.content, m.keywords, m.sensitivity,
              (SELECT array_agg(v.subject || ' ' || v.content) FROM memory_versions v WHERE v.memory_item_id = m.memory_item_id) AS previous
         FROM memory_items m WHERE m.memory_item_id = ANY($1)`,
      [ids]
    );
    const rows = this.guard.admit(result.rows as ProtectionRow[], { ...scope, entry: "memory:MemoryRetriever.search#protected_items" });
    return new Set(rows.filter((r) => !excludedFromSummaries(r.space as MemorySpace, r)).map((r) => r.memory_item_id));
  }

  /**
   * WP-WIRE1b: relasjonene søket kan følge fra `itemIds`. En relasjon brukes bare når et AKTIVT minne med relasjonens kilde knytter begge entitetene (et glemt eller avvist minne bærer den ikke lenger; et minne skrevet om fra samme kilde beholder entitetskoblingene og kan fortsatt bære den), og
   * utenfor eierens kanaler bare når dette beviset selv kunne vært vist (samme vurdering som direktesøket): et skjult minne påvirker aldri hva en slik kanal får.
   */
  private async backedRelations(client: pg.PoolClient, scope: RetrievalScope, itemIds: readonly string[], restricted: boolean): Promise<string[]> {
    const result = await client.query(
      `SELECT r.relation_id, ev.memory_item_id AS evidence_id, ev.tenant_id, ev.space
         FROM relations r
         JOIN memory_items ev ON ev.tenant_id = r.tenant_id AND ev.space = r.space AND ev.source_id = r.source_id AND ev.status = 'active'
         JOIN memory_item_entities a ON a.memory_item_id = ev.memory_item_id AND a.entity_id = r.from_entity
         JOIN memory_item_entities b ON b.memory_item_id = ev.memory_item_id AND b.entity_id = r.to_entity
        WHERE r.from_entity IN (SELECT entity_id FROM memory_item_entities WHERE memory_item_id = ANY($1))
           OR r.to_entity IN (SELECT entity_id FROM memory_item_entities WHERE memory_item_id = ANY($1))`,
      [itemIds]
    );
    const rows = this.guard.admit(result.rows as Array<{ relation_id: string; evidence_id: string; tenant_id: string; space: string }>, { ...scope, entry: "memory:MemoryRetriever.search#relation_evidence" });
    const open = restricted ? await this.openItemIds(client, scope, [...new Set(rows.map((r) => r.evidence_id))]) : undefined;
    return [...new Set(rows.filter((r) => open === undefined || open.has(r.evidence_id)).map((r) => r.relation_id))];
  }

  /**
   * WP-SECFIX19: hvilke kandidater (minner, ytringer, sammendrag) som kan vises utenfor eierens kanaler. Et sammendrag bygger på minner: det vises bare når teksten er åpen OG alle kildene er kjent og åpne
   * (kan opphavet ikke utelukke noe beskyttet, holdes det unna).
   */
  private async openCandidates(client: pg.PoolClient, scope: RetrievalScope, candidates: readonly Scored[]): Promise<Set<string>> {
    const summaryIds = candidates.filter((c) => c.kind === "summary").map((c) => c.memory_item_id);
    const evidence = new Map<string, string[]>();
    if (summaryIds.length > 0) {
      const result = await client.query("SELECT summary_id, tenant_id, space, evidence_item_ids FROM summaries WHERE summary_id = ANY($1)", [summaryIds]);
      const rows = this.guard.admit(result.rows as Array<{ summary_id: string; tenant_id: string; space: string; evidence_item_ids: string[] }>, { ...scope, entry: "memory:MemoryRetriever.search#protected_summaries" });
      for (const row of rows) evidence.set(row.summary_id, row.evidence_item_ids);
    }
    const itemIds = candidates.filter((c) => c.kind === "item").map((c) => c.memory_item_id);
    const open = await this.openItemIds(client, scope, [...new Set([...itemIds, ...[...evidence.values()].flat()])]);
    const textIsOpen = (c: Scored): boolean => !excludedFromSummaries(c.space as MemorySpace, { subject: "", content: c.content, keywords: [], previous: [], sensitivity: (c.sensitivity ?? "normal") as ItemSensitivity });
    const sourcesAreOpen = (ids: readonly string[]): boolean => ids.length > 0 && ids.every((id) => open.has(id));
    const shown = candidates.filter((c) => (c.kind === "item" ? open.has(c.memory_item_id) : textIsOpen(c) && (c.kind === "episode" || sourcesAreOpen(evidence.get(c.memory_item_id) ?? []))));
    return new Set(shown.map((c) => c.memory_item_id));
  }

  /** Spørringsvektor - en feil i embedding-tjenesten (f.eks. Ollama nede) skal aldri velte søket; da brukes kun fulltekst. */
  private async queryVector(text: string): Promise<number[] | undefined> {
    try {
      return await this.embeddings.embed(text);
    } catch (err) {
      console.error(JSON.stringify({ msg: "memory_query_embedding_failed", model: this.embeddings.model, error: (err as Error).message.slice(0, 200) }));
      return undefined;
    }
  }

  async search(identity: IdentityContext, options: SearchOptions): Promise<RetrievedItem[]> {
    const limit = options.limit ?? 8;
    const kinds = new Set<RetrievedKind>(options.kinds ?? ["item", "episode", "summary"]);
    const terms = queryTerms(options.query);
    const tsq = orTsQuery(terms);
    const queryVector = await this.queryVector(options.query);
    // WP-MC8b (DA2): hver rad fra hvert ledd valideres mot forespurt tenant + autoriserte spaces FØR den rangeres, utvides eller returneres. RLS er primærgrensen; dette er det andre laget (fail-closed).
    const scope: RetrievalScope = { entry: "memory:MemoryRetriever.search", tenantId: identity.tenant_id, spaces: options.spaces, actorPersonId: identity.person_id, sessionId: identity.session_id };
    // WP-SECFIX19: utenfor eierens kanaler leses flere kandidater, og lik skår ordnes på id, så resultatet for de åpne radene ikke avhenger av hvilke skjulte som finnes. Eierens kanaler har uendrede spørringer.
    const restricted = !channelShowsProtectedData(identity.channel);
    const cap = (ownerLimit: number): number => (restricted ? ownerLimit * RESTRICTED_CANDIDATE_FACTOR : ownerLimit);
    const tie = (column: string): string => (restricted ? `, ${column}` : "");
    return withMemoryTransaction(this.pool, identity.tenant_id, options.spaces, async (client) => {
      const timeref = options.timeref ?? null;
      const pgv = await hasPgVector(client, this.pool);
      const byId = new Map<string, Scored>();
      const legs: Array<{ ids: string[]; cap: number }> = [];

      const upsert = (row: Record<string, unknown>, kind: RetrievedKind): string => {
        const id = String(row["id"]);
        if (!byId.has(id)) {
          byId.set(id, {
            tenant_id: String(row["tenant_id"]),
            memory_item_id: id,
            kind,
            subject: String(row["subject"] ?? ""),
            content: String(row["content"]),
            type: String(row["type"] ?? kind),
            space: String(row["space"]),
            valid_from: String(row["valid_from"] ?? row["observed_at"]),
            valid_to: row["valid_to"] ? String(row["valid_to"]) : null,
            has_conflict: Boolean(row["has_conflict"] ?? false),
            importance: Number(row["importance"] ?? (kind === "item" ? 5 : kind === "summary" ? 4 : 3)),
            observed_at: String(row["observed_at"]),
            keywords: Array.isArray(row["keywords"]) ? (row["keywords"] as string[]) : [],
            ...(row["sensitivity"] ? { sensitivity: String(row["sensitivity"]) } : {}),
            last_accessed_at: row["last_accessed_at"] ? String(row["last_accessed_at"]) : null,
            source: {
              kind: String(row["source_kind"] ?? kind),
              ref: String(row["source_ref"] ?? ""),
              trust_level: String(row["trust_level"] ?? "internal")
            },
            score: 0,
            rrf: 0,
            via: "search"
          });
        }
        return id;
      };
      // Validerer et resultatsett FØR det blir en del av rangeringen: fremmede/uautoriserte rader fjernes og rapporteres, resten går videre uendret.
      const leg = (rows: unknown[], kind: RetrievedKind): string[] => this.guard.admit(rows as Row[], scope).map((r) => upsert(r, kind));

      // ---- Lag 1: faktaminner (memory_items) ----
      if (kinds.has("item")) {
        if (tsq) {
          const fts = await client.query(
            `SELECT m.memory_item_id AS id, m.subject, m.content, m.type, m.space, m.valid_from, m.valid_to, m.has_conflict,
                    m.observed_at, m.importance, m.keywords, m.last_accessed_at, m.trust_level, m.sensitivity,
                    s.kind AS source_kind, s.ref AS source_ref, m.tenant_id AS tenant_id,
                    ts_rank_cd(m.fts, to_tsquery('norwegian', $1)) + 0.5 * ts_rank(m.keywords_fts, to_tsquery('simple', $1)) AS rank
               FROM memory_items m JOIN memory_sources s ON s.source_id = m.source_id
              WHERE m.status = 'active'
                AND ($2::timestamptz IS NULL OR (m.valid_from <= $2 AND (m.valid_to IS NULL OR m.valid_to > $2)))
                AND (m.fts @@ to_tsquery('norwegian', $1) OR m.keywords_fts @@ to_tsquery('simple', $1))
              ORDER BY rank DESC${tie("m.memory_item_id")} LIMIT ${cap(LEG_LIMIT)}`,
            [tsq, timeref]
          );
          legs.push({ ids: leg(fts.rows, "item"), cap: LEG_LIMIT });
        }
        if (queryVector) {
          const sim = similaritySql(this.embeddings, pgv, "$1");
          const vec = await client.query(
            `SELECT m.memory_item_id AS id, m.subject, m.content, m.type, m.space, m.valid_from, m.valid_to, m.has_conflict,
                    m.observed_at, m.importance, m.keywords, m.last_accessed_at, m.trust_level, m.sensitivity,
                    s.kind AS source_kind, s.ref AS source_ref, m.tenant_id AS tenant_id, ${sim} AS sim
               FROM memory_vectors v
               JOIN memory_items m ON m.memory_item_id = v.ref_id
               JOIN memory_sources s ON s.source_id = m.source_id
              WHERE v.ref_kind = 'item' AND v.model = $2 AND v.dim = $3 AND m.status = 'active'
                AND ($4::timestamptz IS NULL OR (m.valid_from <= $4 AND (m.valid_to IS NULL OR m.valid_to > $4)))
                AND ${sim} >= $5
              ORDER BY sim DESC${tie("m.memory_item_id")} LIMIT ${cap(LEG_LIMIT)}`,
            [vectorArg(pgv, queryVector), this.embeddings.model, this.embeddings.dim, timeref, this.embeddings.minSimilarity]
          );
          legs.push({ ids: leg(vec.rows, "item"), cap: LEG_LIMIT });
        }
      }

      // ---- Lag 2: verbatim episoder (memory_episodes) ----
      if (kinds.has("episode")) {
        // WP-SECFIX5b: betingelsen legges KUN til når det finnes en grense å holde ute (ellers er SQL og parametre uendret).
        const cut = options.excludeEpisodes;
        const behind = (session: string, upTo: string): string => (cut ? ` AND NOT (e.session_id = ${session} AND e.created_at <= ${upTo}::timestamptz)` : "");
        const cutArgs = cut ? [cut.session_id, cut.up_to] : [];
        if (tsq) {
          const fts = await client.query(
            `SELECT e.episode_id AS id, '' AS subject, e.content, 'episode' AS type, e.space, e.observed_at AS valid_from,
                    NULL::timestamptz AS valid_to, false AS has_conflict, e.observed_at, e.trust_level, e.sensitivity,
                    'conversation' AS source_kind, e.session_id AS source_ref, e.tenant_id AS tenant_id,
                    ts_rank_cd(e.fts, to_tsquery('norwegian', $1)) AS rank
               FROM memory_episodes e
              WHERE e.status = 'active' AND e.fts @@ to_tsquery('norwegian', $1)
                AND ($2::timestamptz IS NULL OR e.observed_at <= $2)${behind("$3", "$4")}
              ORDER BY rank DESC${tie("e.episode_id")} LIMIT ${cap(LEG_LIMIT)}`,
            [tsq, timeref, ...cutArgs]
          );
          legs.push({ ids: leg(fts.rows, "episode"), cap: LEG_LIMIT });
        }
        if (queryVector) {
          const sim = similaritySql(this.embeddings, pgv, "$1");
          const vec = await client.query(
            `SELECT e.episode_id AS id, '' AS subject, e.content, 'episode' AS type, e.space, e.observed_at AS valid_from,
                    NULL::timestamptz AS valid_to, false AS has_conflict, e.observed_at, e.trust_level, e.sensitivity,
                    'conversation' AS source_kind, e.session_id AS source_ref, e.tenant_id AS tenant_id, ${sim} AS sim
               FROM memory_vectors v JOIN memory_episodes e ON e.episode_id = v.ref_id
              WHERE v.ref_kind = 'episode' AND v.model = $2 AND v.dim = $3 AND e.status = 'active'
                AND ($4::timestamptz IS NULL OR e.observed_at <= $4)
                AND ${sim} >= $5${behind("$6", "$7")}
              ORDER BY sim DESC${tie("e.episode_id")} LIMIT ${cap(LEG_LIMIT)}`,
            [vectorArg(pgv, queryVector), this.embeddings.model, this.embeddings.dim, timeref, this.embeddings.minSimilarity, ...cutArgs]
          );
          legs.push({ ids: leg(vec.rows, "episode"), cap: LEG_LIMIT });
        }
      }

      // ---- Lag 6: sammendrag (summaries) - endelig lesbare (D-386) ----
      if (kinds.has("summary")) {
        if (tsq) {
          const fts = await client.query(
            `SELECT s.summary_id AS id, s.scope || ':' || s.scope_key AS subject, s.content, 'summary' AS type, s.space,
                    s.created_at AS valid_from, NULL::timestamptz AS valid_to, false AS has_conflict, s.created_at AS observed_at,
                    'internal' AS trust_level, 'summary' AS source_kind, s.scope_key AS source_ref, s.tenant_id AS tenant_id,
                    ts_rank_cd(s.fts, to_tsquery('norwegian', $1)) AS rank
               FROM summaries s
              WHERE s.fts @@ to_tsquery('norwegian', $1)
              ORDER BY rank DESC${tie("s.summary_id")} LIMIT ${cap(SUMMARY_LEG_LIMIT)}`,
            [tsq]
          );
          legs.push({ ids: leg(fts.rows, "summary"), cap: SUMMARY_LEG_LIMIT });
        }
        if (queryVector) {
          const sim = similaritySql(this.embeddings, pgv, "$1");
          const vec = await client.query(
            `SELECT s.summary_id AS id, s.scope || ':' || s.scope_key AS subject, s.content, 'summary' AS type, s.space,
                    s.created_at AS valid_from, NULL::timestamptz AS valid_to, false AS has_conflict, s.created_at AS observed_at,
                    'internal' AS trust_level, 'summary' AS source_kind, s.scope_key AS source_ref, s.tenant_id AS tenant_id, ${sim} AS sim
               FROM memory_vectors v JOIN summaries s ON s.summary_id = v.ref_id
              WHERE v.ref_kind = 'summary' AND v.model = $2 AND v.dim = $3 AND ${sim} >= $4
              ORDER BY sim DESC${tie("s.summary_id")} LIMIT ${cap(SUMMARY_LEG_LIMIT)}`,
            [vectorArg(pgv, queryVector), this.embeddings.model, this.embeddings.dim, this.embeddings.minSimilarity]
          );
          legs.push({ ids: leg(vec.rows, "summary"), cap: SUMMARY_LEG_LIMIT });
        }
      }

      // ---- WP-SECFIX19: utenfor eierens kanaler tas beskyttede kandidater ut av hvert bein FØR fusjonen. Ellers flytter de plassene og `maxRrf` for de åpne, og skåren (som modellen ser) røper at noe skjult traff. ----
      let hidden = 0;
      if (restricted) {
        const open = await this.openCandidates(client, scope, [...byId.values()]);
        hidden = byId.size - open.size;
        const kept = new Map<string, Scored>();
        for (const entry of legs) {
          entry.ids = entry.ids.filter((id) => open.has(id)).slice(0, entry.cap);
          for (const id of entry.ids) kept.set(id, byId.get(id) as Scored);
        }
        byId.clear();
        for (const [id, entry] of kept) byId.set(id, entry);
      }

      // ---- Fusjon: reciprocal rank fusion (robust mot ulike skalaer i ts_rank/cosinus) ----
      for (const { ids } of legs) {
        ids.forEach((id, index) => {
          const entry = byId.get(id);
          if (entry) entry.rrf += 1 / (RRF_K + index + 1);
        });
      }
      const maxRrf = Math.max(1e-9, ...[...byId.values()].map((e) => e.rrf));
      const now = Date.now();
      for (const entry of byId.values()) {
        const relevance = entry.rrf / maxRrf;
        const anchor = new Date(entry.last_accessed_at ?? entry.observed_at).getTime();
        const ageDays = Math.max(0, (now - anchor) / 86_400_000);
        const recency = Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS);
        const trustBonus = entry.source.trust_level === "trusted" ? 0.05 : 0;
        entry.score = 0.6 * relevance + 0.2 * recency + 0.2 * (entry.importance / 10) + trustBonus;
      }
      let ranked: Scored[] = [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);

      // ---- Relasjons- og lenkeutvidelse (1 hopp): items som deler entiteter eller er lenket til topptreffene ----
      const topItemIds = ranked.filter((r) => r.kind === "item").slice(0, 3).map((r) => r.memory_item_id);
      if (topItemIds.length > 0 && kinds.has("item")) {
        // WP-WIRE1b: kun relasjoner med levende (og for kanalen synlig) bevis; ett minne per rad (gruppert FØR grensen), så et minne nådd på to måter ikke tar to av plassene.
        const relationIds = await this.backedRelations(client, scope, topItemIds, restricted);
        const related = await client.query(
          `SELECT m.memory_item_id AS id, m.subject, m.content, m.type, m.space, m.valid_from, m.valid_to,
                  m.has_conflict, m.observed_at, m.importance, m.keywords, m.last_accessed_at, m.trust_level, m.sensitivity,
                  s.kind AS source_kind, s.ref AS source_ref, m.tenant_id AS tenant_id, x.via
             FROM (
               SELECT u.memory_item_id, min(u.via) AS via FROM (
                 SELECT me2.memory_item_id, 'relation'::text AS via
                   FROM memory_item_entities me1
                   JOIN relations r ON (r.from_entity = me1.entity_id OR r.to_entity = me1.entity_id) AND r.relation_id = ANY($2)
                   JOIN memory_item_entities me2
                     ON me2.entity_id IN (r.from_entity, r.to_entity) AND me2.memory_item_id <> me1.memory_item_id
                  WHERE me1.memory_item_id = ANY($1)
                 UNION
                 SELECT me2.memory_item_id, 'relation'::text
                   FROM memory_item_entities me1
                   JOIN memory_item_entities me2 ON me2.entity_id = me1.entity_id AND me2.memory_item_id <> me1.memory_item_id
                  WHERE me1.memory_item_id = ANY($1)
                 UNION
                 SELECT l.to_item_id, 'link'::text FROM memory_links l WHERE l.from_item_id = ANY($1)
                 UNION
                 SELECT l.from_item_id, 'link'::text FROM memory_links l WHERE l.to_item_id = ANY($1)
               ) u
               GROUP BY u.memory_item_id
             ) x
             JOIN memory_items m ON m.memory_item_id = x.memory_item_id AND m.status = 'active'
             JOIN memory_sources s ON s.source_id = m.source_id${restricted ? "\n            ORDER BY id" : ""}
            LIMIT ${cap(LINK_LIMIT)}`,
          [topItemIds, relationIds]
        );
        let linked = this.guard.admit(related.rows as Row[], scope);
        if (restricted) {
          const openLinked = await this.openItemIds(client, scope, linked.map((r) => String(r["id"])));
          const open = linked.filter((r) => openLinked.has(String(r["id"])));
          hidden += linked.length - open.length;
          linked = open.slice(0, LINK_LIMIT);
        }
        for (const row of linked) {
          const id = String(row["id"]);
          if (!byId.has(id) && ranked.length < limit + 3) {
            upsert(row, "item");
            const entry = byId.get(id) as Scored;
            entry.score = 0.15;
            entry.via = row["via"] === "link" ? "link" : "relation";
            ranked.push(entry);
          }
        }
      }

      // ---- Tidssøk: historiske versjoner som var gyldige på tidspunktet, med EKTE proveniens fra item/kilde (JARVIS-077) ----
      // Bare erstattede versjoner er historikk. Trukket, avvist og utbyttet karantenetekst (`invalidated`, `conflict`) vises aldri: her ville den båret radens NÅVÆRENDE, betrodde kilde.
      if (options.timeref && tsq && kinds.has("item")) {
        const versions = await client.query(
          `SELECT v.memory_item_id, v.version, v.subject, v.content, v.valid_from, v.valid_to,
                  m.type, m.space, m.importance, m.observed_at, m.trust_level, m.sensitivity, s.kind AS source_kind, s.ref AS source_ref,
                  v.tenant_id AS tenant_id, v.space AS version_space, m.tenant_id AS item_tenant_id
             FROM memory_versions v
             JOIN memory_items m ON m.memory_item_id = v.memory_item_id
             JOIN memory_sources s ON s.source_id = m.source_id
            WHERE v.valid_from <= $1 AND v.valid_to > $1 AND v.change_kind = 'superseded'
              AND to_tsvector('norwegian', v.subject || ' ' || v.content) @@ to_tsquery('norwegian', $2)${restricted ? "\n            ORDER BY v.memory_item_id, v.version" : ""}
            LIMIT ${cap(VERSION_LEG_LIMIT)}`,
          [options.timeref, tsq]
        );
        // Både versjonsraden (innholdet) og item-raden (metadata) må tilhøre forespurt tenant og et autorisert space.
        const ownVersions = this.guard.admit(this.guard.admit(versions.rows as Row[], { ...scope, entry: "memory:MemoryRetriever.search#versions" }, { spaceOf: (r) => r["version_space"] }), { ...scope, entry: "memory:MemoryRetriever.search#versions_item" }, { tenantOf: (r) => r["item_tenant_id"] });
        let shownVersions = ownVersions;
        if (restricted) {
          const openVersioned = await this.openItemIds(client, scope, ownVersions.map((r) => String(r["memory_item_id"])));
          const open = ownVersions.filter((r) => openVersioned.has(String(r["memory_item_id"])));
          hidden += ownVersions.length - open.length;
          shownVersions = open.slice(0, VERSION_LEG_LIMIT);
        }
        for (const row of shownVersions) {
          ranked.push({
            tenant_id: String(row["tenant_id"]),
            memory_item_id: String(row["memory_item_id"]),
            kind: "item",
            subject: String(row["subject"]),
            content: String(row["content"]),
            type: String(row["type"]),
            space: String(row["space"]),
            valid_from: String(row["valid_from"]),
            valid_to: String(row["valid_to"]),
            has_conflict: true,
            importance: Number(row["importance"] ?? 5),
            observed_at: String(row["observed_at"]),
            keywords: [],
            ...(row["sensitivity"] ? { sensitivity: String(row["sensitivity"]) } : {}),
            last_accessed_at: null,
            source: { kind: String(row["source_kind"]), ref: `${String(row["source_ref"])} (v${String(row["version"])})`, trust_level: String(row["trust_level"]) },
            score: 0.5,
            rrf: 0,
            via: "search"
          });
        }
        ranked = ranked.sort((a, b) => b.score - a.score);
      }

      // ---- Motstrid: legg ved de erstattede versjonene slik at begge sider er synlige (én spørring, ikke N+1) ----
      const conflictIds = ranked.filter((r) => r.kind === "item" && r.has_conflict && r.via !== undefined).map((r) => r.memory_item_id);
      if (conflictIds.length > 0) {
        const versions = await client.query(
          `SELECT memory_item_id, version, content, valid_from, valid_to, tenant_id, space FROM memory_versions
            WHERE memory_item_id = ANY($1) AND change_kind = 'superseded' ORDER BY memory_item_id, version`,
          [conflictIds]
        );
        const grouped = new Map<string, RetrievedVersion[]>();
        for (const row of this.guard.admit(versions.rows as Array<RetrievedVersion & { memory_item_id: string; tenant_id: string; space: string }>, { ...scope, entry: "memory:MemoryRetriever.search#conflict_versions" })) {
          const list = grouped.get(row.memory_item_id) ?? [];
          list.push({ version: row.version, content: row.content, valid_from: String(row.valid_from), valid_to: String(row.valid_to) });
          grouped.set(row.memory_item_id, list);
        }
        for (const item of ranked) {
          const list = grouped.get(item.memory_item_id);
          if (list && list.length > 0) item.versions = list;
        }
      }

      // WP-MC8b: siste kontroll av HELE svaret (også rader som kom inn utenom `leg`, f.eks. tidsversjoner) FØR «sist brukt» skrives og FØR noe returneres.
      ranked = this.guard.admit(ranked, { ...scope, entry: "memory:MemoryRetriever.search#final" }, { tenantOf: (r) => r.tenant_id });

      // ---- Sist brukt: ting eieren vender tilbake til holder seg varme (Generative Agents-mønsteret) ----
      const touched = ranked.filter((r) => r.kind === "item").map((r) => r.memory_item_id);
      if (options.touch !== false && touched.length > 0) {
        await bestEffortLastUsed(client, () =>
          client.query(
            `UPDATE memory_items SET last_accessed_at = now(), access_count = access_count + 1
              WHERE memory_item_id IN (SELECT memory_item_id FROM memory_items WHERE memory_item_id = ANY($1) FOR NO KEY UPDATE SKIP LOCKED)`,
            [touched]
          )
        );
      }

      if (hidden > 0) options.onHiddenOnChannel?.(hidden);
      return ranked.map((entry) => {
        const { rrf: _rrf, last_accessed_at: _la, tenant_id: _tenant, ...item } = entry;
        void _rrf; void _la; void _tenant;
        return item;
      });
    });
  }

  /** Kompakt kontekstblokk med kildeangivelse for Conversation Engine. */
  async contextFor(identity: IdentityContext, userText: string): Promise<string> {
    return (await this.contextWithMeta(identity, userText)).text;
  }

  /**
   * Del 3 (JARVIS-016/035) + D-384 + D-386: kontekstblokken modellen får, med metadata om HVA som ble hentet (rom og
   * `sensitivity`) slik at ruteren kan utlede sensitivitet fra innholdet. Blokken fylles etter TOKENBUDSJETT, ikke et
   * fast antall: først den kompilerte eierprofilen (alltid, når den finnes), så kommende forpliktelser, så treffene i
   * rangert rekkefølge. Strengt minne (helse/special) tas KUN med ved et direkte treff (via=search, score ≥ terskel) -
   * svake treff og utvidelser holdes helt utenfor (sendes til ingen modell) i stedet for å låse turen til lokal modell.
   */
  async contextWithMeta(identity: IdentityContext, userText: string, options: ContextOptions = {}): Promise<ContextResult> {
    const budget = options.budgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS;
    const minScore = options.restrictedMinScore ?? RESTRICTED_MEMORY_MIN_SCORE;
    const space = identity.memory_space_id;
    const excludeEpisodes = await this.episodesBehindBoundary(identity);
    // WP-SECFIX19: utenfor eierens kanaler holdes beskyttede rader unna hele blokken (søket gjør det selv og melder antallet), og blokken får ALLTID den nøytrale linjen.
    const restricted = !channelShowsProtectedData(identity.channel);
    let hidden = 0;
    const items = await this.search(identity, { spaces: [space], query: userText, limit: 12, ...(options.touch === false ? { touch: false } : {}), ...(excludeEpisodes ? { excludeEpisodes } : {}), onHiddenOnChannel: (count) => { hidden += count; } });

    // WP-MC8b (DA2): også profil, kommende forpliktelser og sensitivitetsoppslag valideres mot forespurt tenant + space før de brukes i kontekstblokken.
    const scope: RetrievalScope = { entry: "memory:MemoryRetriever.contextWithMeta", tenantId: identity.tenant_id, spaces: [space], actorPersonId: identity.person_id, sessionId: identity.session_id };
    const { profile, upcoming, upcomingHidden, sensitivityById, profileHidden } = await withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      const prof = await client.query("SELECT tenant_id, space, content, source_item_ids FROM memory_profiles WHERE tenant_id = $1 AND space = $2", [identity.tenant_id, space]);
      // WP-SECFIX19: utenfor eierens kanaler leses flere forpliktelser, så beskyttede ikke tar plassen til åpne (filtreres før begrensningen).
      const up = await client.query(
        `SELECT tenant_id, memory_item_id, content, valid_from, type, space, sensitivity FROM memory_items
          WHERE tenant_id = $1 AND space = $2 AND status = 'active' AND type IN ('commitment', 'decision')
            AND valid_from > now() AND valid_from < now() + interval '14 days'
          ORDER BY valid_from ASC LIMIT $3`,
        [identity.tenant_id, space, restricted ? UPCOMING_CANDIDATES : UPCOMING_SHOWN]
      );
      const ids = items.filter((i) => i.kind === "item").map((i) => i.memory_item_id);
      const sens = ids.length === 0
        ? { rows: [] as Array<{ tenant_id: string; space: string; memory_item_id: string; sensitivity: string }> }
        : await client.query("SELECT tenant_id, space, memory_item_id, sensitivity FROM memory_items WHERE memory_item_id = ANY($1)", [ids]);
      const profileRow = this.guard.admit(prof.rows as Array<{ tenant_id: string; space: string; content: string; source_item_ids: string[] }>, { ...scope, entry: "memory:MemoryRetriever.contextWithMeta#profile" })[0];
      const upcomingRows = this.guard.admit(up.rows as Array<{ tenant_id: string; memory_item_id: string; content: string; valid_from: Date; type: string; space: string; sensitivity: string }>, { ...scope, entry: "memory:MemoryRetriever.contextWithMeta#upcoming" });
      // WP-SECFIX19: utenfor eierens kanaler vurderes forpliktelsene rad for rad, og profilen vises bare når teksten er åpen OG alle kildene er kjent og åpne (opphavet må kunne utelukke noe beskyttet).
      const openIds = restricted ? await this.openItemIds(client, scope, [...upcomingRows.map((u) => u.memory_item_id), ...(profileRow?.source_item_ids ?? [])]) : undefined;
      const profileHidden = openIds !== undefined && profileRow !== undefined && (
        excludedFromSummaries(space, { subject: "", content: profileRow.content, keywords: [], previous: [], sensitivity: "normal" }) ||
        profileRow.source_item_ids.length === 0 || !profileRow.source_item_ids.every((id) => openIds.has(id))
      );
      return {
        profile: profileHidden ? "" : profileRow?.content ?? "",
        upcoming: openIds ? upcomingRows.filter((u) => openIds.has(u.memory_item_id)).slice(0, UPCOMING_SHOWN) : upcomingRows,
        upcomingHidden: openIds ? upcomingRows.slice(0, UPCOMING_SHOWN).filter((u) => !openIds.has(u.memory_item_id)).length : 0,
        sensitivityById: new Map(this.guard.admit(sens.rows as Array<{ tenant_id: string; space: string; memory_item_id: string; sensitivity: string }>, { ...scope, entry: "memory:MemoryRetriever.contextWithMeta#sensitivity" }).map((r) => [r.memory_item_id, r.sensitivity])),
        profileHidden
      };
    });
    hidden += upcomingHidden + (profileHidden ? 1 : 0);

    // D-384-regelen, uendret i ånd: helse-rom eller special KUN ved direkte treff. Episoder i helse-rommet følger samme regel.
    const isRestricted = (item: RetrievedItem): boolean =>
      item.space === "health" || (sensitivityById.get(item.memory_item_id) ?? item.sensitivity) === "special";
    const kept = items.filter((item) => !isRestricted(item) || (item.via === "search" && item.score >= minScore));
    const withheld = items.length - kept.length;

    const lines: string[] = [];
    let used = 0;
    const push = (line: string): boolean => {
      const cost = estimateTokens(line);
      if (used + cost > budget) return false;
      lines.push(line);
      used += cost;
      return true;
    };

    let profileIncluded = false;
    if (profile) {
      const trimmed = estimateTokens(profile) > PROFILE_MAX_TOKENS ? `${profile.slice(0, Math.floor(PROFILE_MAX_TOKENS * 3.5))}…` : profile;
      profileIncluded = push(`Profil (det Jarvis vet om eieren, kompilert fra bekreftede minner):\n${trimmed}`);
    }
    // Gjennomgang av WP-A (D-451, bekreftet mot ekte Postgres): kommende forpliktelser ble lagt i blokken UANSETT sensitivitet og uten rom/sensitivitet i metadataene - en `special`-time hos psykiateren gikk i
    // systemprompten til en skymodell og turen ble likevel klassifisert som vanlig privat. Samme regel som for treffene: strengt minne (helse-rom, `special`) tas KUN med ved et direkte treff (da står det i `kept`),
    // og det som tas med oppgir rom og sensitivitet i metadataene.
    const upcomingShown: typeof upcoming = [];
    let upcomingWithheld = 0;
    for (const u of upcoming) {
      if (kept.some((k) => k.memory_item_id === u.memory_item_id)) continue;
      if (u.space === "health" || u.sensitivity === "special") {
        upcomingWithheld += 1;
        continue;
      }
      if (push(`- [kommende ${TYPE_LABEL[u.type] ?? u.type} · ${isoDate(u.valid_from)}] ${u.content}`)) upcomingShown.push(u);
    }
    const hitLines: string[] = [];
    for (const item of kept) {
      const line = this.renderLine(item);
      const cost = estimateTokens(line);
      if (used + cost > budget) break;
      hitLines.push(line);
      used += cost;
    }
    const spaces = [...new Set([...kept.map((i) => i.space), ...upcomingShown.map((u) => u.space)])];
    const sensitivities = [
      ...new Set([
        ...kept.filter((i) => i.kind !== "summary").map((i) => sensitivityById.get(i.memory_item_id) ?? i.sensitivity ?? "normal"),
        ...upcomingShown.map((u) => u.sensitivity ?? "normal")
      ])
    ];
    // WP-SECFIX19: utenfor eierens kanaler står den nøytrale linjen ALLTID, uansett om noe ble holdt unna (svaret avhenger ikke av hva som er lagret); rom og sensitivitet oppgis kun for det som vises.
    const channelNote = restricted ? PROTECTED_DATA_HIDDEN_NOTE : "";
    const withheldTotal = withheld + upcomingWithheld + hidden;
    if (lines.length === 0 && hitLines.length === 0) {
      // I helse-rommet holdes alt unna på slike kanaler, men turen skal ikke rutes lavere enn før: rommet oppgis uansett hva som er lagret (samme ruting som når minnet vises).
      return { text: channelNote, spaces: restricted && space === "health" ? [space] : [], sensitivities: [], withheld_restricted: withheldTotal, profile_included: false, item_count: 0 };
    }
    const header = hitLines.length > 0 ? `Relevant minne (med kilde):\n${hitLines.join("\n")}` : "";
    const text = [lines.join("\n"), header, channelNote].filter((s) => s.length > 0).join("\n\n");
    return {
      text,
      spaces: profileIncluded && spaces.length === 0 ? [space] : spaces,
      sensitivities,
      withheld_restricted: withheldTotal,
      profile_included: profileIncluded,
      item_count: hitLines.length
    };
  }

  private renderLine(item: RetrievedItem): string {
    if (item.kind === "episode") {
      return `- [du sa · ${isoMinute(item.observed_at)}] «${item.content.slice(0, 240)}» [kilde: conversation:${item.source.ref}]`;
    }
    if (item.kind === "summary") {
      return `- [sammendrag · ${item.subject}] ${item.content.slice(0, 320)} [kilde: summary:${item.source.ref}]`;
    }
    const label = TYPE_LABEL[item.type] ?? item.type;
    const previous = item.versions && item.versions.length > 0 ? item.versions[item.versions.length - 1] : undefined;
    const conflict = previous && previous.content !== item.content ? ` (tidligere: «${previous.content.slice(0, 120)}»)` : "";
    return `- [${label} · ${isoDate(item.observed_at)}] ${item.content}${conflict} [kilde: ${item.source.kind}:${item.source.ref}]`;
  }
}
