import type pg from "pg";
import type { MemorySpace } from "@jarvis/contracts";
import { scanForSecrets } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-UA2a (pkt 3): synk-tilstanden for kunnskapskilder - ÉN ren port (`KnowledgeSyncStateStore`) som JX7b utvider, og en Postgres-implementasjon (`PgKnowledgeSyncStateStore`) mot tabellen `knowledge_sync_state` (migrasjon 310).
 *
 * HVA TILSTANDEN ER (aldri innhold): en ugjennomsiktig listingmarkør (`listing_cursor`, kun for kilder med delta-listing), tidspunkt for siste vellykkede synk og siste FULLE innholdslesing (`listing_watermark`), og et inntakssjekkpunkt (`ingest_checkpoint`)
 * for flerdelt e-postinntak. Tilstanden er en OPTIMALISERING og aldri sannhetskilden: uten den (slettet, ugyldiggjort, aldri skrevet) gjør synken en fullstendig innholdslesing, som alltid er trygg.
 *
 * SIKKERHETSEGENSKAPER:
 *  - `commit` er optimistisk på `generation`: to samtidige synker av samme kilde kan ALDRI begge flytte markøren (den ene får `conflict`). Kalleren (`KnowledgeSyncService`) kjører `commit` i SAMME transaksjon som dokumentskrivingene, så markøren flytter seg hvis og bare hvis
 *    postene er lagret (en krasj før commit gir samme delta igjen og null duplikater - dokumentidentiteten er innholdshashen).
 *  - En markørverdi skannes for hemmeligheter (`scanForSecrets`) og avvises hvis den ligner en: leverandørens markør er ugjennomsiktig og skal aldri kunne bære et token inn i databasen.
 *  - `freshness()` er lesemodellen (EV10): tidspunkter og ugyldig-markering, aldri markørverdi og aldri innhold.
 *  - Alle spørringer er eksplisitt skopet til (tenant, rom, kildetype, kildeinstans) i tillegg til RLS (tenant- og romspolicy, migrasjon 310).
 */

export const SYNC_STATE_KINDS = ["listing_cursor", "listing_watermark", "ingest_checkpoint"] as const;
export type SyncStateKind = (typeof SYNC_STATE_KINDS)[number];

/** Standard antall timer mellom tvungne fulle innholdslesinger (markøren «uendret» stoles aldri på lenger enn dette). */
export const DEFAULT_FULL_RESYNC_HOURS = 168;
const MIN_FULL_RESYNC_HOURS = 1;
const MAX_FULL_RESYNC_HOURS = 24 * 366;

export type SyncStateMode = "off" | "on";

/**
 * `JARVIS_KNOWLEDGE_SYNC_STATE`: tom/usatt = `off` (standard - synken er byte-lik før denne pakken). KUN den eksakte verdien `on` slår tilstanden på; alt annet (`ON`, `true`, `1`, skrivefeil) = `off` (fail-closed, som de øvrige bryterne).
 */
export function syncStateModeFromEnv(env: Readonly<Record<string, string | undefined>>): SyncStateMode {
  return env["JARVIS_KNOWLEDGE_SYNC_STATE"] === "on" ? "on" : "off";
}

/** `JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS`: heltall timer mellom tvungne fulle lesinger. Tom/ugyldig/utenfor [1, 8784] = standard (168). */
export function fullResyncHoursFromEnv(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS"];
  if (raw === undefined || !/^[0-9]{1,5}$/.test(raw)) return DEFAULT_FULL_RESYNC_HOURS;
  const hours = Number.parseInt(raw, 10);
  return hours >= MIN_FULL_RESYNC_HOURS && hours <= MAX_FULL_RESYNC_HOURS ? hours : DEFAULT_FULL_RESYNC_HOURS;
}

/** Hvilken kildeinstans i hvilket rom tilstanden gjelder. Hentes alltid fra konfigurasjonen/kilden, aldri fra innhold. */
export interface SyncStateScope {
  tenant_id: string;
  memory_space_id: MemorySpace;
  source_type: string;
  source_instance_id: string;
}

export interface SyncStateRecord {
  kind: SyncStateKind;
  key: string;
  /** Ugjennomsiktig markør (delta-markør eller sjekkpunkt). `null` = ingen. */
  cursor: string | null;
  /** Siste vellykkede synk (databasens klokke, lik `last_synced_at` på dokumentene som ble skrevet i samme transaksjon). */
  watermark_at: Date | null;
  /**
   * Det samme tidspunktet som TEKST med databasens fulle presisjon (mikrosekunder). En JS-`Date` har kun millisekunder, så en sammenligning mot `last_synced_at` MÅ gå via denne teksten (en avkortet verdi ville ligget før dokumentene som ble skrevet i samme transaksjon).
   * Kan sendes tilbake til databasen som en `timestamptz`-parameter uten tap.
   */
  watermark_exact: string | null;
  /** Siste fulle innholdslesing der ingenting feilet og ingen post ble forbigående hoppet over (`null` = aldri). */
  full_listing_at: Date | null;
  /** Antall vellykkede commits (0 finnes ikke som rad: «ingen tilstand»). Brukes til optimistisk låsing. */
  generation: number;
  /** Satt når tilstanden er ugyldiggjort (utløpt markør, avvist verdi ...): neste synk MÅ være en full innholdslesing. */
  invalid: { reason: string; at: Date } | null;
  updated_at: Date;
}

export interface SyncStateSnapshot {
  readonly rows: readonly SyncStateRecord[];
}

/** Finn én rad i et øyeblikksbilde (`key` er tom for listing-radene). */
export function findState(snapshot: SyncStateSnapshot, kind: SyncStateKind, key = ""): SyncStateRecord | undefined {
  return snapshot.rows.find((row) => row.kind === kind && row.key === key);
}

/** 0 når raden ikke finnes (første commit forventer 0). */
export function generationOf(record: SyncStateRecord | undefined): number {
  return record === undefined ? 0 : record.generation;
}

export interface SyncStateCommit {
  kind: SyncStateKind;
  /** Tom for `listing_*`; et kort løpsnavn for `ingest_checkpoint`. */
  key?: string;
  /** Generasjonen kalleren LAS (0 = raden fantes ikke). Stemmer den ikke ved commit, flyttes ingenting. */
  expected_generation: number;
  /** Alle de tre feltene settes eksplisitt (null = tomt): kalleren har lest raden og eier hele den nye verdien. Tidspunktene kan oppgis som tekst med databasens fulle presisjon (se `watermark_exact`). */
  cursor: string | null;
  watermark_at: Date | string | null;
  full_listing_at: Date | string | null;
}

export type SyncStateCommitResult = { ok: true; generation: number } | { ok: false; reason: "conflict" };

/** Lesemodell for EV10: aldri markørverdi, aldri innhold. */
export interface SyncFreshness {
  full_listing_at: string | null;
  last_synced_at: string | null;
  invalid: { kind: SyncStateKind; reason: string; at: string } | null;
  has_delta_cursor: boolean;
  open_checkpoints: number;
}

/** Spørreflaten til en klient som allerede står i en transaksjon med tenant- og romkontekst (`withMemoryTransaction`). */
export type SyncStateDb = Pick<pg.PoolClient, "query">;

/**
 * Porten. Uten `db` åpner implementasjonen sin egen korte transaksjon med tenant- og romkontekst; MED `db` kjøres kallet i kallerens transaksjon (kalleren har satt konteksten). `commit` skal alltid kalles med `db` fra synk-transaksjonen.
 * Alle implementasjoner (også JX7b sine) MÅ gi: optimistisk `commit` (aldri to vinnere for samme generasjon), ingen markørverdi i `freshness`, og ugyldiggjøring som alltid vinner.
 */
export interface KnowledgeSyncStateStore {
  read(scope: SyncStateScope, db?: SyncStateDb): Promise<SyncStateSnapshot>;
  commit(scope: SyncStateScope, input: SyncStateCommit, db?: SyncStateDb): Promise<SyncStateCommitResult>;
  /** Fjerner markøren og merker raden ugyldig (`reason` er en kort kode: små bokstaver, tall og understrek). Bumper generasjonen, så en samtidig synk som leste den gamle tilstanden feiler ved commit. Neste vellykkede commit fjerner markeringen. */
  invalidate(scope: SyncStateScope, kind: SyncStateKind, reason: string, key?: string, db?: SyncStateDb): Promise<void>;
  freshness(scope: SyncStateScope): Promise<SyncFreshness>;
}

/** Kastes når tilstanden ikke kunne committes fordi en annen synk (eller en ugyldiggjøring) kom først. Kalleren ruller tilbake hele synk-transaksjonen. */
export class SyncStateConflictError extends Error {
  constructor() {
    super("sync_state_conflict");
    this.name = "SyncStateConflictError";
  }
}

/** Kastes når en verdi ikke kan lagres som tilstand (hemmelighetslignende markør, for lang verdi, ukjent type). Meldingen er en fast kode - aldri verdien. */
export class SyncStateRejectedError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "SyncStateRejectedError";
    this.code = code;
  }
}

/** Kort årsakskode for en ugyldiggjøring. Samme regel som CHECK-regelen i databasen. */
const REASON_CODE = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_CURSOR_CHARS = 2048;
const MAX_KEY_CHARS = 128;
/** Øvre grense for rader per kildeinstans (to listing-rader + sjekkpunkter). En kilde med flere enn dette har et løpsnavn-lekkasjeproblem, ikke et lagringsproblem. */
const MAX_STATE_ROWS = 500;

interface StateRow {
  state_kind: string;
  state_key: string;
  cursor_value: string | null;
  watermark_at: Date | null;
  watermark_exact: string | null;
  full_listing_at: Date | null;
  generation: number;
  invalidated_at: Date | null;
  invalid_reason: string | null;
  updated_at: Date;
}

function isStateKind(value: string): value is SyncStateKind {
  return (SYNC_STATE_KINDS as readonly string[]).includes(value);
}

/** Validerer det som skal lagres FØR noe går til databasen. Kaster `SyncStateRejectedError` med en fast kode. */
function assertStorable(input: Pick<SyncStateCommit, "kind" | "key" | "cursor">): string {
  if (!isStateKind(input.kind)) throw new SyncStateRejectedError("state_kind_unknown");
  const key = input.key ?? "";
  if (key.length > MAX_KEY_CHARS) throw new SyncStateRejectedError("state_key_too_long");
  if (input.kind === "listing_watermark" && input.cursor !== null) throw new SyncStateRejectedError("watermark_has_no_cursor");
  if (input.cursor !== null) {
    if (input.cursor.length === 0 || input.cursor.length > MAX_CURSOR_CHARS) throw new SyncStateRejectedError("cursor_length");
    // En leverandørmarkør er ugjennomsiktig, men skal aldri kunne bære et token inn i databasen: ligner den en hemmelighet, lagres den ikke (neste synk gjør en full lesing).
    if (scanForSecrets(input.cursor).findings.length > 0) throw new SyncStateRejectedError("cursor_secret_like");
  }
  return key;
}

/**
 * Kan denne markøren lagres? Nøyaktig reglene `commit` håndhever (lengde og hemmelighetsskann), så synk-tjenesten kan avgjøre det FØR skrivetransaksjonen: en ulagringsbar markør fra en kilde skal aldri få en hel synk (og dokumentene i den) til å rulle tilbake.
 * Ikke lagret = ingen markør = neste synk er en full listing.
 */
export function isStorableCursor(cursor: string): boolean {
  try {
    assertStorable({ kind: "listing_cursor", key: "", cursor });
    return true;
  } catch {
    return false;
  }
}

/** Postgres-implementasjonen. Én SELECT-metode (`selectState`) deles av `read` og `freshness`; `commit` og `invalidate` er rene skriveveier (RETURNING gir kun generasjonen). */
export class PgKnowledgeSyncStateStore implements KnowledgeSyncStateStore {
  constructor(private readonly pool: pg.Pool) {}

  private async inScope<T>(scope: SyncStateScope, db: SyncStateDb | undefined, fn: (db: SyncStateDb) => Promise<T>): Promise<T> {
    if (db !== undefined) return fn(db);
    return withMemoryTransaction(this.pool, scope.tenant_id, [scope.memory_space_id], (client) => fn(client));
  }

  private async selectState(scope: SyncStateScope, db: SyncStateDb | undefined): Promise<SyncStateRecord[]> {
    return this.inScope(scope, db, async (conn) => {
      const result = await conn.query(
        `SELECT state_kind, state_key, cursor_value, watermark_at, watermark_at::text AS watermark_exact, full_listing_at, generation, invalidated_at, invalid_reason, updated_at
         FROM knowledge_sync_state
         WHERE tenant_id = $1 AND memory_space_id = $2 AND source_type = $3 AND source_instance_id = $4
         ORDER BY state_kind, state_key
         LIMIT $5`,
        [scope.tenant_id, scope.memory_space_id, scope.source_type, scope.source_instance_id, MAX_STATE_ROWS]
      );
      const records: SyncStateRecord[] = [];
      for (const row of result.rows as StateRow[]) {
        // En rad med ukjent type (en nyere skjemaversjon) ignoreres: ukjent tilstand er aldri grunnlag for å hoppe over innhold.
        if (!isStateKind(row.state_kind)) continue;
        records.push({
          kind: row.state_kind,
          key: row.state_key,
          cursor: row.cursor_value,
          watermark_at: row.watermark_at,
          watermark_exact: row.watermark_exact,
          full_listing_at: row.full_listing_at,
          generation: row.generation,
          invalid: row.invalidated_at !== null && row.invalid_reason !== null ? { reason: row.invalid_reason, at: row.invalidated_at } : null,
          updated_at: row.updated_at
        });
      }
      return records;
    });
  }

  async read(scope: SyncStateScope, db?: SyncStateDb): Promise<SyncStateSnapshot> {
    return { rows: await this.selectState(scope, db) };
  }

  async commit(scope: SyncStateScope, input: SyncStateCommit, db?: SyncStateDb): Promise<SyncStateCommitResult> {
    const key = assertStorable(input);
    if (!Number.isInteger(input.expected_generation) || input.expected_generation < 0) throw new SyncStateRejectedError("generation_invalid");
    return this.inScope<SyncStateCommitResult>(scope, db, async (conn) => {
      const identity = [scope.tenant_id, scope.memory_space_id, scope.source_type, scope.source_instance_id, input.kind, key];
      if (input.expected_generation === 0) {
        // Raden skal ikke finnes: en samtidig førstegangs-commit vinner, den andre får ingen rad (DO NOTHING) og dermed `conflict`.
        const inserted = await conn.query(
          `INSERT INTO knowledge_sync_state
             (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key, cursor_value, watermark_at, full_listing_at, generation)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1)
           ON CONFLICT ON CONSTRAINT knowledge_sync_state_identity_key DO NOTHING
           RETURNING generation`,
          [...identity, input.cursor, input.watermark_at, input.full_listing_at]
        );
        return inserted.rowCount === 1 ? { ok: true, generation: 1 } : { ok: false, reason: "conflict" };
      }
      // Raden skal finnes med nøyaktig den generasjonen kalleren leste. Slettet (sletting av kilden) eller flyttet av en annen synk/ugyldiggjøring = ingen rad = `conflict`.
      const updated = await conn.query(
        `UPDATE knowledge_sync_state
         SET cursor_value = $7, watermark_at = $8, full_listing_at = $9, generation = generation + 1, invalidated_at = NULL, invalid_reason = NULL, updated_at = now()
         WHERE tenant_id = $1 AND memory_space_id = $2 AND source_type = $3 AND source_instance_id = $4 AND state_kind = $5 AND state_key = $6 AND generation = $10
         RETURNING generation`,
        [...identity, input.cursor, input.watermark_at, input.full_listing_at, input.expected_generation]
      );
      const row = updated.rows[0] as { generation: number } | undefined;
      return updated.rowCount === 1 && row !== undefined ? { ok: true, generation: row.generation } : { ok: false, reason: "conflict" };
    });
  }

  async invalidate(scope: SyncStateScope, kind: SyncStateKind, reason: string, key = "", db?: SyncStateDb): Promise<void> {
    if (!REASON_CODE.test(reason)) throw new SyncStateRejectedError("reason_invalid");
    assertStorable({ kind, key, cursor: null });
    await this.inScope(scope, db, async (conn) => {
      await conn.query(
        `INSERT INTO knowledge_sync_state
           (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key, cursor_value, generation, invalidated_at, invalid_reason)
         VALUES ($1,$2,$3,$4,$5,$6,NULL,1,now(),$7)
         ON CONFLICT ON CONSTRAINT knowledge_sync_state_identity_key
         DO UPDATE SET cursor_value = NULL, generation = knowledge_sync_state.generation + 1, invalidated_at = now(), invalid_reason = EXCLUDED.invalid_reason, updated_at = now()`,
        [scope.tenant_id, scope.memory_space_id, scope.source_type, scope.source_instance_id, kind, key, reason]
      );
    });
  }

  async freshness(scope: SyncStateScope): Promise<SyncFreshness> {
    const rows = await this.selectState(scope, undefined);
    const watermark = rows.find((row) => row.kind === "listing_watermark" && row.key === "");
    const cursor = rows.find((row) => row.kind === "listing_cursor" && row.key === "");
    // Den NYESTE ugyldig-markeringen på tvers av radene (en ugyldig delta-markør og et ugyldig sjekkpunkt skal begge synes).
    let invalid: SyncFreshness["invalid"] = null;
    for (const row of rows) {
      if (row.invalid !== null && (invalid === null || row.invalid.at.getTime() > Date.parse(invalid.at))) {
        invalid = { kind: row.kind, reason: row.invalid.reason, at: row.invalid.at.toISOString() };
      }
    }
    return {
      full_listing_at: watermark?.full_listing_at?.toISOString() ?? null,
      last_synced_at: watermark?.watermark_at?.toISOString() ?? null,
      invalid,
      has_delta_cursor: cursor !== undefined && cursor.cursor !== null,
      open_checkpoints: rows.filter((row) => row.kind === "ingest_checkpoint" && row.cursor !== null).length
    };
  }
}

/** Så mye en databaseklokke kan gå foran arbeiderens klokke uten at et målepunkt regnes som «i fremtiden» (`full_listing_at` settes av databasen, `now` kommer fra arbeideren). */
export const FULL_RESYNC_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Er en FULL innholdslesing forfalt? Ja når tilstanden er ugyldig, når det aldri har vært en full lesing, når den er eldre enn `hours` - og når tidspunktet ligger tydelig i fremtiden (mer enn `FULL_RESYNC_CLOCK_SKEW_MS`: klokken har gått bakover, alderen er
 * ukjent, og ukjent alder stoles ikke på). Leverandørens endringsmarkør er IKKE verifisert å endre seg ved HVER innholdsendring; den tvungne fulle lesingen er det som begrenser skaden hvis den ikke gjør det.
 */
export function isFullResyncDue(now: Date, fullListingAt: Date | null, invalid: boolean, hours: number): boolean {
  if (invalid || fullListingAt === null) return true;
  const ageMs = now.getTime() - fullListingAt.getTime();
  return !(ageMs >= -FULL_RESYNC_CLOCK_SKEW_MS && ageMs < hours * 3_600_000);
}

/**
 * Er en full lesing forfalt etter dette øyeblikksbildet av tilstanden? Samme regel som tjenesten bruker før hver synk; e-postinntaket i deler bruker den ÉN gang per løp (ikke per del: den første delen flytter ellers målepunktet, og de neste delene ville ikke lenger vært «forfalt»).
 */
export function isFullResyncDueFor(snapshot: SyncStateSnapshot, now: Date, hours: number = DEFAULT_FULL_RESYNC_HOURS): boolean {
  const watermark = findState(snapshot, "listing_watermark");
  const cursor = findState(snapshot, "listing_cursor");
  const invalid = (watermark?.invalid ?? null) !== null || (cursor?.invalid ?? null) !== null;
  return isFullResyncDue(now, watermark?.full_listing_at ?? null, invalid, hours);
}

/** Det tjenesten (og e-posthåndtereren) får: porten + intervallet. Utelatt = tilstanden er AV og synken er byte-lik før denne pakken. */
export interface KnowledgeSyncStateOptions {
  store: KnowledgeSyncStateStore;
  /** Timer mellom tvungne fulle innholdslesinger. Utelatt = 168. */
  full_resync_hours?: number;
  /** Sjekkpunkt som skrives i SAMME transaksjon som dokumentene i denne synken (e-postinntak i deler). Et sjekkpunkt er en ugjennomsiktig markør fra vår egen kode; `cursor: null` lukker sjekkpunktet (siste del). */
  checkpoint?: { key: string; cursor: string | null };
  /** Avgjort av KALLEREN én gang for et løp i flere deler: `true` = denne synken leser alt innhold uten versjonsgenvei, som en forfalt full lesing. Utelatt = tjenesten avgjør selv fra tilstanden (én enkelt synk). */
  force_full?: boolean;
  /** `false` = denne synken flytter aldri «siste fulle lesing», selv om den leste alt. Brukes av en løpsdel som ikke er den siste: kun siste del av et løp som var tvunget full, flytter målepunktet. Utelatt = flyttes når synken leste alt: ingen post feilet og ingen post ble forbigående hoppet over (RATE_LIMIT, TRANSIENT_NETWORK, SOURCE_UNAVAILABLE), slik som for markøren. */
  advance_full_listing?: boolean;
}

/** Fabrikk for worker: `off` gir `undefined` (ingen tilstand, ingen lesing/skriving av den nye tabellen eller kolonnen). */
export function knowledgeSyncStateFromEnv(env: Readonly<Record<string, string | undefined>>, pool: pg.Pool): KnowledgeSyncStateOptions | undefined {
  if (syncStateModeFromEnv(env) !== "on") return undefined;
  return { store: new PgKnowledgeSyncStateStore(pool), full_resync_hours: fullResyncHoursFromEnv(env) };
}
