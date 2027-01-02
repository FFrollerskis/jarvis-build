import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { OWNER_STEP_UP_CHANNELS, channelShowsProtectedData, type IdentityContext, type MemorySpace, type TrustLevel } from "@jarvis/contracts";
import { ErasedDuringWriteError, assertOrgDirectWrite, containsSecret, enterErasureFence, readErasureMark, redactForLog, withTenantTransaction, writeAudit, type ErasureMark } from "@jarvis/core";
import type { PolicyGateway } from "@jarvis/policy";
import { classifyContentSensitivity } from "@jarvis/model-gateway";
import { assertLocalEmbedding, type EmbeddingProvider } from "./embedding.ts";
import { normalizeKeywords, type ExistingMemoryHint, type ExtractionAdapter, type ExtractionContext, type MemoryCandidate, type MemoryType } from "./extraction.ts";
import { withMemoryTransaction } from "./spaces.ts";
import { compileMemoryProfile } from "./profile.ts";
import { ownerSupport } from "./owner-support.ts";
import { orTsQuery, queryTerms } from "./query-terms.ts";
import { excludedFromSummaries } from "./resensitize-sweep.ts";
import { hasPgVector, similaritySql, upsertVector, vectorArg } from "./vectors.ts";
import { linkCoMentionedEntities, linkContradiction, linkRelatedItems } from "./memory-links.ts";

/** Valg fra prosessen som bygger skriveren (aldri lest fra miljøet i modulen). */
export interface MemoryWriterOptions {
  /** WP-WIRE1b: skriv minnegrafen (`memory_links`, `relations`) i samme transaksjon som minnet (`memory-links.ts`). AV som standard. */
  links?: boolean;
}

export interface SourceRef {
  kind: "conversation" | "document" | "tool" | "manual";
  ref: string;
  trust: TrustLevel;
}

export type ApplyOutcome =
  | { op: "ADD"; memory_item_id: string; status: "active" | "quarantined" }
  | { op: "UPDATE"; memory_item_id: string; version: number; conflict: boolean }
  | { op: "QUARANTINED_CONFLICT"; memory_item_id: string; conflicts_with: string }
  | { op: "NOOP"; memory_item_id: string; reason?: "previously_rejected" }
  /** WP-SECFIX5: forslaget ble ikke lagret fordi forslagskøen er full (revisjonsrad uten innhold), eller fordi en sletting ble fullført mens det ble skrevet. Det finnes ingen rad, så `memory_item_id` er tom. */
  | { op: "DROPPED"; memory_item_id: ""; reason: "proposal_queue_full" | "erasure_completed" }
  | { op: "INVALIDATE"; memory_item_id: string }
  /** «Glem» uten egen rad i et delt rom: en annen persons aktive faktum om emnet er merket som omstridt (aldri ugyldiggjort herfra). `memory_item_id` er den raden. */
  | { op: "CONFLICT_FLAGGED"; memory_item_id: string };

interface ItemRow {
  memory_item_id: string;
  content: string;
  subject: string;
  version: number;
  valid_from: Date;
  trust_level: TrustLevel;
  status: string;
  sensitivity: ItemSensitivity;
  source_id: string;
}

/**
 * Memory Writer (MEMORY_ARCHITECTURE §6): kontrollert skrivepunkt.
 * - untrusted kilde => karantene, aldri direkte autoritet (akseptanse 3)
 * - untrusted kan aldri overskrive trusted/internal innhold
 * - endringer versjoneres (motstrid markeres, skjules aldri)
 * - all skriving auditeres i samme transaksjon
 */
/**
 * D-386 (lukker D-376-gapet «sensitivitet fastsettes FØR lagring», MEMORY_ARCHITECTURE §6.6): sensitivitet per item
 * avgjøres av INNHOLDET, ikke bare rommet. Helse-/finans-/hemmelighetssignaler (samme deterministiske klassifisering
 * som ruteren bruker) ⇒ `special` uansett space, så faktumet senere kun går til lokal modell (D-384-regelen). Et
 * privat-/forretningssignal ⇒ `sensitive`. Helse-rommet er alltid `special`.
 */
export type ItemSensitivity = "normal" | "sensitive" | "special";

const ITEM_SENSITIVITY_RANK: Readonly<Record<ItemSensitivity, number>> = { normal: 0, sensitive: 1, special: 2 };

/**
 * D-449 (Q-50, gjennomgang nr. 2): en oppdatering regnet tidligere IKKE om `sensitivity` - helsetekst inn i et element merket `normal` ble stående som `normal` (og gamle versjoner med helsetekst
 * likeså). Nå er sensitiviteten det strengeste av den gamle og den nye tekstens, og senkes aldri av en harmløs senere tekst (en gammel versjon ligger fortsatt i `memory_versions`).
 */
export function stricterItemSensitivity(a: ItemSensitivity, b: ItemSensitivity): ItemSensitivity {
  return ITEM_SENSITIVITY_RANK[a] >= ITEM_SENSITIVITY_RANK[b] ? a : b;
}

export function itemSensitivity(space: MemorySpace, candidate: Pick<MemoryCandidate, "subject" | "content">): ItemSensitivity {
  if (space === "health") return "special";
  const level = classifyContentSensitivity({ texts: [`${candidate.subject} ${candidate.content}`] }).sensitivity;
  if (level === "SECRET_RESTRICTED") return "special";
  if (level === "PRIVATE" || level === "BUSINESS_CONFIDENTIAL") return "sensitive";
  return "normal";
}

/**
 * Gulvet for en kandidat: det betrodd kode har satt (`sensitivity_floor`) og nivået til emnet uttrekket byttet ut (`original_subject`). Et element lagres aldri lavere
 * enn dette, selv om den lagrede teksten alene ville gitt et lavere nivå - et nytt emne eller en ny tekst senker altså aldri følsomheten (D-378).
 */
function candidateFloor(space: MemorySpace, candidate: MemoryCandidate): ItemSensitivity {
  const replaced = candidate.original_subject === undefined ? "normal" : itemSensitivity(space, { subject: candidate.original_subject, content: candidate.content });
  return stricterItemSensitivity(candidate.sensitivity_floor ?? "normal", replaced);
}

/** D-386: viktighet når uttrekket ikke oppgir en (forpliktelser/beslutninger høyt, hendelser lavt). */
export const DEFAULT_IMPORTANCE: Readonly<Record<MemoryType, number>> = {
  commitment: 8, decision: 8, relation: 7, preference: 7, project: 6, semantic: 5, operational: 5, procedure: 5, episodic: 3
};

/** D-386 (§6.8): en betrodd kandidat under denne konfidensen blir KARANTENE (eieren godkjenner i dashbordet), aldri aktivt minne. */
export const CONFIDENCE_MIN_ACTIVE = 0.5;

/** WP-SECFIX5 (P4b): kilde-ref-suffikset for kandidater som ikke kunne spores til eierens ord (karantene-forslag). */
export const QUARANTINE_REF_SUFFIX = ":quarantine";

/** Rom flere personer i samme tenant deler: der er et faktum felles, så en annen persons motstridende utsagn merkes på radene til begge. De andre rommene (personlig, helse, gjest) merker aldri andres rader. */
const SHARED_ROOMS: ReadonlySet<MemorySpace> = new Set<MemorySpace>(["business", "project", "shared", "home"]);
/** Suffikset en person får når en annen alt eier emnet (se `ownSubject`). */
const PERSON_SUFFIX = /#person-[0-9a-f]{12}$/;
/** Alle suffikser skriveren henger på et emne (person og forslag): grunnemnet er det personene deler. */
const SUBJECT_SUFFIXES = /(?:#person-[0-9a-f]{12}|#quarantined-[0-9a-f]{8})+$/;
/** Flest arkiverte (konsoliderte) egne fakta uttrekket får se når ytringen nevner dem. */
const ARCHIVED_HINT_LIMIT = 6;
/** Arkivsøket bruker alle innholdsordene i ytringen, ikke bare søkets første få (taket er satt godt over en lang tale-ytring). */
const ARCHIVE_TERM_LIMIT = 500;

const TRIVIAL_WORD = /^(hei+|hallo|heisann|hey|yo|takk|tusen|skal|du|ha|ok+|okei|okay|ja|nei|jepp|nope|greit|flott|bra|supert|perfekt|fint|hade|det|god|natt|morgen|morn|stopp|avbryt|hm+|æh+|eh+|mm+|ja+|nei+|jo)$/iu;

/**
 * D-386 (JARVIS-067): ytringer uten informasjonsverdi (hilsen/bekreftelse/for kort) skal ALDRI koste et LLM-uttrekk eller en
 * hint-spørring. Deterministisk, konservativ liste - heller ett unødvendig uttrekk for en tvilsom setning enn et tapt faktum.
 */
export function isTrivialUtterance(text: string): boolean {
  const t = text.trim();
  if (t.length < 8) return true;
  const words = t.toLowerCase().split(/[\s!.?,;:]+/u).filter((w) => w.length > 0);
  return words.length <= 4 && words.every((w) => TRIVIAL_WORD.test(w));
}

function contentHash(text: string): string {
  return createHash("sha256").update(text.normalize("NFKC").trim().toLowerCase()).digest("hex").slice(0, 32);
}

const PROPOSAL_MAX_SUBJECT = 120;
/** WP-SECFIX5: flest ÅPNE (karantene-)forslag per tenant og minneområde. Over taket droppes nye kandidater (det eieren selv sier, aktivt og betrodd, rammes ikke). Konstant, ikke miljøvariabel. */
export const MAX_OPEN_PROPOSALS = 100;
/** Så mange forslag vises om gangen i listen. */
const PROPOSALS_SHOWN = 50;
/** Kildeslag som havner i eierens forslagsliste (og dermed teller mot taket). */
const PROPOSAL_SOURCE_KINDS: ReadonlyArray<SourceRef["kind"]> = ["tool", "conversation"];
/** Sammenligningsform for «samme innhold»: Unicode-normalisert, uten store bokstaver og overflødig luft. */
const normalized = (text: string): string => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
/** WP-SECFIX5b: advisory-lås per (tenant, område, økt). Den serialiserer «lagre episoden» og «hev episoden til faktumets nivå», så den av de to som kommer sist alltid ser den andre. */
const EPISODE_FLOOR_LOCK_SEED = 7340467;
const PROPOSAL_MAX_CONTENT = 1000;
const PROPOSAL_TYPES: readonly MemoryType[] = [
  "semantic", "episodic", "preference", "procedure", "relation", "project", "operational", "decision", "commitment"
];

export class MemoryWriter {
  constructor(
    private readonly pool: pg.Pool,
    private readonly embeddings: EmbeddingProvider,
    private readonly extractor: ExtractionAdapter,
    private readonly policy: PolicyGateway,
    private readonly options: MemoryWriterOptions = {}
  ) {
    assertLocalEmbedding(embeddings);
  }

  /**
   * Registrer kilde + (D-386) lagre eierens VERBATIM ytring som episode + trekk ut kandidater + anvend dem.
   * - Trivielle ytringer (hilsen/bekreftelse) hopper over alt (JARVIS-067).
   * - Episoden er lag 1 for samtale: søkbar verbatim («struktur skal utfylle verbatim tekst, ikke erstatte den»), og hvert
   *   uttrukket faktum peker tilbake på den (`evidence_episode_id`). Kun betrodde samtalekilder - innlimt/ubetrodd tekst er
   *   ikke eierens egne ord og lagres ikke verbatim.
   * - Hver kandidat anvendes ISOLERT: en feil (f.eks. UNIQUE-race når to meldinger lærer samme emne samtidig) mister aldri
   *   resten av kandidatene; en race prøves én gang til (raden finnes nå → oppdateringsgrenen).
   * - `op: "INVALIDATE"` (eieren sier at noe ikke lenger gjelder) invaliderer det eksisterende minnet - aldri sletting.
   */
  async ingestText(
    identity: IdentityContext,
    source: SourceRef,
    text: string,
    opts: { recent_turns?: ExtractionContext["recent_turns"]; channel?: string; min_sensitivity?: ExtractionContext["min_sensitivity"]; restricted_context?: true; sensitivity_floor?: ItemSensitivity; erasure_mark?: ErasureMark } = {}
  ): Promise<ApplyOutcome[]> {
    // Del 3 (JARVIS-013): tekst med en kjent hemmelighet lagres ALDRI i minnet (kallere redigerer først; dette er siste forsvar).
    if (containsSecret(text)) return [];
    if (isTrivialUtterance(text)) return [];
    // WP-MC9 del d: en organisasjon uten skrivetilgang får ikke nytt minne (tilbaketrekking og avvisning er ikke berørt).
    await assertOrgDirectWrite(identity.tenant_id, "memory");
    const observedAt = new Date().toISOString();
    const space = identity.memory_space_id as MemorySpace;
    // Merket tas FØR noe leses (eller gis av kalleren, tatt da turen startet): en sletting som fullføres etterpå gjør at verken ytringen eller fakta fra den lagres.
    const mark = opts.erasure_mark ?? (await this.erasureMark(identity));
    // WP-SECFIX15: en begrenset tur (`sensitivity_floor`, satt av betrodd kode) lagrer aldri episoden eller faktaene lavere enn gulvet.
    let episodeId: string | undefined;
    try {
      episodeId = source.kind === "conversation" && source.trust !== "untrusted"
        ? await this.persistEpisode(identity, space, text, source.trust, observedAt, opts.channel ?? identity.channel, opts.sensitivity_floor, mark)
        : undefined;
    } catch (err) {
      if (err instanceof ErasedDuringWriteError) return [];
      throw err;
    }
    // D-373: kun BETRODDE kilder får se eksisterende minner (ubetrodd innhold skal aldri trekke ut/avsløre autoritativt minne).
    const hints = source.trust === "untrusted" ? [] : await this.relatedHints(identity, text);
    const candidates = await this.extractor.extract(text, identity, source.trust, hints, {
      observed_at: observedAt,
      ...(opts.recent_turns ? { recent_turns: opts.recent_turns } : {}),
      ...(opts.min_sensitivity ? { min_sensitivity: opts.min_sensitivity } : {}),
      ...(opts.restricted_context === true ? { restricted_context: true as const } : {})
    });
    const outcomes: ApplyOutcome[] = [];
    for (const extracted of candidates) {
      const candidate = opts.sensitivity_floor ? { ...extracted, sensitivity_floor: stricterItemSensitivity(extracted.sensitivity_floor ?? "normal", opts.sensitivity_floor) } : extracted;
      // WP-SECFIX5 (F3-2, P4b): en kandidat uttrekket ikke kunne spore til eierens egne ord (`quarantine_reason`) lagres ALDRI som betrodd, aktivt minne: den går
      // via en egen UBETRODD kilde (egen `ref`, så kilderaden ikke arver tilliten til den betrodde samtalekilden) og havner dermed i karantene som forslag eieren
      // kan godkjenne. Uten bevis-lenke til eierens episode (den dekker ikke kandidaten).
      const flagged = candidate.quarantine_reason !== undefined && source.trust !== "untrusted";
      const applySource: SourceRef = flagged ? { ...source, ref: `${source.ref}${QUARANTINE_REF_SUFFIX}`, trust: "untrusted" } : source;
      // WP-SECFIX5b: ytringens episode (også for en kandidat i karantene, uten bevis-lenke) får minst faktumets følsomhetsnivå.
      const utterance = episodeId ? { utteranceEpisodeId: episodeId } : {};
      const meta = {
        ...(flagged
          ? { observedAt, ...utterance, reason: candidate.quarantine_reason as string }
          : { observedAt, ...utterance, ...(episodeId ? { evidenceEpisodeId: episodeId } : {}) }),
        // WP-SECFIX27: uttrekkets gulv for en begrenset KONTEKST gjelder nye rader; en ordrett gjentakelse av et minne hever ikke raden av det. Turens eget gulv (`sensitivity_floor`) gjør det fortsatt.
        ...(opts.restricted_context === true && opts.sensitivity_floor === undefined ? { repeatKeepsLevel: true as const } : {})
      };
      try {
        if (candidate.op === "INVALIDATE") {
          if (source.trust !== "untrusted") {
            const out = await this.invalidateBySubject(identity, space, candidate.type, candidate.subject, "owner_negation", { ...utterance, erasureMark: mark });
            if (out) outcomes.push(out);
          }
          continue;
        }
        outcomes.push(await this.apply(identity, applySource, candidate, { ...meta, erasureMark: mark }));
      } catch (err) {
        let failure: unknown = err;
        if ((err as { code?: string }).code === "23505") {
          // Subjekt-race: en annen melding lærte samme (type, subject) mellom oppslaget og INSERT - raden finnes nå, så en ny
          // runde går deterministisk i oppdateringsgrenen i stedet for å miste kandidaten.
          try {
            outcomes.push(await this.apply(identity, applySource, candidate, { ...meta, erasureMark: mark }));
            continue;
          } catch (retryErr) {
            failure = retryErr;
          }
        }
        // En sletting ble fullført mens uttrekket kjørte: resten av kandidatene lagres heller ikke.
        if (failure instanceof ErasedDuringWriteError) break;
        console.error(JSON.stringify({ msg: "memory_candidate_apply_failed", subject: candidate.subject, type: candidate.type, error: (failure as Error).message.slice(0, 200) }));
      }
    }
    // D-386: profilen (alltid-tilstede blokk) rekompileres når et varig faktum ble lagt til/oppdatert/invalidert.
    if (outcomes.some((o) => o.op !== "NOOP" && o.op !== "DROPPED")) await this.recompileProfile(identity.tenant_id, space);
    return outcomes;
  }

  /** Merke for slettingene som gjelder denne personen (se `erasure-fence.ts`): tas FØR innholdet leses, og kontrolleres i skrivetransaksjonen. */
  async erasureMark(identity: IdentityContext): Promise<ErasureMark> {
    return withTenantTransaction(this.pool, identity.tenant_id, (client) => readErasureMark(client, identity.tenant_id, identity.person_id));
  }

  /** Billig og deterministisk; en feil her skal aldri velte selve lagringen (nattlig sveip tar det uansett). */
  private async recompileProfile(tenantId: string, space: MemorySpace): Promise<void> {
    try {
      await compileMemoryProfile(this.pool, tenantId, space);
    } catch (err) {
      console.error(JSON.stringify({ msg: "memory_profile_compile_failed", error: (err as Error).message.slice(0, 200) }));
    }
  }

  /** D-386: verbatim ytring som episode (dedupe per sesjon på innholdshash). Vektor skrives forsøksvis; feil velter ikke lagringen. */
  private async persistEpisode(identity: IdentityContext, space: MemorySpace, text: string, trust: TrustLevel, observedAt: string, channel: string, minimum: ItemSensitivity = "normal", mark?: ErasureMark): Promise<string> {
    const hash = contentHash(text);
    const sensitivity = stricterItemSensitivity(itemSensitivity(space, { subject: "", content: text }), minimum);
    const vector = await this.tryEmbed(text);
    return withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      await enterErasureFence(client, identity.tenant_id, mark);
      const existing = await client.query(
        "SELECT episode_id FROM memory_episodes WHERE tenant_id = $1 AND space = $2 AND session_id = $3 AND content_hash = $4",
        [identity.tenant_id, space, identity.session_id, hash]
      );
      const found = (existing.rows[0] as { episode_id: string } | undefined)?.episode_id;
      const id = found ?? `ep-${randomUUID()}`;
      if (!found) {
        await client.query(
          `INSERT INTO memory_episodes (episode_id, tenant_id, space, owner_person_id, session_id, channel, role, content, content_hash, observed_at, sensitivity, trust_level)
           VALUES ($1, $2, $3, $4, $5, $6, 'user', $7, $8, $9, $10, $11)`,
          [id, identity.tenant_id, space, identity.person_id, identity.session_id, channel, text, hash, observedAt, sensitivity, trust]
        );
        await this.writeVector(client, identity.tenant_id, space, "episode", id, vector);
        await writeAudit(client, identity, { type: "memory.episode", payload: { episode_id: id, sensitivity } });
      }
      // WP-SECFIX5b: et `memory.propose`-faktum i samme økt kan være skrevet FØR episoden (uttrekket kjører parallelt med modellturen); episoden får da nivået her.
      await this.lockEpisodeFloor(client, identity, space);
      const facts = (await client.query(
        `SELECT m.content, m.sensitivity FROM memory_items m JOIN memory_sources s ON s.source_id = m.source_id
          WHERE m.tenant_id = $1 AND m.space = $2 AND m.owner_person_id = $3 AND m.sensitivity <> 'normal' AND s.ref = ANY($4::text[])
          ORDER BY m.updated_at DESC LIMIT 50`,
        [identity.tenant_id, space, identity.person_id, [`memory.propose:${identity.session_id}`, `memory.propose.owner:${identity.session_id}`]]
      )).rows as Array<{ content: string; sensitivity: ItemSensitivity }>;
      const said = ownerSupport(text);
      const floor = facts.filter((f) => said.supports(f.content)).reduce<ItemSensitivity>((level, f) => stricterItemSensitivity(level, f.sensitivity), minimum);
      await this.raiseEpisodes(client, identity, space, [id], floor);
      return id;
    });
  }

  private async lockEpisodeFloor(client: pg.PoolClient, identity: IdentityContext, space: MemorySpace): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [`${identity.tenant_id}|${space}|${identity.session_id}`, EPISODE_FLOOR_LOCK_SEED]);
  }

  /** WP-SECFIX5b: hever (senker ALDRI) følsomheten på episodene til `level`, med revisjonsrad uten innhold. Ingen lesing: bare oppdatering. */
  private async raiseEpisodes(client: pg.PoolClient, identity: IdentityContext, space: MemorySpace, ids: string[], level: ItemSensitivity): Promise<void> {
    if (level === "normal" || ids.length === 0) return;
    const raised = await client.query(
      "UPDATE memory_episodes SET sensitivity = $2 WHERE episode_id = ANY($1::text[]) AND tenant_id = $3 AND space = $4 AND sensitivity <> 'special' AND sensitivity <> $2",
      [ids, level, identity.tenant_id, space]
    );
    if ((raised.rowCount ?? 0) > 0) await writeAudit(client, identity, { type: "memory.episode_floor", payload: { episode_ids: ids, sensitivity: level } });
  }

  /**
   * D-386: eierens negasjon («glem at …», «ikke lenger …») gjelder de egne minnene for (type, subject): hovedraden og godkjente forslag om samme emne (`#quarantined-`-søsken), som gjelder like mye.
   * De aktive ugyldiggjøres; de som alt er ugyldiggjort, får glemselen ført (`forgetWithoutActiveRow`). Null når det ikke finnes noe å gjøre.
   */
  async invalidateBySubject(identity: IdentityContext, space: MemorySpace, type: MemoryType, subject: string, reason: string, opts: { utteranceEpisodeId?: string; erasureMark?: ErasureMark } = {}): Promise<ApplyOutcome | null> {
    const current = await withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      const own = await this.ownSubject(client, identity, space, type, subject);
      return (await client.query(
        `SELECT memory_item_id FROM memory_items
          WHERE tenant_id = $1 AND space = $2 AND type = $3 AND owner_person_id = $5 AND status = 'active' AND (subject = $4 OR starts_with(subject, $4 || '#quarantined-'))
          ORDER BY subject = $4 DESC, created_at`,
        [identity.tenant_id, space, type, own, identity.person_id]
      )).rows as Array<{ memory_item_id: string }>;
    });
    // Før de aktive ugyldiggjøres, så bare radene som alt var det føres her. Andres rader merkes bare når personen ikke hadde noe gjeldende om emnet.
    const recorded = await this.forgetWithoutActiveRow(identity, space, type, subject, reason, { ...opts, flagOthers: current.length === 0 });
    const outcomes: ApplyOutcome[] = [];
    let archivedMeanwhile = false;
    for (const row of current) {
      try {
        outcomes.push(await this.invalidate(identity, space, row.memory_item_id, reason, opts));
      } catch (err) {
        if ((err as Error).message !== "memory_item_not_found") throw err;
        archivedMeanwhile = true;
      }
    }
    // En rad som ble arkivert etter oppslaget (av konsolideringen), er nå inaktiv: glemselen føres på den som på de andre inaktive radene.
    const late = archivedMeanwhile ? await this.forgetWithoutActiveRow(identity, space, type, subject, reason, { ...opts, flagOthers: false }) : null;
    return outcomes[0] ?? late ?? recorded;
  }

  /**
   * «Glem» på egne rader som ikke er aktive. Har personen rader om emnet (hovedraden eller forslag) som allerede er ugyldiggjort (f.eks. konsolidert inn i et dagssammendrag), revideres glemselen på hver av dem,
   * så en senere sletting av andre i samme sammendrag aldri reaktiverer dem. I et delt rom merkes andres aktive fakta om emnet som omstridt når `flagOthers` er satt - de ugyldiggjøres aldri herfra.
   * Begge deler er synlig utfall og revisjon, aldri et stille tomt svar.
   */
  private async forgetWithoutActiveRow(identity: IdentityContext, space: MemorySpace, type: MemoryType, subject: string, reason: string, opts: { utteranceEpisodeId?: string; erasureMark?: ErasureMark; flagOthers: boolean }): Promise<ApplyOutcome | null> {
    return withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      await enterErasureFence(client, identity.tenant_id, opts.erasureMark);
      await this.lockSharedSubject(client, identity.tenant_id, space, type, subject);
      const own = await this.ownSubject(client, identity, space, type, subject);
      const gone = (await client.query(
        `SELECT memory_item_id, sensitivity FROM memory_items
          WHERE tenant_id = $1 AND space = $2 AND type = $3 AND owner_person_id = $5 AND status = 'invalidated' AND (subject = $4 OR starts_with(subject, $4 || '#quarantined-'))
          ORDER BY subject = $4 DESC, created_at`,
        [identity.tenant_id, space, type, own, identity.person_id]
      )).rows as Array<{ memory_item_id: string; sensitivity: ItemSensitivity }>;
      const others = opts.flagOthers ? await this.rowsOfOthers(client, identity, space, type, subject) : [];
      for (const row of gone) await writeAudit(client, identity, { type: "memory.invalidate", payload: { memory_item_id: row.memory_item_id, reason } });
      if (others.length > 0) {
        await this.markContested(client, identity.tenant_id, others.map((o) => o.memory_item_id));
        for (const other of others) await writeAudit(client, identity, { type: "memory.cross_person_negation", payload: { memory_item_id: other.memory_item_id, reason } });
      }
      // «Glem»-ytringen gjengir det glemte: episoden av den får minst nivået til radene den gjelder.
      const levels = [...gone, ...others].map((r) => r.sensitivity);
      if (opts.utteranceEpisodeId !== undefined && levels.length > 0) {
        await this.lockEpisodeFloor(client, identity, space);
        await this.raiseEpisodes(client, identity, space, [opts.utteranceEpisodeId], levels.reduce(stricterItemSensitivity, "normal"));
      }
      if (gone[0]) return { op: "INVALIDATE", memory_item_id: gone[0].memory_item_id };
      return others[0] ? { op: "CONFLICT_FLAGGED", memory_item_id: others[0].memory_item_id } : null;
    });
  }

  /**
   * Skrivinger av samme felles emne går én om gangen. To personer merker hverandres rader, så uten køen kunne to samtidige rettinger låse hver sin egen rad og deretter vente på hverandres (vranglås).
   * Tas FØR radene låses, etter slettevernet. Utenfor de delte rommene merkes aldri andres rader, så der trengs den ikke.
   */
  private async lockSharedSubject(client: pg.PoolClient, tenantId: string, space: MemorySpace, type: string, subject: string): Promise<void> {
    if (!SHARED_ROOMS.has(space)) return;
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis_memory_subject:${tenantId}:${space}:${type}:${subject.replace(SUBJECT_SUFFIXES, "")}`]);
  }

  /** Andre personers aktive rader om samme emne (grunnemnet, med eller uten suffiks). Tomt utenfor de delte rommene. Kun lesing; innholdet deres endres aldri herfra. */
  private async rowsOfOthers(client: pg.PoolClient, identity: IdentityContext, space: MemorySpace, type: MemoryType, subject: string): Promise<Array<{ memory_item_id: string; content: string; sensitivity: ItemSensitivity; has_conflict: boolean }>> {
    if (!SHARED_ROOMS.has(space)) return [];
    const base = subject.replace(SUBJECT_SUFFIXES, "");
    return (await client.query(
      `SELECT memory_item_id, content, sensitivity, has_conflict FROM memory_items
        WHERE tenant_id = $1 AND space = $2 AND type = $3 AND owner_person_id <> $4 AND status = 'active'
          AND (subject = $5 OR starts_with(subject, $5 || '#person-') OR starts_with(subject, $5 || '#quarantined-'))`,
      [identity.tenant_id, space, type, identity.person_id, base]
    )).rows as Array<{ memory_item_id: string; content: string; sensitivity: ItemSensitivity; has_conflict: boolean }>;
  }

  /** Motstridsmerket er bare et flagg: det bærer ikke noe innhold og overlever derfor ikke noe av den andres tekst ved en sletting. */
  private async markContested(client: pg.PoolClient, tenantId: string, ids: string[]): Promise<void> {
    await client.query("UPDATE memory_items SET has_conflict = true, updated_at = now() WHERE tenant_id = $1 AND memory_item_id = ANY($2::text[])", [tenantId, ids]);
  }

  /**
   * Etter at en persons rad er skrevet (eller godkjent) som gjeldende i et delt rom: sier andres aktive fakta om emnet noe annet, merkes BEGGE sider og det revideres (bare id-er). Sier uttrekket uttrykkelig at
   * utsagnet ikke motsier noe (`contradicts_existing: false`), merkes det ikke - med mindre emnet alt har et merke som ikke er løst.
   */
  private async flagAcrossPersons(client: pg.PoolClient, identity: IdentityContext, space: MemorySpace, itemId: string, written: Pick<MemoryCandidate, "type" | "subject" | "content" | "contradicts_existing">): Promise<void> {
    const differing = (await this.rowsOfOthers(client, identity, space, written.type, written.subject)).filter((o) => normalized(o.content) !== normalized(written.content));
    if (differing.length === 0) return;
    if (written.contradicts_existing === false && !differing.some((o) => o.has_conflict)) return;
    const ids = differing.map((o) => o.memory_item_id);
    await this.markContested(client, identity.tenant_id, [itemId, ...ids]);
    await writeAudit(client, identity, { type: "memory.cross_person_conflict", payload: { memory_item_id: itemId, conflicts_with: ids } });
  }

  /**
   * D-373: de mest relevante aktive, betrodde minnene i identitetens space (ordoverlapp mot teksten + de nyeste), så uttrekket kan
   * gjenbruke samme `subject` for samme fakta. Fail-soft: en feil her gir ingen hint (som før D-373), aldri en kastet feil.
   */
  private async relatedHints(identity: IdentityContext, text: string): Promise<ExistingMemoryHint[]> {
    try {
      const space = identity.memory_space_id as MemorySpace;
      const rows = await withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
        // WP-SECFIX5b: nivå, nøkkelord og tidligere versjoner avgjør om et hint kan gå til en skymodell.
        const res = await client.query(
          `SELECT m.type, m.subject, m.content, m.sensitivity, m.keywords, (SELECT array_agg(p.subject || ' ' || p.content) FROM memory_versions p WHERE p.memory_item_id = m.memory_item_id) AS previous
             FROM memory_items m
            WHERE m.tenant_id = $1 AND m.space = $2 AND m.status = 'active' AND m.trust_level <> 'untrusted'
            ORDER BY m.updated_at DESC LIMIT 200`,
          [identity.tenant_id, space]
        );
        return res.rows as ExistingMemoryHint[];
      });
      const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-zæøå0-9]+/).filter((t) => t.length >= 3));
      const wanted = tokens(text);
      const scored = rows.map((r, index) => {
        let overlap = 0;
        for (const t of tokens(`${r.subject} ${r.content}`)) if (wanted.has(t)) overlap++;
        return { r, index, overlap };
      });
      const picked = new Map<string, ExistingMemoryHint>();
      // Emnet vises uten personsuffiks, så uttrekket gjenbruker det (`ownSubject` legger det tilbake for den som skriver eller glemmer). Suffikset ville ellers blitt ødelagt av emnenormaliseringen.
      const pick = (hint: ExistingMemoryHint): void => {
        const subject = hint.subject.replace(PERSON_SUFFIX, "");
        picked.set(`${hint.type}\u0000${subject}\u0000${hint.content}`, { ...hint, subject });
      };
      // D-386: semantiske naboer FØRST (ekte modell) - fanger «samme ting, andre ord» som ordoverlapp aldri ser. Hash-provideren
      // hoppes over (dens naboer er støy). Fail-soft.
      for (const r of await this.semanticNeighbours(identity, space, text)) pick(r);
      for (const x of [...scored].sort((a, b) => b.overlap - a.overlap || a.index - b.index).filter((x) => x.overlap > 0).slice(0, 12)) pick(x.r);
      for (const x of scored.slice(0, 12)) pick(x.r);
      return [...[...picked.values()].slice(0, 24), ...(await this.archivedHints(identity, space, text))];
    } catch {
      return [];
    }
  }

  /**
   * Personens egne fakta som nattkonsolideringen har lagt inn i et dagssammendrag, og som deler ord med ytringen. Uttrekket må få se dem: `INVALIDATE` godtas bare for viste emner, så ellers kan et arkivert faktum aldri «glemmes».
   * Bare rader der SISTE ugyldiggjøring var konsolideringen (en glemt eller avvist verdi vises aldri igjen).
   * Søket er norsk fulltekst (ordstammer, så bøyde former treffer) over HELE historikken, med emnets deler søkbare hver for seg; de beste treffene vises først.
   * Har ytringen ord med aksent, får treff på ytringens egne ord og treff bare på formene uten aksent annenhver plass, så den ene gruppen aldri skyver ut den andre.
   */
  private async archivedHints(identity: IdentityContext, space: MemorySpace, text: string): Promise<ExistingMemoryHint[]> {
    const query = orTsQuery(queryTerms(text, ARCHIVE_TERM_LIMIT));
    if (query === "") return [];
    return withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      const rows = (await client.query(
        `SELECT m.memory_item_id, m.type, m.subject, m.content, m.sensitivity, m.keywords, (SELECT array_agg(p.subject || ' ' || p.content) FROM memory_versions p WHERE p.memory_item_id = m.memory_item_id) AS previous
           FROM memory_items m
          CROSS JOIN LATERAL (SELECT m.fts || to_tsvector('norwegian', translate(m.subject, '._', '  ')) AS doc) AS d
          WHERE m.tenant_id = $1 AND m.space = $2 AND m.owner_person_id = $3 AND m.status = 'invalidated' AND m.trust_level <> 'untrusted'
            AND d.doc @@ to_tsquery('norwegian', $4)
            AND EXISTS (SELECT 1 FROM summaries s WHERE s.tenant_id = m.tenant_id AND s.space = m.space AND m.memory_item_id = ANY(s.evidence_item_ids))
          ORDER BY row_number() OVER (PARTITION BY d.doc @@ to_tsquery('norwegian', $5)
                     ORDER BY ts_rank(d.doc, to_tsquery('norwegian', $5)) DESC, ts_rank(d.doc, to_tsquery('norwegian', $4)) DESC, m.updated_at DESC),
                   d.doc @@ to_tsquery('norwegian', $5) DESC
          LIMIT 200`,
        [identity.tenant_id, space, identity.person_id, query, orTsQuery(queryTerms(text, ARCHIVE_TERM_LIMIT, false))]
      )).rows as Array<ExistingMemoryHint & { memory_item_id: string }>;
      if (rows.length === 0) return [];
      const last = (await client.query(
        `SELECT DISTINCT ON (payload->>'memory_item_id') payload->>'memory_item_id' AS id, payload->>'reason' AS reason FROM audit_events
          WHERE tenant_id = $1 AND type = 'memory.invalidate' AND payload->>'memory_item_id' = ANY($2::text[])
          ORDER BY payload->>'memory_item_id', audit_id DESC`,
        [identity.tenant_id, rows.map((r) => r.memory_item_id)]
      )).rows as Array<{ id: string; reason: string }>;
      const consolidated = new Set(last.filter((a) => a.reason === "consolidated_into_daily_summary").map((a) => a.id));
      return rows.filter((r) => consolidated.has(r.memory_item_id)).slice(0, ARCHIVED_HINT_LIMIT).map((r) => ({
        type: r.type, subject: r.subject.replace(PERSON_SUFFIX, ""), content: r.content,
        ...(r.sensitivity ? { sensitivity: r.sensitivity } : {}), keywords: r.keywords ?? null, previous: r.previous ?? null, archived: true
      }));
    });
  }

  private async semanticNeighbours(identity: IdentityContext, space: MemorySpace, text: string): Promise<ExistingMemoryHint[]> {
    if (this.embeddings.model === "local-hash-v1") return [];
    try {
      const vector = await this.embeddings.embed(text);
      return await withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
        const pgv = await hasPgVector(client, this.pool);
        const sim = similaritySql(this.embeddings, pgv, "$1");
        const res = await client.query(
          `SELECT m.type, m.subject, m.content, m.sensitivity, m.keywords, (SELECT array_agg(p.subject || ' ' || p.content) FROM memory_versions p WHERE p.memory_item_id = m.memory_item_id) AS previous
             FROM memory_vectors v JOIN memory_items m ON m.memory_item_id = v.ref_id
            WHERE v.ref_kind = 'item' AND v.model = $2 AND v.dim = $3 AND m.status = 'active' AND m.trust_level <> 'untrusted'
              AND ${sim} >= $4
            ORDER BY ${sim} DESC LIMIT 8`,
          [vectorArg(pgv, vector), this.embeddings.model, this.embeddings.dim, this.embeddings.minSimilarity]
        );
        return res.rows as ExistingMemoryHint[];
      });
    } catch {
      return [];
    }
  }

  async apply(
    identity: IdentityContext,
    source: SourceRef,
    candidate: MemoryCandidate,
    meta: { observedAt?: string; evidenceEpisodeId?: string; utteranceEpisodeId?: string; reason?: string; erasureMark?: ErasureMark; /** WP-SECFIX27: en ordrett gjentakelse av et gjeldende minne hever ikke raden med `sensitivity_floor` (utbyttet emnes nivå gjelder fortsatt). */ repeatKeepsLevel?: true } = {}
  ): Promise<ApplyOutcome> {
    await assertOrgDirectWrite(identity.tenant_id, "memory"); // WP-MC9 del d: en organisasjon uten skrivetilgang får ikke nytt minne (tilbaketrekking og avvisning er ikke berørt).
    const repeat: MemoryCandidate = meta.repeatKeepsLevel === true ? { ...candidate, sensitivity_floor: "normal" } : candidate;
    const space = candidate.space;
    const mark = meta.erasureMark ?? (await this.erasureMark(identity));
    // Vektoren beregnes FØR skrivetransaksjonen (se `tryEmbed`); personsuffikset på et emne tas ikke med i teksten.
    const vector = await this.tryEmbed(`${candidate.subject.replace(PERSON_SUFFIX, "")} ${candidate.content}`);
    let raisedToSpecial = false;
    // Sann når skrivingen etterlot en GJELDENDE (aktiv) rad. Et forslag i karantene sier ingenting som gjelder ennå.
    let wroteActive = false;
    const write = async (client: pg.PoolClient): Promise<ApplyOutcome> => {
      // Raden slås opp KUN blant personens egne: en annen persons rad skal aldri oppdateres, aktiveres eller trekkes tilbake herfra. Emnet er unikt per (tenant, rom, type) på tvers av personer, så eier en annen det, får personen sitt eget emne.
      candidate = { ...candidate, subject: await this.ownSubject(client, identity, space, candidate.type, candidate.subject) };
      const sourceId = await this.ensureSource(client, identity.tenant_id, source);
      const observedAt = candidate.observed_at ?? meta.observedAt ?? new Date().toISOString();

      // D-357 (funn ved kildekode-gjennomgang, IKKE rapportert av Tobias): raden
      // MÅ inkludere 'invalidated' her, ikke bare 'active'/'quarantined'. Uten
      // dette blir en tidligere INVALIDERT rad (f.eks. D-287 sin 60-dagers
      // retensjons-sveip, eller en eksplisitt `invalidate()`) usynlig for DETTE
      // oppslaget - `!row` under blir sann selv om en rad FAKTISK eksisterer for
      // (tenant_id, space, type, subject) - og `insertItem()` under kaster da en
      // rå Postgres UNIQUE-krasj (`008_memory.sql` sin
      // `UNIQUE (tenant_id, space, type, subject)`-begrensning dekker ALLE
      // statuser, ikke bare aktive). Siden `ConversationEngine` sitt kall til
      // `memory.ingest()` er fire-and-forget og SVELGER feil (D-283s kommentar i
      // `conversation.ts`), var den observerbare konsekvensen en STILLE, permanent
      // "dette faktumet kan ALDRI læres på nytt" - nøyaktig samme symptomklasse
      // ("husker ingenting") som D-300 fant en ANNEN rotårsak til (for smal
      // regelbasert uttrekking) - dette er en TREDJE, uavhengig årsak til samme
      // symptom, oppdaget ved lesing, ikke ved en ny Tobias-rapport.
      const existing = await client.query(
        `SELECT memory_item_id, content, subject, version, valid_from, trust_level, status, sensitivity, source_id
         FROM memory_items
         WHERE tenant_id = $1 AND space = $2 AND type = $3 AND subject = $4 AND owner_person_id = $5
           AND status IN ('active','quarantined','invalidated')`,
        [identity.tenant_id, space, candidate.type, candidate.subject, identity.person_id]
      );
      const row = existing.rows[0] as ItemRow | undefined;

      // WP-SECFIX5: forslagskøen er begrenset (se `MAX_OPEN_PROPOSALS`). Gjelder alt som ville LEGGE TIL et åpent forslag, og telles per person (samme avgrensning som listen og godkjenningen).
      const queueFull = async (): Promise<boolean> => {
        if (!PROPOSAL_SOURCE_KINDS.includes(source.kind)) return false;
        const open = await client.query(
          `SELECT count(*)::int AS n FROM memory_items m JOIN memory_sources s ON s.source_id = m.source_id
            WHERE m.tenant_id = $1 AND m.space = $2 AND m.owner_person_id = $4 AND m.status = 'quarantined' AND s.kind = ANY($3::text[])`,
          [identity.tenant_id, space, PROPOSAL_SOURCE_KINDS, identity.person_id]
        );
        return (open.rows[0] as { n: number }).n >= MAX_OPEN_PROPOSALS;
      };
      const dropped = async (): Promise<ApplyOutcome> => {
        await writeAudit(client, identity, { type: "memory.proposal_dropped", payload: { reason: "proposal_queue_full", limit: MAX_OPEN_PROPOSALS, type: candidate.type, source_kind: source.kind } });
        return { op: "DROPPED", memory_item_id: "", reason: "proposal_queue_full" };
      };

      if (!row) {
        // D-373: NØYAKTIG samme innhold finnes allerede aktivt under et annet emne -> ingen duplikatrad. Sammenlignes i JS
        // (ikke `lower()` i SQL: den følger databasens locale og lowercaser ikke Æ/Ø/Å i C-locale). Begrenset til de 500
        // nyeste aktive radene av samme type/space.
        const wantedContent = candidate.content.trim().toLowerCase();
        const recent = await client.query(
          `SELECT memory_item_id, content FROM memory_items
           WHERE tenant_id = $1 AND space = $2 AND type = $3 AND owner_person_id = $4 AND status = 'active'
           ORDER BY updated_at DESC LIMIT 500`,
          [identity.tenant_id, space, candidate.type, identity.person_id]
        );
        const dup = (recent.rows as Array<{ memory_item_id: string; content: string }>).find(
          (r) => r.content.trim().toLowerCase() === wantedContent
        );
        if (dup) {
          raisedToSpecial = await this.raiseToFloor(client, identity.tenant_id, space, dup.memory_item_id, repeat);
          await writeAudit(client, identity, { type: "memory.noop", payload: { memory_item_id: dup.memory_item_id, reason: "duplicate_content" } });
          return { op: "NOOP", memory_item_id: dup.memory_item_id } as const;
        }
        // D-386 (§6.8): ubetrodd kilde ⇒ karantene; en betrodd kandidat med LAV konfidens (gjetning, mishørt tale) ⇒ også karantene
        // (eieren godkjenner i dashbordet) - aldri stille et aktivt, autoritativt minne.
        const lowConfidence = source.trust !== "untrusted" && candidate.confidence < CONFIDENCE_MIN_ACTIVE;
        const status = source.trust === "untrusted" || lowConfidence ? "quarantined" : "active";
        if (status === "quarantined" && (await queueFull())) return dropped();
        const id = await this.insertItem(client, identity, space, candidate, sourceId, observedAt, source.trust, status, meta.evidenceEpisodeId);
        if (status === "active") {
          wroteActive = true;
          await this.writeVector(client, identity.tenant_id, space, "item", id, vector);
          const entityIds = await this.linkEntities(client, identity.tenant_id, space, id, candidate);
          await this.writeGraph(client, identity, space, source, { itemId: id, sourceId, episodeId: meta.evidenceEpisodeId, entityIds });
        }
        await writeAudit(client, identity, {
          type: "memory.add",
          payload: { memory_item_id: id, status, subject: candidate.subject, ...(lowConfidence ? { reason: "low_confidence" } : meta.reason ? { reason: meta.reason } : {}) }
        });
        return { op: "ADD", memory_item_id: id, status } as const;
      }

      // D-357: en tidligere INVALIDERT rad må ALDRI behandles som et stille NOOP
      // selv om innholdet er byte-for-byte likt det som ble invalidert - et
      // faktum som "blir sant igjen" er en reell statusendring (invalidated ->
      // active/quarantined), ALDRI en no-op, ellers forblir raden permanent
      // usynlig for lesing (`status='invalidated'`) uansett hvor mange ganger
      // det gjentas. NOOP-optimaliseringen gjelder derfor KUN en allerede-synlig
      // (active/quarantined) rad, uendret fra før.
      // D-386: eierens EGNE, betrodde ord overstyrer en karantenert rad for samme emne (f.eks. først sett i en innlimt e-post) -
      // raden blir aktiv i stedet for at eierens utsagn forblir usynlig for alltid. Ubetrodd/lav konfidens beholder karantenen.
      // WP-SECFIX5: avgjøres FØR «samme innhold»-NOOP, så eierens egen, identiske ytring også aktiverer raden.
      const trustedOverride = row.status === "quarantined" && source.trust === "trusted" && candidate.confidence >= CONFIDENCE_MIN_ACTIVE;
      const sameContent = normalized(row.content) === normalized(candidate.content);
      if (row.status !== "invalidated" && sameContent && !trustedOverride) {
        raisedToSpecial = await this.raiseToFloor(client, identity.tenant_id, space, row.memory_item_id, repeat);
        await writeAudit(client, identity, { type: "memory.noop", payload: { memory_item_id: row.memory_item_id } });
        return { op: "NOOP", memory_item_id: row.memory_item_id } as const;
      }
      // WP-SECFIX5: en usikker kilde er ubetrodd eller har lav konfidens. Den får aldri tilbake innhold som er avvist eller trukket for dette emnet, og den gjenbruker
      // aldri en trukket rad (historikken og det avviste innholdet står urørt). Eierens eget, betrodde utsagn gjenoppliver raden som før.
      const uncertain = source.trust === "untrusted" || candidate.confidence < CONFIDENCE_MIN_ACTIVE;
      // Verdier denne raden har hatt som er avvist eller trukket (leses kun når svaret betyr noe).
      const withdrawn = uncertain || row.status === "invalidated"
        ? ((await client.query(
            "SELECT content FROM memory_versions WHERE tenant_id = $1 AND memory_item_id = $2 AND change_kind = 'invalidated'",
            [identity.tenant_id, row.memory_item_id]
          )).rows as Array<{ content: string }>)
        : [];
      const isWithdrawn = (content: string): boolean => withdrawn.some((v) => normalized(v.content) === normalized(content));
      let siblingRows: Array<{ memory_item_id: string; content: string; status: string }> = [];
      if (uncertain) {
        siblingRows = (await client.query(
          `SELECT memory_item_id, content, status FROM memory_items
            WHERE tenant_id = $1 AND space = $2 AND type = $3 AND owner_person_id = $5 AND starts_with(subject, $4)`,
          [identity.tenant_id, space, candidate.type, `${candidate.subject}#quarantined-`, identity.person_id]
        )).rows as Array<{ memory_item_id: string; content: string; status: string }>;
        const rejectedSibling = siblingRows.find((s) => s.status === "invalidated" && normalized(s.content) === normalized(candidate.content));
        if ((row.status === "invalidated" && sameContent) || isWithdrawn(candidate.content) || rejectedSibling) {
          const itemId = rejectedSibling?.memory_item_id ?? row.memory_item_id;
          await writeAudit(client, identity, { type: "memory.noop", payload: { memory_item_id: itemId, reason: "previously_rejected" } });
          return { op: "NOOP", memory_item_id: itemId, reason: "previously_rejected" } as const;
        }
      }

      // Et eget forslag (søsken) lages når en usikker kilde møter en trukket rad, og når en ubetrodd kilde møter en levende trusted/internal rad: den kan aldri overskrive den.
      if (uncertain && (row.status === "invalidated" || (source.trust === "untrusted" && row.trust_level !== "untrusted"))) {
        // Samme innhold ligger allerede som søsken (åpent eller godkjent) - ingen ny rad.
        const sibling = siblingRows.find((r) => normalized(r.content) === normalized(candidate.content));
        if (sibling) {
          // Et godkjent søsken er et gjeldende minne (som over); et ventende forslag får gulvet.
          raisedToSpecial = await this.raiseToFloor(client, identity.tenant_id, space, sibling.memory_item_id, sibling.status === "active" ? repeat : candidate);
          await writeAudit(client, identity, { type: "memory.noop", payload: { memory_item_id: sibling.memory_item_id, reason: "duplicate_proposal" } });
          return { op: "NOOP", memory_item_id: sibling.memory_item_id } as const;
        }
        if (await queueFull()) return dropped();
        const id = await this.insertItem(
          client, identity, space,
          { ...candidate, subject: `${candidate.subject}#quarantined-${randomUUID().slice(0, 8)}` },
          sourceId, observedAt, source.trust, "quarantined"
        );
        if (row.status === "invalidated") {
          await writeAudit(client, identity, { type: "memory.add", payload: { memory_item_id: id, status: "quarantined", withdrawn_item: row.memory_item_id, ...(meta.reason ? { reason: meta.reason } : {}) } });
          return { op: "ADD", memory_item_id: id, status: "quarantined" } as const;
        }
        await this.markContested(client, identity.tenant_id, [row.memory_item_id]);
        // WP-WIRE1b: begge id-er kommer fra denne skrivingen, og raden ble slått opp blant personens egne i samme rom.
        if (this.options.links === true) await this.inGraphSavepoint(client, () => linkContradiction(client, identity.tenant_id, space, id, row.memory_item_id));
        await writeAudit(client, identity, {
          type: "memory.quarantined_conflict",
          payload: { candidate_item: id, conflicts_with: row.memory_item_id }
        });
        return { op: "QUARANTINED_CONFLICT", memory_item_id: id, conflicts_with: row.memory_item_id } as const;
      }

      // D-357: en trukket rad gjenopplives til `active` av eierens betrodde utsagn (med en usikker kilde når en trukket rad aldri hit, se over). En allerede LIVE rad
      // (active/quarantined) beholder sin EKSISTERENDE status UENDRET her - en vanlig oppdatering av et quarantined faktum forfremmer det ALDRI stille til
      // active (§"aldri automatisk" i `promoteFromQuarantine()` sin klassekommentar gjelder identisk for denne grenen, ikke bare den eksplisitte godkjenningsveien).
      const newStatus = row.status === "invalidated" || trustedOverride ? "active" : row.status;
      wroteActive = newStatus === "active";
      // Bare en AKTIV rad er en gjeldende sannhet som kan motsies: å overstyre en karantenert, avvist eller trukket rad er ingen motstrid, og heller ikke identisk innhold.
      const conflict = row.status !== "active" || sameContent ? false : (candidate.contradicts_existing ?? true);

      // Versjoner den gamle teksten (bitemporalt: gyldig til nå). Gjenfinningen viser bare `superseded` («tidligere: …», tidssøk). Teksten i en avvist eller trukket rad, og en karantenert tekst eieren overstyrer, er
      // `invalidated` (den kommer da heller ikke tilbake fra en usikker kilde). Et karantenert forslag som byttes ut av et annet var aldri eierens og er ikke avvist: `conflict`.
      // Unntaket er en trukket tekst eieren selv sier på nytt: står den alt som trukket i historikken, er kopien `superseded`.
      const changeKind = row.status === "active"
        ? "superseded"
        : row.status === "quarantined"
          ? (!trustedOverride ? "conflict" : sameContent ? "superseded" : "invalidated")
          : (sameContent && isWithdrawn(row.content) ? "superseded" : "invalidated");
      await client.query(
        `INSERT INTO memory_versions
           (memory_item_id, tenant_id, space, version, subject, content, valid_from, valid_to, change_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)`,
        [row.memory_item_id, identity.tenant_id, space, row.version, row.subject, row.content, row.valid_from, changeKind]
      );
      const newVersion = row.version + 1;
      // D-386: bitemporalt - `valid_from` er NÅR det nye gjelder i verden (hendelsestid når kjent), `observed_at` når vi fikk vite det;
      // `has_conflict` kun ved reell motstrid (modellen avgjør; ukjent ⇒ true som før), ikke ved enhver presisering.
      await client.query(
        `UPDATE memory_items
           SET content = $2, version = $3, observed_at = $4, valid_from = COALESCE($8::timestamptz, now()),
               trust_level = $5, confidence = $6, has_conflict = $9, updated_at = now(),
               status = $7, valid_to = NULL,
               importance = COALESCE($10, importance), keywords = $11, event_time_raw = COALESCE($12, event_time_raw),
               evidence_episode_id = COALESCE($13, evidence_episode_id),
               -- WP-SECFIX5: verdien tilskrives kilden den kom fra (ikke den forrige, kanskje mer betrodde). Revisjonsraden bærer den forrige.
               source_id = $15,
               -- Race-fritt (review nr. 2, D-451): det strengeste av RADENS NÅVÆRENDE nivå og den nye tekstens - aldri en verdi regnet ut fra en tidligere lesing, så en samtidig heving (sveip, manuell merking) kan ikke overskrives.
               sensitivity = CASE WHEN sensitivity = 'special' OR $14 = 'special' THEN 'special'
                                  WHEN sensitivity = 'sensitive' OR $14 = 'sensitive' THEN 'sensitive'
                                  ELSE 'normal' END
         WHERE memory_item_id = $1`,
        [
          row.memory_item_id, candidate.content, newVersion, observedAt, source.trust, candidate.confidence, newStatus,
          candidate.event_time ?? null, conflict, candidate.importance ?? null,
          normalizeKeywords(candidate.keywords), candidate.event_time_raw ?? null, meta.evidenceEpisodeId ?? null,
          stricterItemSensitivity(itemSensitivity(space, { subject: row.subject, content: candidate.content }), candidateFloor(space, candidate)), sourceId
        ]
      );
      const entityIds = newStatus === "active" ? await this.linkEntities(client, identity.tenant_id, space, row.memory_item_id, candidate) : [];
      if (newStatus === "active") await this.writeGraph(client, identity, space, source, { itemId: row.memory_item_id, sourceId, episodeId: meta.evidenceEpisodeId, entityIds });
      // UENDRET fra før D-357: vektoren skrives ubetinget på enhver oppdatering
      // (også en som forblir 'quarantined') - IKKE endret her for å holde denne
      // fiksen avgrenset til re-add-etter-invalidert-bugen alene; en eventuell
      // innstramming av embedding-skriving for ikke-aktive rader er en egen,
      // separat vurdering (krever å lese `retriever.ts` sin status-filtrering
      // FØR den endres), ikke gjort blindt her.
      await this.writeVector(client, identity.tenant_id, space, "item", row.memory_item_id, vector);
      await writeAudit(client, identity, {
        type: "memory.update",
        payload: { memory_item_id: row.memory_item_id, version: newVersion, status: newStatus, previous_source_id: row.source_id }
      });
      return { op: "UPDATE", memory_item_id: row.memory_item_id, version: newVersion, conflict } as const;
    };
    const outcome = await withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client): Promise<ApplyOutcome> => {
      await enterErasureFence(client, identity.tenant_id, mark);
      await this.lockSharedSubject(client, identity.tenant_id, space, candidate.type, candidate.subject);
      const written = await write(client);
      // Bare en gjeldende rad kan motsi andres: et forslag i karantene merker ingen (godkjenningen gjør det).
      if (wroteActive) await this.flagAcrossPersons(client, identity, space, written.memory_item_id, candidate);
      // WP-SECFIX5b: episoden av samme ytring får minst faktumets nivå (i SAMME transaksjon), så ordene ikke går til en skymodell etter at faktumet er glemt. Uttrekket oppgir episoden; `memory.propose` finner øktens
      // episoder som støtter innholdet.
      const proposed = source.kind === "tool" && source.ref.startsWith("memory.propose");
      if (written.memory_item_id === "" || (meta.utteranceEpisodeId === undefined && !proposed)) return written;
      const fact = (await client.query("SELECT sensitivity FROM memory_items WHERE memory_item_id = $1 AND tenant_id = $2", [written.memory_item_id, identity.tenant_id])).rows[0] as { sensitivity: ItemSensitivity } | undefined;
      if (fact === undefined || fact.sensitivity === "normal") return written;
      await this.lockEpisodeFloor(client, identity, space);
      const ids = meta.utteranceEpisodeId === undefined ? [] : [meta.utteranceEpisodeId];
      if (proposed) {
        const recent = (await client.query(
          "SELECT episode_id, content FROM memory_episodes WHERE tenant_id = $1 AND space = $2 AND session_id = $3 ORDER BY observed_at DESC LIMIT 50",
          [identity.tenant_id, space, identity.session_id]
        )).rows as Array<{ episode_id: string; content: string }>;
        ids.push(...recent.filter((e) => ownerSupport(e.content).supports(candidate.content)).map((e) => e.episode_id));
      }
      await this.raiseEpisodes(client, identity, space, ids, fact.sensitivity);
      return written;
    });
    // En gjentakelse som hever raden til `special` tar den ut av profilen; uten dette står teksten der til neste kompilering (NOOP utløser ingen).
    if (raisedToSpecial) await this.recompileProfile(identity.tenant_id, space);
    return outcome;
  }

  async invalidate(identity: IdentityContext, space: MemorySpace, itemId: string, reason: string, opts: { utteranceEpisodeId?: string; erasureMark?: ErasureMark } = {}): Promise<ApplyOutcome> {
    return withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      await enterErasureFence(client, identity.tenant_id, opts.erasureMark);
      // Raden låses fra den leses: en konsolidering og en «glem» på samme faktum går etter tur, så den som kommer sist ser at raden ikke lenger er aktiv og fører aldri sin grunn oppå den andres.
      const existing = await client.query(
        `SELECT version, subject, content, valid_from, sensitivity FROM memory_items
         WHERE memory_item_id = $1 AND status = 'active' FOR NO KEY UPDATE`,
        [itemId]
      );
      const row = existing.rows[0] as ItemRow | undefined;
      if (!row) {
        throw new Error("memory_item_not_found");
      }
      await client.query(
        `INSERT INTO memory_versions
           (memory_item_id, tenant_id, space, version, subject, content, valid_from, valid_to, change_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(), 'invalidated')`,
        [itemId, identity.tenant_id, space, row.version, row.subject, row.content, row.valid_from]
      );
      await client.query(
        `UPDATE memory_items SET status = 'invalidated', valid_to = now(), updated_at = now() WHERE memory_item_id = $1`,
        [itemId]
      );
      await writeAudit(client, identity, { type: "memory.invalidate", payload: { memory_item_id: itemId, reason } });
      // WP-SECFIX5b: «glem»-ytringen gjengir det glemte; episoden av den får minst faktumets nivå (i samme transaksjon, under øktens episodelås).
      if (opts.utteranceEpisodeId !== undefined) {
        await this.lockEpisodeFloor(client, identity, space);
        await this.raiseEpisodes(client, identity, space, [opts.utteranceEpisodeId], row.sensitivity);
      }
      return { op: "INVALIDATE", memory_item_id: itemId } as const;
    });
  }

  /**
   * D-367: modell-initiert «husk dette» - ALLTID karantene, aldri direkte autoritativt minne (regel 7).
   * Kilden er `tool`/untrusted (aldri `conversation`/trusted som automatisk uttrekk bruker), så `apply()` gir
   * `quarantined` (og skriver ingen embedding, så det kommer aldri fram i `search()` før eieren godkjenner).
   * Space er ALLTID `identity.memory_space_id` - modellen kan ikke velge space. Et forslag kan aldri overskrive
   * en trusted/aktiv rad (`apply()` gir da QUARANTINED_CONFLICT med eget emne).
   */
  async propose(
    identity: IdentityContext,
    input: { subject: string; content: string; type?: MemoryType; owner_stated?: boolean; sensitivity_floor?: ItemSensitivity; /** Settes kun av trusted kode (se `apply`). */ repeat_keeps_level?: boolean }
  ): Promise<ApplyOutcome & { auto_approved?: boolean }> {
    const subject = typeof input.subject === "string" ? input.subject.trim() : "";
    const content = typeof input.content === "string" ? input.content.trim() : "";
    const type = input.type ?? "semantic";
    // eslint-disable-next-line no-control-regex
    const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
    if (subject.length < 1 || subject.length > PROPOSAL_MAX_SUBJECT || CONTROL.test(subject)) throw new Error("invalid_proposal_subject");
    if (content.length < 1 || content.length > PROPOSAL_MAX_CONTENT || CONTROL.test(content)) throw new Error("invalid_proposal_content");
    if (!PROPOSAL_TYPES.includes(type)) throw new Error("invalid_proposal_type");
    if (containsSecret(subject) || containsSecret(content)) throw new Error("invalid_proposal_secret");
    // Bare et kjent nivå over `normal` settes som gulv (det kan bare heve).
    const floor = input.sensitivity_floor === "sensitive" || input.sensitivity_floor === "special" ? input.sensitivity_floor : undefined;
    const candidate: MemoryCandidate = {
      space: identity.memory_space_id as MemorySpace,
      type, subject, content, confidence: 0.5,
      ...(floor !== undefined ? { sensitivity_floor: floor } : {})
    };
    // Ble en sletting fullført mens forslaget ble skrevet, lagres ingenting.
    const meta = input.repeat_keeps_level === true ? { repeatKeepsLevel: true as const } : {};
    const applyOrDrop = (from: SourceRef): Promise<ApplyOutcome> => this.apply(identity, from, candidate, meta).catch((err: unknown) => {
      if (err instanceof ErasedDuringWriteError) return { op: "DROPPED", memory_item_id: "", reason: "erasure_completed" } as const;
      throw err;
    });
    // D-369 (revidert): eieren ba UTTRYKKELIG om dette i samme tur (avgjort deterministisk av kalleren, `ownerStatesMemory`). Da regnes
    // innholdet som eierens egne ord - SAMME tillitsnivå og versjonering som D-283 sin automatiske lagring av eierens meldinger
    // (ADD / UPDATE med bevart historikk og motstrid markert / NOOP), IKKE en karantene-konflikt mot eksisterende minne. Policy
    // Gateway (klasse B, aktiv auth) må fortsatt tillate det; ved DENY faller vi tilbake til vanlig karantene-forslag under.
    if (input.owner_stated === true) {
      const decision = await this.policy.authorize({
        identity,
        toolCall: { tool_id: "memory", action: "auto_approve_owner_stated", capability_class: "B", parameters: { subject } }
      });
      if (decision.decision === "ALLOW") {
        const applied = await applyOrDrop({ kind: "tool", ref: `memory.propose.owner:${identity.session_id}`, trust: "trusted" });
        if (applied.op === "DROPPED" && applied.reason === "erasure_completed") return applied;
        await withMemoryTransaction(this.pool, identity.tenant_id, [candidate.space], (client) =>
          writeAudit(client, identity, {
            type: "memory.auto_approved",
            payload: { memory_item_id: applied.memory_item_id, op: applied.op, reason: "owner_explicit_request" }
          })
        );
        return { ...applied, auto_approved: true };
      }
    }
    const outcome = await applyOrDrop({ kind: "tool", ref: `memory.propose:${identity.session_id}`, trust: "untrusted" });
    return input.owner_stated === true ? { ...outcome, auto_approved: false } : outcome;
  }

  /** Åpne (karantene-)forslag fra `memory.propose` for eierens space - kun lesing, kun forslag (kilde `tool`). */
  async listProposals(identity: IdentityContext): Promise<Array<{ memory_item_id: string; subject: string; content: string; type: string; proposed_at: string; total_open: number }>> {
    const space = identity.memory_space_id as MemorySpace;
    // WP-SECFIX19: utenfor eierens kanaler listes aldri beskyttede forslag (helse-rommet, `special` eller slik tekst, også i tidligere versjoner, samme regel som søket), og `total_open` teller bare dem som kan vises
    // (hele den begrensede køen leses da, så tallet stemmer). Eierens spørring er uendret.
    const restricted = !channelShowsProtectedData(identity.channel);
    const versionsColumn = restricted ? ", (SELECT array_agg(v.subject || ' ' || v.content) FROM memory_versions v WHERE v.memory_item_id = m.memory_item_id) AS previous" : "";
    return withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      const result = await client.query(
        // `total_open`: antallet ÅPNE forslag for personen (ikke bare de 50 som vises).
        `SELECT m.memory_item_id, m.subject, m.content, m.type, m.observed_at, count(*) OVER ()::int AS total_open, m.keywords, m.sensitivity${versionsColumn}
           FROM memory_items m JOIN memory_sources s ON s.source_id = m.source_id
          WHERE m.tenant_id = $1 AND m.space = $2 AND m.owner_person_id = $3
            AND m.status = 'quarantined' AND s.kind IN ('tool', 'conversation')
          ORDER BY m.observed_at DESC LIMIT ${restricted ? MAX_OPEN_PROPOSALS : PROPOSALS_SHOWN}`,
        [identity.tenant_id, space, identity.person_id]
      );
      type Row = { memory_item_id: string; subject: string; content: string; type: string; observed_at: Date | string; total_open: number; keywords: string[] | null; sensitivity: ItemSensitivity; previous?: string[] | null };
      const rows = result.rows as Row[];
      const isOpen = (r: Row): boolean => !excludedFromSummaries(space, { subject: r.subject, content: r.content, keywords: r.keywords, previous: r.previous ?? [], sensitivity: r.sensitivity });
      const shown = restricted ? rows.filter(isOpen) : rows;
      return shown.slice(0, PROPOSALS_SHOWN).map((r) => ({
        memory_item_id: r.memory_item_id, subject: r.subject, content: r.content, type: r.type,
        proposed_at: new Date(r.observed_at).toISOString(), total_open: restricted ? shown.length : r.total_open
      }));
    });
  }

  /** Eierens avvisning av et karantene-forslag: invalideres (ikke slettet - sporbart), aldri autoritativt. Klasse B via Policy Gateway. */
  async rejectFromQuarantine(identity: IdentityContext, space: MemorySpace, itemId: string): Promise<boolean> {
    const decision = await this.policy.authorize({
      identity,
      toolCall: { tool_id: "memory", action: "reject_quarantined", capability_class: "B", parameters: { memory_item_id: itemId } }
    });
    if (decision.decision !== "ALLOW") return false;
    return withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      await enterErasureFence(client, identity.tenant_id);
      const result = await client.query(
        `UPDATE memory_items SET status = 'invalidated', valid_to = now(), updated_at = now()
          WHERE memory_item_id = $1 AND tenant_id = $2 AND space = $3 AND owner_person_id = $4 AND status = 'quarantined'
          RETURNING memory_item_id`,
        [itemId, identity.tenant_id, space, identity.person_id]
      );
      if (result.rowCount === 0) return false;
      await writeAudit(client, identity, { type: "memory.rejected", payload: { memory_item_id: itemId } });
      return true;
    });
  }

  /**
   * Godkjenningssteget som gjør karantene-innhold autoritativt (akseptanse 3).
   * Går gjennom Policy Gateway (klasse B) - aldri automatisk.
   */
  async promoteFromQuarantine(identity: IdentityContext, space: MemorySpace, itemId: string): Promise<boolean> {
    // Godkjenning kun fra eierens skriftlige flater (samme kanalliste som step-up). Verktøygatewayen avslår og reviderer; dette er det andre, uavhengige vernet.
    if (!OWNER_STEP_UP_CHANNELS.has(identity.channel)) return false;
    await assertOrgDirectWrite(identity.tenant_id, "memory"); // WP-MC9 del d: en organisasjon uten skrivetilgang får ikke nytt minne (tilbaketrekking og avvisning er ikke berørt).
    const decision = await this.policy.authorize({
      identity,
      toolCall: {
        tool_id: "memory",
        action: "promote_quarantined",
        capability_class: "B",
        parameters: { memory_item_id: itemId }
      }
    });
    if (decision.decision !== "ALLOW") {
      return false;
    }
    // Teksten leses først, så vektoren kan beregnes før skrivetransaksjonen (se `tryEmbed`).
    const pending = await withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) =>
      (await client.query(
        "SELECT type, subject, content FROM memory_items WHERE memory_item_id = $1 AND tenant_id = $2 AND owner_person_id = $3 AND status = 'quarantined'",
        [itemId, identity.tenant_id, identity.person_id]
      )).rows[0] as { type: MemoryType; subject: string; content: string } | undefined
    );
    if (!pending) return false;
    const vector = await this.tryEmbed(`${pending.subject.replace(SUBJECT_SUFFIXES, "")} ${pending.content}`);
    return withMemoryTransaction(this.pool, identity.tenant_id, [space], async (client) => {
      await enterErasureFence(client, identity.tenant_id);
      await this.lockSharedSubject(client, identity.tenant_id, space, pending.type, pending.subject);
      const result = await client.query(
        `UPDATE memory_items SET status = 'active', trust_level = 'internal', updated_at = now()
         WHERE memory_item_id = $1 AND tenant_id = $2 AND owner_person_id = $3 AND status = 'quarantined'
         RETURNING subject, content, type`,
        [itemId, identity.tenant_id, identity.person_id]
      );
      const row = result.rows[0] as { subject: string; content: string; type: MemoryCandidate["type"] } | undefined;
      if (!row) {
        return false;
      }
      // Endret teksten seg etter lesingen, skrives ingen vektor for den gamle: nattsveipet fyller den.
      await this.writeVector(client, identity.tenant_id, space, "item", itemId, row.content === pending.content ? vector : undefined);
      await writeAudit(client, identity, { type: "memory.promoted", payload: { memory_item_id: itemId } });
      // Et godkjent forslag er nå gjeldende: motsier det en annen persons faktum i et delt rom, merkes begge.
      await this.flagAcrossPersons(client, identity, space, itemId, { type: row.type, subject: row.subject, content: row.content });
      return true;
    });
  }

  /** Emnet denne personens rad har for (type, emne): egen rad vinner; eier en annen person emnet, brukes et personlig suffiks. */
  private async ownSubject(client: pg.PoolClient, identity: IdentityContext, space: MemorySpace, type: MemoryType, requested: string): Promise<string> {
    // Et personlig suffiks i forespørselen (fra et vist emne) regnes på nytt for DENNE personen.
    const subject = requested.replace(/#person-[0-9a-f]{12}$/, "");
    const personal = `${subject}#person-${createHash("sha256").update(identity.person_id).digest("hex").slice(0, 12)}`;
    const rows = (await client.query<{ subject: string; mine: boolean }>(
      "SELECT subject, owner_person_id = $5 AS mine FROM memory_items WHERE tenant_id = $1 AND space = $2 AND type = $3 AND subject = ANY($4::text[])",
      [identity.tenant_id, space, type, [subject, personal], identity.person_id]
    )).rows;
    const mine = (s: string): boolean => rows.some((r) => r.subject === s && r.mine);
    if (mine(subject)) return subject;
    if (mine(personal)) return personal;
    return rows.some((r) => r.subject === subject) ? personal : subject;
  }

  private async ensureSource(client: pg.PoolClient, tenantId: string, source: SourceRef): Promise<string> {
    // Tenant-skopet ID: en delt ID på tvers av tenants ville gitt en kilde-rad
    // eid av én tenant som andre tenants ikke ser under RLS (JOIN mister radene).
    const sourceId = `src-${tenantId}-${source.kind}-${source.ref}`;
    await client.query(
      `INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (source_id) DO NOTHING`,
      [sourceId, tenantId, source.kind, source.ref, source.trust]
    );
    return sourceId;
  }

  private async insertItem(
    client: pg.PoolClient,
    identity: IdentityContext,
    space: MemorySpace,
    candidate: MemoryCandidate,
    sourceId: string,
    observedAt: string,
    trust: TrustLevel,
    status: "active" | "quarantined",
    evidenceEpisodeId?: string
  ): Promise<string> {
    const id = `mem-${randomUUID()}`;
    await client.query(
      `INSERT INTO memory_items
         (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id,
          observed_at, valid_from, sensitivity, trust_level, confidence, status,
          importance, keywords, event_time_raw, evidence_episode_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($14::timestamptz, $9),$10,$11,$12,$13,$15,$16,$17,$18)`,
      [
        id, identity.tenant_id, space, identity.person_id, candidate.type, candidate.subject,
        candidate.content, sourceId, observedAt,
        stricterItemSensitivity(itemSensitivity(space, candidate), candidateFloor(space, candidate)), trust, candidate.confidence, status,
        candidate.event_time ?? null, candidate.importance ?? DEFAULT_IMPORTANCE[candidate.type],
        normalizeKeywords(candidate.keywords), candidate.event_time_raw ?? null, evidenceEpisodeId ?? null
      ]
    );
    return id;
  }

  /** En gjentakelse (ingen ny rad) hever den eksisterende raden til kandidatens gulv. Aldri senking. `true` når raden nå ble `special`. */
  private async raiseToFloor(client: pg.PoolClient, tenantId: string, space: MemorySpace, itemId: string, candidate: MemoryCandidate): Promise<boolean> {
    const floor = candidateFloor(space, candidate);
    if (floor === "normal") return false;
    const raised = await client.query(
      "UPDATE memory_items SET sensitivity = $2 WHERE memory_item_id = $1 AND tenant_id = $3 AND sensitivity <> 'special' AND sensitivity <> $2",
      [itemId, floor, tenantId]
    );
    return floor === "special" && (raised.rowCount ?? 0) > 0;
  }

  /** D-386: vektor til det modellbevisste `memory_vectors` (068); den frosne `embeddings`-tabellen skrives ikke lenger. Ingen vektor (`tryEmbed` feilet): nattsveipet fyller den. */
  private async writeVector(client: pg.PoolClient, tenantId: string, space: MemorySpace, kind: "item" | "episode", id: string, vector: number[] | undefined): Promise<void> {
    if (vector === undefined) return;
    await upsertVector(client, this.pool, { kind, id, tenantId, space }, this.embeddings, vector);
  }

  /**
   * Vektoren beregnes FØR skrivetransaksjonen: den delte slettelåsen holdes aldri mens en (treg) embedding-tjeneste svarer, så en sletting i kø ikke stopper andre skrivinger og tømmer tilkoblingspoolen.
   * En feil (Ollama nede, dimensjonsfeil) velter ALDRI minneskrivingen: faktumet lagres uansett (fulltekst virker), feilen logges, og `runMemoryReembedSweep` fyller vektoren senere.
   */
  private async tryEmbed(text: string): Promise<number[] | undefined> {
    try {
      return await this.embeddings.embed(text);
    } catch (err) {
      console.error(JSON.stringify({ msg: "memory_embedding_failed", model: this.embeddings.model, error: (err as Error).message.slice(0, 200) }));
      return undefined;
    }
  }

  /** WP-WIRE1b: grafen for et minne som nå er AKTIVT. Kun med opsjonen `links`, og aldri fra ubetrodd innhold (innlimt tekst gir verken `related` eller `co_mentioned`). */
  private async writeGraph(
    client: pg.PoolClient,
    identity: IdentityContext,
    space: MemorySpace,
    source: SourceRef,
    written: { itemId: string; sourceId: string; episodeId: string | undefined; entityIds: readonly string[] }
  ): Promise<void> {
    if (this.options.links !== true || source.trust === "untrusted") return;
    await this.inGraphSavepoint(client, async () => {
      if (written.episodeId !== undefined) {
        await linkRelatedItems(client, { tenantId: identity.tenant_id, space, ownerPersonId: identity.person_id, episodeId: written.episodeId, itemId: written.itemId });
      }
      await linkCoMentionedEntities(client, identity.tenant_id, space, written.sourceId, written.entityIds);
    });
  }

  /** WP-WIRE1b: grafen er tillegg til minnet og kan aldri koste faktumet: den skrives under et eget SAVEPOINT i minnets transaksjon; feiler den, rulles bare grafen tilbake og feilen logges. */
  private async inGraphSavepoint(client: pg.PoolClient, write: () => Promise<void>): Promise<void> {
    await client.query("SAVEPOINT memory_graph");
    try {
      await write();
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT memory_graph");
      console.error(JSON.stringify({ msg: "memory_graph_write_failed", error: redactForLog(err instanceof Error ? err.message : String(err), 200) }));
    }
    await client.query("RELEASE SAVEPOINT memory_graph");
  }

  /** Entitetene minnet nevner; returnerer id-ene som ble koblet. */
  private async linkEntities(
    client: pg.PoolClient,
    tenantId: string,
    space: MemorySpace,
    itemId: string,
    candidate: MemoryCandidate
  ): Promise<string[]> {
    const linked: string[] = [];
    for (const entity of candidate.entities ?? []) {
      const key = `${entity.kind}:${entity.name.toLowerCase()}`;
      // D-386 (JARVIS-076): entity_id er PK uten tenant - samme (kind, name) i to tenanter kolliderte. Tenant-skopet hash-id.
      const entityId = `ent-${createHash("sha256").update(`${tenantId}\u0000${key}`).digest("hex").slice(0, 24)}`;
      await client.query(
        `INSERT INTO entities (entity_id, tenant_id, space, kind, name, canonical_key)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, canonical_key) DO NOTHING`,
        [entityId, tenantId, space, entity.kind, entity.name, key]
      );
      await client.query(
        `INSERT INTO memory_item_entities (memory_item_id, entity_id, tenant_id, space)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [itemId, entityId, tenantId, space]
      );
      linked.push(entityId);
    }
    return linked;
  }
}
