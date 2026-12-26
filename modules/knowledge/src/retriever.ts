import type pg from "pg";
import { channelShowsProtectedData, type IdentityContext, type MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard, type RetrievalScope } from "@jarvis/core";
import { orTsQuery, queryTerms, withMemoryTransaction, type EmbeddingProvider } from "@jarvis/memory";
import type { KnowledgeSourceKind } from "@jarvis/tool-gateway";
import { documentsMentioning, loadEntitiesForDocuments, mentionTargets } from "./entity-graph.ts";
import { extractSnippet, neutralizeUntrustedText, sourceKindOf, sourceTypeOf, truncateText, TITLE_MAX_CHARS, URI_MAX_CHARS, type KnowledgeHit } from "./knowledge-hits.ts";
import { ClassificationBudget, classifyKnowledgeSensitivity, knowledgeIsProtected, openDocumentSensitivity, parseKnowledgeSensitivity, parseKnowledgeTrustLevel, type KnowledgeSensitivityDecision } from "./sensitivity.ts";

/** UA-2 P0 §6: hvert retrieval-resultat kan spores tilbake til original kilde - aldri modellgenerert. */
export interface KnowledgeProvenance {
  source_type: string;
  source_instance_id: string;
  external_id: string;
  canonical_uri: string;
  content_hash: string;
  version: number;
  last_synced_at: string;
  modified_at: string | null;
}

export interface KnowledgeSearchResult {
  knowledge_document_id: string;
  title: string;
  content: string;
  score: number;
  provenance: KnowledgeProvenance;
}

export interface KnowledgeSearchOptions {
  query: string;
  spaces: MemorySpace[];
  limit?: number;
}

/** WP-D1: alternativer for det normaliserte, modellvendte søket (`searchHits`). */
export interface KnowledgeHitSearchOptions {
  query: string;
  spaces: MemorySpace[];
  limit?: number;
  /** Begrens til disse kildetypene (konfigurert `kind`, f.eks. `drive`). */
  source_kinds?: readonly KnowledgeSourceKind[];
  /**
   * Entitetsgrafen: kun dokumenter som NEVNER denne entiteten (navn, e-postadresse, domene, `eier/repo` eller prosjektnøkkel). Kandidatene er de lenkede dokumentene (også de som ikke treffer
   * søketeksten, med lav rang), rangert etter søketeksten og deretter antall omtaler. Ingen kjent entitet = ingen treff.
   */
  mentions?: string | undefined;
}

/** Hvor mange kandidater hver gren (fulltekst/vektor) henter før fusjonen. */
const CANDIDATE_LIMIT = 60;
const MAX_HITS = 10;
/**
 * WP-SECFIX19: utenfor eierens kanaler er kandidatvinduet så mange ganger større (bare id, rang og størrelse leses der). Dokumentene avgjøres først når rangeringen kommer til dem (`openReader`), innenfor et
 * klassifiseringstak; flere skjulte treff enn vinduet eller taket rommer kan fortsatt fortrenge åpne (runbook WPSECFIX5 §4d).
 */
const RESTRICTED_CANDIDATE_FACTOR = 10;
/** WP-SECFIX19: helse-rommet og dokumenter merket `special` kan aldri vises utenfor eierens kanaler, så de holdes ute allerede i spørringen (ingen plass i vinduet eller taket). */
const restrictedFilter = (alias: string): string => ` AND ${alias}memory_space_id <> 'health' AND ${alias}sensitivity <> 'special'`;
/** WP-SECFIX19: størrelsen klassifiseringstaket regner med (lengden leses uten å pakke ut innholdet). */
const sizeColumn = (alias: string): string => `, octet_length(${alias}title) + octet_length(${alias}content) AS bytes`;

/** WP-SECFIX19: ett dokument som kan vises utenfor eierens kanaler, med merket det leveres med. */
interface OpenDocument {
  row: Record<string, unknown>;
  decision: KnowledgeSensitivityDecision;
}

/** Proveniensen til et treff (aldri modellgenerert). */
const provenanceOf = (row: Record<string, unknown>): KnowledgeProvenance => ({
  source_type: row["source_type"] as string,
  source_instance_id: row["source_instance_id"] as string,
  external_id: row["external_id"] as string,
  canonical_uri: row["canonical_uri"] as string,
  content_hash: row["content_hash"] as string,
  version: row["version"] as number,
  last_synced_at: String(row["last_synced_at"]),
  modified_at: row["modified_at"] ? String(row["modified_at"]) : null
});

/**
 * UA-2 P0 §8: FTS + vector hybrid retrieval (graph-retrieval er IKKE bygget -
 * §14/Q-10). Deleted/tombstoned rader filtreres alltid bort (§5). Beholder
 * samme RLS-transaksjonsmønster som `MemoryRetriever` - INGEN ny
 * isolasjonslogikk, samme sikkerhetsgrense.
 */
/** WP-MC8b: valgfrie avhengigheter. Utelatt = standardvakten (konsoll + revisjonsrad) på samme pool. */
export interface KnowledgeRetrieverOptions {
  guard?: RetrievalGuard;
}

export class KnowledgeRetriever {
  private pgVectorCache: boolean | undefined;
  private readonly guard: RetrievalGuard;

  private async usesPgVector(client: pg.PoolClient): Promise<boolean> {
    if (this.pgVectorCache === undefined) {
      const r = await client.query(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='knowledge_embeddings' AND column_name='vec') AS has"
      );
      this.pgVectorCache = (r.rows[0] as { has: boolean }).has;
    }
    return this.pgVectorCache;
  }

  constructor(
    private readonly pool: pg.Pool,
    private readonly embeddings: EmbeddingProvider,
    options: KnowledgeRetrieverOptions = {}
  ) {
    this.guard = options.guard ?? RetrievalGuard.forPool(pool);
  }

  async search(identity: IdentityContext, options: KnowledgeSearchOptions): Promise<KnowledgeSearchResult[]> {
    const limit = options.limit ?? 8;
    const queryVector = await this.embeddings.embed(options.query);
    // WP-MC8b (DA2): kandidatene valideres mot forespurt tenant + autoriserte rom FØR fusjon og begrensning (fremmede rader kan aldri ta plassen til egne eller telles med).
    const scope: RetrievalScope = { entry: "knowledge:KnowledgeRetriever.search", tenantId: identity.tenant_id, spaces: options.spaces, actorPersonId: identity.person_id, sessionId: identity.session_id };
    // WP-SECFIX19: utenfor eierens kanaler en egen vei (`searchOpen`); eierens kanaler kjører spørringene under.
    if (!channelShowsProtectedData(identity.channel)) return this.searchOpen(identity, options, scope, queryVector);

    return withMemoryTransaction(this.pool, identity.tenant_id, options.spaces, async (client) => {
      const fts = await client.query(
        `SELECT knowledge_document_id, tenant_id, memory_space_id, title, content, source_type, source_instance_id, external_id,
                canonical_uri, content_hash, version, last_synced_at, modified_at,
                ts_rank(fts, plainto_tsquery('norwegian', $1)) AS fts_rank
         FROM knowledge_documents
         WHERE deleted = false AND fts @@ plainto_tsquery('norwegian', $1)
         ORDER BY fts_rank DESC LIMIT 60`,
        [options.query]
      );

      const pgv = await this.usesPgVector(client);
      const simExpr = pgv ? "1 - (e.vec <=> ($1::text)::vector)" : "cosine_sim(e.embedding, $1::real[])";
      const vecArg = pgv ? JSON.stringify(queryVector) : queryVector;
      const vec = await client.query(
        `SELECT d.knowledge_document_id, d.tenant_id, d.memory_space_id, d.title, d.content, d.source_type, d.source_instance_id, d.external_id,
                d.canonical_uri, d.content_hash, d.version, d.last_synced_at, d.modified_at,
                ${simExpr} AS sim
         FROM knowledge_embeddings e
         JOIN knowledge_documents d ON d.knowledge_document_id = e.knowledge_document_id
         WHERE d.deleted = false AND e.model = $2 AND e.dim = $3${pgv ? " AND e.vec IS NOT NULL" : ""} AND ${simExpr} >= 0.4
         ORDER BY sim DESC LIMIT 60`,
        // D-396 (JARVIS-031): kun vektorer fra SAMME embedding-modell/dimensjon som spørringen - to ulike modeller har ikke sammenlignbare rom
        // (cosine mellom dem er meningsløst og, med pgvector, en dimensjonsfeil). Dokumenter embeddet med en annen modell finnes fortsatt via FTS.
        [vecArg, this.embeddings.model, this.embeddings.dim]
      );

      const byId = new Map<string, KnowledgeSearchResult & { fts_rank: number; sim: number }>();
      const upsert = (row: Record<string, unknown>, kind: "fts" | "vec") => {
        const id = row["knowledge_document_id"] as string;
        const entry = byId.get(id) ?? {
          knowledge_document_id: id,
          title: row["title"] as string,
          content: row["content"] as string,
          score: 0,
          fts_rank: 0,
          sim: 0,
          provenance: provenanceOf(row)
        };
        if (kind === "fts") entry.fts_rank = Number(row["fts_rank"]);
        else entry.sim = Number(row["sim"]);
        byId.set(id, entry);
      };
      for (const row of this.guard.admit(fts.rows as Array<Record<string, unknown>>, scope)) upsert(row, "fts");
      for (const row of this.guard.admit(vec.rows as Array<Record<string, unknown>>, scope)) upsert(row, "vec");

      const maxFts = Math.max(0.001, ...[...byId.values()].map((e) => e.fts_rank));
      for (const entry of byId.values()) {
        // Enkel fusion: 0.5 FTS + 0.5 vektor (§8 - "ryddig hybrid ranking",
        // ingen ferskhetsvekting ennå - dokumentferskhet er allerede i
        // provenance for klienten å selv vurdere, §6).
        entry.score = 0.5 * (entry.fts_rank / maxFts) + 0.5 * entry.sim;
      }
      return [...byId.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((entry) => ({
          knowledge_document_id: entry.knowledge_document_id,
          title: entry.title,
          content: entry.content,
          score: entry.score,
          provenance: entry.provenance
        }));
    });
  }

  /** WP-SECFIX19: `search()` utenfor eierens kanaler. Kandidatene hentes uten innhold, og dokumentene avgjøres i rangrekkefølge (`openReader`); samme fusjon og rekkefølge som `search()`. */
  private async searchOpen(identity: IdentityContext, options: KnowledgeSearchOptions, scope: RetrievalScope, queryVector: number[]): Promise<KnowledgeSearchResult[]> {
    const limit = options.limit ?? 8;
    const candidateLimit = CANDIDATE_LIMIT * RESTRICTED_CANDIDATE_FACTOR;

    return withMemoryTransaction(this.pool, identity.tenant_id, options.spaces, async (client) => {
      const fts = await client.query(
        `SELECT knowledge_document_id, tenant_id, memory_space_id, ts_rank(fts, plainto_tsquery('norwegian', $1)) AS fts_rank${sizeColumn("")}
           FROM knowledge_documents
          WHERE deleted = false AND fts @@ plainto_tsquery('norwegian', $1)${restrictedFilter("")}
          ORDER BY fts_rank DESC, knowledge_document_id LIMIT ${candidateLimit}`,
        [options.query]
      );
      const pgv = await this.usesPgVector(client);
      const simExpr = pgv ? "1 - (e.vec <=> ($1::text)::vector)" : "cosine_sim(e.embedding, $1::real[])";
      const vecArg = pgv ? JSON.stringify(queryVector) : queryVector;
      const vec = await client.query(
        `SELECT d.knowledge_document_id, d.tenant_id, d.memory_space_id, ${simExpr} AS sim${sizeColumn("d.")}
           FROM knowledge_embeddings e
           JOIN knowledge_documents d ON d.knowledge_document_id = e.knowledge_document_id
          WHERE d.deleted = false AND e.model = $2 AND e.dim = $3${pgv ? " AND e.vec IS NOT NULL" : ""} AND ${simExpr} >= 0.4${restrictedFilter("d.")}
          ORDER BY sim DESC, d.knowledge_document_id LIMIT ${candidateLimit}`,
        [vecArg, this.embeddings.model, this.embeddings.dim]
      );

      const ftsRows = this.guard.admit(fts.rows as Array<{ knowledge_document_id: string; fts_rank: number | string; bytes: number }>, scope);
      const vecRows = this.guard.admit(vec.rows as Array<{ knowledge_document_id: string; sim: number | string; bytes: number }>, scope);
      const scores = new Map<string, { fts: number; sim: number }>();
      const sizes = new Map<string, number>();
      for (const row of ftsRows) scores.set(row.knowledge_document_id, { fts: Number(row.fts_rank), sim: 0 });
      for (const row of vecRows) scores.set(row.knowledge_document_id, { fts: scores.get(row.knowledge_document_id)?.fts ?? 0, sim: Number(row.sim) });
      for (const row of [...ftsRows, ...vecRows]) sizes.set(row.knowledge_document_id, row.bytes);

      const open = this.openReader(client, scope, sizes);
      let bestOpen = 0;
      for (const row of ftsRows) {
        if (await open(row.knowledge_document_id)) {
          bestOpen = Number(row.fts_rank);
          break;
        }
      }
      const maxFts = Math.max(0.001, bestOpen);
      const ordered = [...scores].map(([id, e]) => ({ id, score: 0.5 * (e.fts / maxFts) + 0.5 * e.sim })).sort((a, b) => b.score - a.score);

      const results: KnowledgeSearchResult[] = [];
      for (const { id, score } of ordered) {
        if (results.length >= limit) break;
        const found = await open(id);
        if (found) results.push({ knowledge_document_id: id, title: found.row["title"] as string, content: found.row["content"] as string, score, provenance: provenanceOf(found.row) });
      }
      return results;
    });
  }

  /**
   * WP-D1 (UA-2, JARVIS-060): det NORMALISERTE søket chatten bruker (`knowledge.search`). Samme hybride rangering som `search()` (0,5 fulltekst + 0,5 vektor,
   * kun vektorer fra SAMME embedding-modell), men:
   *  - fulltekst som ELLER over innholdsordene (`queryTerms`/`orTsQuery`, som minnesøket) - et naturlig spørsmål («hva står det i kontrakten om oppsigelse») har ord
   *    dokumentet ikke har, og OG-semantikken i `plainto_tsquery` ville drept treffet;
   *  - rangeringen skjer først på id-er; kun de `limit` beste leses med innhold (ingen full tekst for 120 kandidater). Utenfor eierens kanaler leses dokumenter nedover rangeringen til `limit` kan vises;
   *  - hvert treff får et nøytralisert, avkortet utdrag og STRUKTURERTE merker (`sensitivity`, `memory_space`, `trust_level`) som skyskjermen kan stole på.
   * Tenant/space-isolasjonen er den samme som i `search()`: `withMemoryTransaction` setter RLS-konteksten, så ingenting utenfor `spaces` er synlig.
   * Slettede (tombstonede) dokumenter filtreres alltid bort.
   */
  async searchHits(identity: IdentityContext, options: KnowledgeHitSearchOptions): Promise<KnowledgeHit[]> {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 5), 1), MAX_HITS);
    const query = options.query.trim().slice(0, 500);
    const terms = queryTerms(query);
    if (query.length === 0) return [];
    const tsQuery = orTsQuery(terms);
    const sourceTypes = options.source_kinds && options.source_kinds.length > 0 ? options.source_kinds.map(sourceTypeOf) : undefined;
    const queryVector = await this.embeddings.embed(query);
    // WP-MC8b (DA2): kandidater (fulltekst/vektor/entitetsfilter) og detaljradene valideres mot forespurt tenant + autoriserte rom FØR rangering, begrensning og retur.
    const scope: RetrievalScope = { entry: "knowledge:KnowledgeRetriever.searchHits", tenantId: identity.tenant_id, spaces: options.spaces, actorPersonId: identity.person_id, sessionId: identity.session_id };

    // WP-SECFIX19: utenfor eierens kanaler leses et større kandidatvindu (uten innhold), lik rang ordnes på id, og dokumentene avgjøres først når rangeringen kommer til dem. Eierens kanaler har uendrede spørringer.
    const restricted = !channelShowsProtectedData(identity.channel);
    const candidateLimit = restricted ? CANDIDATE_LIMIT * RESTRICTED_CANDIDATE_FACTOR : CANDIDATE_LIMIT;

    return withMemoryTransaction(this.pool, identity.tenant_id, options.spaces, async (client) => {
      const scores = new Map<string, { fts: number; sim: number }>();
      const sizes = new Map<string, number>();

      // Entitetsfilter: kandidatene er de lenkede (ikke-slettede) dokumentene. Kildetype-filteret gjelder også dem.
      let mentionCounts: Map<string, number> | undefined;
      let mentionIds: string[] | undefined;
      if (options.mentions !== undefined) {
        const linked = await documentsMentioning(client, identity.tenant_id, options.spaces, mentionTargets(options.mentions), this.guard);
        if (linked.length === 0) return [];
        const allowed = await client.query(
          `SELECT knowledge_document_id, tenant_id, memory_space_id${restricted ? sizeColumn("") : ""} FROM knowledge_documents WHERE deleted = false AND knowledge_document_id = ANY($1::text[])${sourceTypes ? " AND source_type = ANY($2::text[])" : ""}${restricted ? restrictedFilter("") : ""}`,
          sourceTypes ? [linked.map((d) => d.knowledge_document_id), sourceTypes] : [linked.map((d) => d.knowledge_document_id)]
        );
        const allowedRows = this.guard.admit(allowed.rows as Array<{ knowledge_document_id: string; bytes?: number }>, { ...scope, entry: "knowledge:KnowledgeRetriever.searchHits#mentions" });
        for (const row of allowedRows) if (row.bytes !== undefined) sizes.set(row.knowledge_document_id, row.bytes);
        const allowedIds = new Set(allowedRows.map((r) => r.knowledge_document_id));
        mentionIds = [...allowedIds];
        if (mentionIds.length === 0) return [];
        mentionCounts = new Map(linked.filter((d) => allowedIds.has(d.knowledge_document_id)).map((d) => [d.knowledge_document_id, d.mention_count]));
      }

      // Felles tilleggsfiltre (kildetype og entitetsfilter) med løpende parameternummer etter de faste parameterne.
      const filters = (typeColumn: string, idColumn: string, firstFree: number): { sql: string; params: unknown[] } => {
        const params: unknown[] = [];
        let sql = "";
        if (sourceTypes) {
          params.push(sourceTypes);
          sql += ` AND ${typeColumn} = ANY($${firstFree + params.length - 1}::text[])`;
        }
        if (mentionIds) {
          params.push(mentionIds);
          sql += ` AND ${idColumn} = ANY($${firstFree + params.length - 1}::text[])`;
        }
        return { sql, params };
      };

      let ftsRows: Array<{ knowledge_document_id: string; fts_rank: number | string; bytes?: number }> = [];
      if (tsQuery !== "") {
        const f = filters("source_type", "knowledge_document_id", 2);
        const fts = await client.query(
          `SELECT knowledge_document_id, tenant_id, memory_space_id, ts_rank_cd(fts, to_tsquery('norwegian', $1)) AS fts_rank${restricted ? sizeColumn("") : ""}
             FROM knowledge_documents
            WHERE deleted = false AND fts @@ to_tsquery('norwegian', $1)${f.sql}${restricted ? restrictedFilter("") : ""}
            ORDER BY fts_rank DESC${restricted ? ", knowledge_document_id" : ""} LIMIT ${candidateLimit}`,
          [tsQuery, ...f.params]
        );
        ftsRows = this.guard.admit(fts.rows as typeof ftsRows, { ...scope, entry: "knowledge:KnowledgeRetriever.searchHits#fts" });
      }

      const pgv = await this.usesPgVector(client);
      const simExpr = pgv ? "1 - (e.vec <=> ($1::text)::vector)" : "cosine_sim(e.embedding, $1::real[])";
      const vecArg = pgv ? JSON.stringify(queryVector) : queryVector;
      const vf = filters("d.source_type", "d.knowledge_document_id", 4);
      const vec = await client.query(
        `SELECT d.knowledge_document_id, d.tenant_id, d.memory_space_id, ${simExpr} AS sim${restricted ? sizeColumn("d.") : ""}
           FROM knowledge_embeddings e
           JOIN knowledge_documents d ON d.knowledge_document_id = e.knowledge_document_id
          WHERE d.deleted = false AND e.model = $2 AND e.dim = $3${pgv ? " AND e.vec IS NOT NULL" : ""} AND ${simExpr} >= 0.4${vf.sql}${restricted ? restrictedFilter("d.") : ""}
          ORDER BY sim DESC${restricted ? ", d.knowledge_document_id" : ""} LIMIT ${candidateLimit}`,
        // D-396 (JARVIS-031): kun vektorer fra SAMME embedding-modell/dimensjon som spørringen.
        [vecArg, this.embeddings.model, this.embeddings.dim, ...vf.params]
      );
      const vecRows = this.guard.admit(vec.rows as Array<{ knowledge_document_id: string; sim: number | string; bytes?: number }>, { ...scope, entry: "knowledge:KnowledgeRetriever.searchHits#vector" });
      if (restricted) for (const row of [...ftsRows, ...vecRows]) sizes.set(row.knowledge_document_id, row.bytes as number);
      for (const id of mentionIds ?? []) scores.set(id, { fts: 0, sim: 0 });
      for (const row of ftsRows) {
        const entry = scores.get(row.knowledge_document_id) ?? { fts: 0, sim: 0 };
        entry.fts = Number(row.fts_rank);
        scores.set(row.knowledge_document_id, entry);
      }
      for (const row of vecRows) {
        const entry = scores.get(row.knowledge_document_id) ?? { fts: 0, sim: 0 };
        entry.sim = Number(row.sim);
        scores.set(row.knowledge_document_id, entry);
      }
      if (scores.size === 0) return [];

      // WP-SECFIX19: utenfor eierens kanaler avgjøres dokumentene i rangrekkefølge (`openReader`). Normaliseringen settes da av den beste ÅPNE fulltekstraden (radene er sortert), og poengene regnes av hele
      // kandidatvinduet: de åpne treffene avhenger dermed ikke av hvilke skjulte som finnes, og poengene (som modellen ser) røper ikke at noe skjult traff.
      const open = restricted ? this.openReader(client, { ...scope, entry: "knowledge:KnowledgeRetriever.searchHits#open" }, sizes) : undefined;
      let bestOpen = 0;
      if (open) {
        for (const row of ftsRows) {
          if (await open(row.knowledge_document_id)) {
            bestOpen = Number(row.fts_rank);
            break;
          }
        }
      }
      const maxFts = Math.max(0.001, ...(open ? [bestOpen] : [...scores.values()].map((e) => e.fts)));
      const ordered = [...scores.entries()]
        .map(([id, e]) => ({ id, score: 0.5 * (e.fts / maxFts) + 0.5 * e.sim }))
        .sort((a, b) => b.score - a.score || (mentionCounts?.get(b.id) ?? 0) - (mentionCounts?.get(a.id) ?? 0) || a.id.localeCompare(b.id));

      const hits: KnowledgeHit[] = [];
      if (open) {
        // De `limit` første som kan vises, nedover rangeringen; resten av den leses aldri.
        for (const { id, score } of ordered) {
          if (hits.length === limit) break;
          const found = await open(id);
          if (found) hits.push(this.toHit(found.row, score, terms, found.decision));
        }
      } else {
        const ranked = ordered.slice(0, limit);
        const details = await client.query(
          `SELECT knowledge_document_id, tenant_id, memory_space_id, source_type, title, content, canonical_uri, modified_at, last_synced_at, sensitivity, trust_level
             FROM knowledge_documents WHERE deleted = false AND knowledge_document_id = ANY($1::text[])`,
          [ranked.map((r) => r.id)]
        );
        const byId = new Map(this.guard.admit(details.rows as Array<Record<string, unknown>>, { ...scope, entry: "knowledge:KnowledgeRetriever.searchHits#details" }).map((row) => [row["knowledge_document_id"] as string, row]));
        for (const { id, score } of ranked) {
          const row = byId.get(id);
          if (row) hits.push(this.toHit(row, score, terms));
        }
      }
      // Entitetsgrafen: hvilke entiteter hvert treff nevner (tom når grafen er av/ikke bygget for dokumentet).
      const entities = await loadEntitiesForDocuments(client, identity.tenant_id, options.spaces, hits.map((h) => h.document_id), this.guard);
      for (const hit of hits) {
        const all = entities.get(hit.document_id) ?? [];
        // WP-SECFIX19: beskyttede entitetsnavn (f.eks. et helseemne) vises heller ikke utenfor eierens kanaler.
        const list = restricted ? all.filter((e) => !knowledgeIsProtected(hit.memory_space, "normal", [e.name])) : all;
        if (list.length > 0) hit.entities = list;
      }
      return hits;
    });
  }

  /**
   * WP-SECFIX19: leser og avgjør ETT dokument om gangen, i den rekkefølgen søket ber om dem, innenfor søkets klassifiseringstak (`ClassificationBudget`). `undefined` betyr at dokumentet ikke kan vises utenfor
   * eierens kanaler: beskyttet, borte eller ikke klassifisert innen taket (fail-closed). Raden som klassifiseres er raden som leveres. Hver lesing venter på databasen, så hendelsesløkken slipper til mellom dem.
   */
  private openReader(client: pg.PoolClient, scope: RetrievalScope, sizes: ReadonlyMap<string, number>): (id: string) => Promise<OpenDocument | undefined> {
    const budget = new ClassificationBudget();
    const known = new Map<string, OpenDocument | undefined>();
    return async (id) => {
      if (known.has(id)) return known.get(id);
      let found: OpenDocument | undefined;
      if (budget.take(sizes.get(id) ?? Number.POSITIVE_INFINITY)) {
        const result = await client.query(
          "SELECT knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, title, content, canonical_uri, content_hash, version, last_synced_at, modified_at, sensitivity, trust_level FROM knowledge_documents WHERE deleted = false AND knowledge_document_id = $1",
          [id]
        );
        const row = this.guard.admit(result.rows as Array<Record<string, unknown>>, scope)[0];
        const decision = row && openDocumentSensitivity({ space: String(row["memory_space_id"]), stored: row["sensitivity"], title: row["title"], content: row["content"], uri: row["canonical_uri"] });
        if (row && decision) found = { row, decision };
      }
      known.set(id, found);
      return found;
    };
  }

  private toHit(row: Record<string, unknown>, score: number, terms: readonly string[], decided?: KnowledgeSensitivityDecision): KnowledgeHit {
    const space = row["memory_space_id"] as MemorySpace;
    const title = String(row["title"] ?? "");
    const content = String(row["content"] ?? "");
    // Strengeste av det LAGREDE merket (kildens gulv + klassifiseringen ved synk; en rad uten gyldig merke regnes som `sensitive`, aldri `normal`) og klassifiseringen av tittel + HELE innholdet NÅ
    // (ordforrådet vokser; en rad lagret før en utvidelse slipper ikke forbi). Eierens `default_sensitivity: "special"` på en kilde gjelder dermed også ved levering til en skymodell, og en eksplisitt
    // `normal` (offentlig dokumentasjon) vises som `normal` så lenge teksten ikke løfter den.
    const stored = parseKnowledgeSensitivity(row["sensitivity"]) ?? "sensitive";
    // Utenfor eierens kanaler er dokumentet alt klassifisert med samme tekst og gulv (`openDocumentSensitivity`); det regnes ikke en gang til.
    const decision = decided ?? classifyKnowledgeSensitivity({ memory_space: space, texts: [title, content], floor: stored });
    const toIso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : value === null || value === undefined ? null : String(value));
    return {
      document_id: String(row["knowledge_document_id"]),
      source_kind: sourceKindOf(String(row["source_type"])),
      title: truncateText(neutralizeUntrustedText(title), TITLE_MAX_CHARS),
      snippet: extractSnippet(content, terms),
      uri: truncateText(neutralizeUntrustedText(String(row["canonical_uri"] ?? "")), URI_MAX_CHARS),
      memory_space: space,
      sensitivity: decision.sensitivity,
      // Tillit: kildens lagrede nivå (`internal` kun når eieren selv har satt det på kilden); ukjent/manglende er `untrusted`.
      trust_level: parseKnowledgeTrustLevel(row["trust_level"]) ?? "untrusted",
      score: Math.round(score * 1000) / 1000,
      observed_at: toIso(row["last_synced_at"]) ?? new Date(0).toISOString(),
      modified_at: toIso(row["modified_at"])
    };
  }
}
