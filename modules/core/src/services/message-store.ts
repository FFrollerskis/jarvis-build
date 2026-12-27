import { randomUUID } from "node:crypto";
import type pg from "pg";
import { OWNER_STEP_UP_CHANNELS, type IdentityContext } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { assertOrgDirectWrite } from "./org-direct-write.ts";
import { scanForSecrets } from "./secret-scan.ts";

export type MessageRole = "user" | "assistant" | "system" | "tool";

export interface StoredMessage {
  message_id: string;
  role: MessageRole;
  content: string;
  created_at: string;
  /**
   * WP-N1 (Q-66, JARVIS-101): meldingen hører til en tur som var låst til SECRET_RESTRICTED (helse/finans, D-378) og skal behandles som SECRET_RESTRICTED uansett tekst.
   * Settes kun av samtalemotoren når begrenset-vakten (WP-N1-flagget, se `apps/api/src/restricted-context-guard.ts`) er på; eldre rader og alle rader med flagget AV er `false`. Kolonnen er enveis (migrasjon 140).
   */
  restricted: boolean;
  /**
   * WP-SECFIX5 (F3-3, P1/P2): raden ble til i en tur som var tainted av ubetrodd innhold (assistentsvar fra en tainted tur; jobbleveringer alltid, innholdet er verktøyoutput). Neste tur starter da tainted når raden er med i historikken
   * som sendes til modellen. Kolonnen settes kun ved INSERT (migrasjon 304). Valgfri i typen så falske lagre i tester kan utelate den (utelatt = ikke merket).
   */
  tainted?: boolean;
  /** WP-SECFIX5: kildene som taintet turen (verktøy-id-er `<tjeneste>.<handling>` eller `input:voice`), aldri rå tekst. Tom når raden ikke er merket. */
  taint_sources?: string[];
  /** WP-SECFIX5 (F9-1, P10): raden kommer fra talekanalen (`identity.channel === "voice"`) og er IKKE eier-skrevet tekst: en bevist enhet er ikke en bevist taler. */
  spoken?: boolean;
  /** WP-SECFIX16: kanalen raden ble skrevet på (kun andre kanaler enn eierflatene). `null`/utelatt = eierflate. */
  channel?: string | null;
  /** WP-SECFIX16: svaret bygger på data fra en tilkoblet tjeneste (migrasjon 315). */
  connector_data?: boolean;
  /** WP-SECFIX16: svaret ble til i en tur på SECRET_RESTRICTED, uansett begrenset-vakten (migrasjon 315). */
  turn_restricted?: boolean;
  /** WP-SECFIX21: brukerraden hører til en tur som ikke er ferdig avgjort (migrasjon 318). Behandles som begrenset på andre kanaler enn eierflatene. */
  turn_pending?: boolean;
  /** WP-SECFIX21: svaret hadde en annen turs uferdige rad i konteksten (migrasjon 318). Behandles som begrenset på andre kanaler enn eierflatene, men arves ikke av senere svar. */
  unsettled_context?: boolean;
}

/** WP-SECFIX5: proveniens ved lagring. `sources` er verktøy-id-ene som taintet turen (formen sjekkes i `save`; alt annet droppes - aldri rå tekst). Selve tilstedeværelsen av `taint` merker raden. */
export interface MessageTaint { sources: ReadonlyArray<string> }

/**
 * WP-SECFIX5b: valg for `history()`. Standard leser kun rader ETTER den nyeste «ny samtale»-grensen i sesjonen. `acrossReset: true` er KUN til låseavgjørelser (begrenset data løftes ikke av grensen):
 * radene «som om grensen aldri var gitt», dvs. uten kommandoradene og svaret rett etter hver av dem. Slike rader sendes ALDRI til en modell.
 */
export interface HistoryOptions { acrossReset?: boolean }

const TAINT_SOURCE_SHAPE = /^(?:[a-z0-9_-]{1,40}\.[a-z0-9_]{1,80}|input:[a-z]{1,16})$/;
const MAX_TAINT_SOURCES = 16;

/** Kilde-id-er som får lagres på raden: verktøy-id-form eller `input:<flate>`; sortert, uten duplikater, avgrenset. */
export function sanitizeTaintSources(sources: ReadonlyArray<unknown> | undefined): string[] {
  const out = new Set<string>();
  for (const source of Array.isArray(sources) ? sources : []) if (typeof source === "string" && TAINT_SOURCE_SHAPE.test(source)) out.add(source);
  return [...out].sort().slice(0, MAX_TAINT_SOURCES);
}

/** Sesjonshistorikk i Postgres under tenant-RLS. */
export class MessageStore {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * `opts.restricted` (WP-N1; alt unntatt `undefined`/`false` regnes som begrenset, fail-closed) lagrer meldingen som begrenset fra første stund (assistentsvar fra en låst tur). Uten valget er SQL-en og revisjonsraden NØYAKTIG som før N1 - kolonnen settes aldri
   * (standard `false`). Revisjonen bærer aldri innhold; en begrenset lagring har i tillegg `restricted: true` i nyttelasten.
   *
   * WP-SECFIX5 (P1, P10): `opts.taint` (alt unntatt `undefined`/`null`, fail-closed) merker raden `tainted` med kildene (verktøy-id-er, aldri rå tekst). `spoken` avledes IKKE av kalleren: raden er talt når `identity.channel` er `voice`
   * (kanalen kommer fra den autentiserte økten, ikke fra et valg kalleren kan glemme). En umerket rad fra en ikke-talt kanal har SQL og revisjonsrad NØYAKTIG som før.
   *
   * WP-SECFIX5b: `opts.contextReset` (KUN eksakt `true`: den sikre retningen er å beholde konteksten) gjør raden til en kontekstgrense («ny samtale»). Kun samtalemotoren setter den; databasen avviser den på alt annet enn
   * en skrevet, umerket brukerrad (migrasjon 314). En egen revisjonsrad `conversation.context_reset` (kun meldings-id) skrives i samme transaksjon.
   *
   * WP-SECFIX16 (migrasjon 315): `opts.connectorData` og `opts.turnRestricted` (fail-closed som over) bærer nivået videre i historikken. Kanalen avledes av `identity.channel` og lagres kun for andre kanaler enn eierflatene
   * (eierflatene har SQL og revisjonsrad NØYAKTIG som før; `NULL` = eierflate).
   *
   * WP-SECFIX21 (migrasjon 318): `opts.turnPending` (fail-closed som over) lagrer brukerraden som «ikke ferdig avgjort» til `settleTurn`. Kun samtalemotoren setter den. Den står ikke i revisjonsraden (en mellomtilstand).
   * `opts.unsettledContext` (fail-closed som over) merker et assistentsvar som hadde en annen turs uferdige rad i konteksten.
   */
  async save(identity: IdentityContext, role: MessageRole, content: string, opts: { restricted?: boolean; taint?: MessageTaint; contextReset?: boolean; connectorData?: boolean; turnRestricted?: boolean; turnPending?: boolean; unsettledContext?: boolean } = {}): Promise<string> {
    // WP-MC9 del d: en organisasjon uten skrivetilgang får ingen nye meldinger (lesing og økt er uendret); markeringene under (restricted m.m.) på allerede lagrede rader er ikke berørt.
    await assertOrgDirectWrite(identity.tenant_id, "chat_message");
    // Fiks-runde 1 (F-B4/I2): FAIL-CLOSED normalisering for JS-kallere uten TS-typer - ALT som ikke er `undefined`/`false` lagres begrenset (`"true"`, `1`, `null`, `{}` ...). Kun et eksplisitt valg om å IKKE begrense gir en vanlig rad.
    const restricted = opts?.restricted !== undefined && opts.restricted !== false;
    // WP-SECFIX5: fail-closed på samme måte - ethvert `taint`-valg (også et uten gyldige kilder) merker raden; `spoken` kommer fra kanalen.
    const tainted = opts?.taint !== undefined && opts.taint !== null;
    const taintSources = tainted ? sanitizeTaintSources(opts.taint?.sources as ReadonlyArray<unknown> | undefined) : [];
    const spoken = identity.channel === "voice";
    const contextReset = opts?.contextReset === true;
    // WP-SECFIX16: samme fail-closed normalisering; kanalen kommer fra den autentiserte økten, som `spoken`.
    const connectorData = opts?.connectorData !== undefined && opts.connectorData !== false;
    const turnRestricted = opts?.turnRestricted !== undefined && opts.turnRestricted !== false;
    const turnPending = opts?.turnPending !== undefined && opts.turnPending !== false;
    const unsettledContext = opts?.unsettledContext !== undefined && opts.unsettledContext !== false;
    const channel = OWNER_STEP_UP_CHANNELS.has(identity.channel) ? null : identity.channel;
    // WP-SEC2 (K7b, JARVIS-013): ALL meldingstekst (også assistent-/verktøy-/systemrader, ikke bare eierens) skannes før den lagres. Brukermeldingen er allerede redigert av samtalemotoren (idempotent); uten funn lagres teksten BYTE-IDENTISK.
    const scanned = scanForSecrets(content);
    const stored = scanned.text;
    const redactedKinds = scanned.findings.map((f) => f.kind);
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const messageId = `msg-${randomUUID()}`;
      if (tainted || spoken || contextReset || channel !== null || connectorData || turnRestricted || turnPending || unsettledContext) {
        // Kolonnelisten bygges av FASTE tekststykker (aldri av data); `restricted`-stykket er det samme som i den begrensede grenen under.
        const columns = ["message_id", "tenant_id", "session_id", "role", "content"];
        const values = ["$1", "$2", "$3", "$4", "$5"];
        const params: unknown[] = [messageId, identity.tenant_id, identity.session_id, role, stored];
        if (restricted) { columns.push("restricted"); values.push("true"); }
        if (tainted) { columns.push("tainted", "taint_sources"); values.push("true", `$${params.push(taintSources)}`); }
        if (spoken) { columns.push("spoken"); values.push("true"); }
        if (contextReset) { columns.push("context_reset"); values.push("true"); }
        if (channel !== null) { columns.push("channel"); values.push(`$${params.push(channel)}`); }
        if (connectorData) { columns.push("connector_data"); values.push("true"); }
        if (turnRestricted) { columns.push("turn_restricted"); values.push("true"); }
        if (turnPending) { columns.push("turn_pending"); values.push("true"); }
        if (unsettledContext) { columns.push("unsettled_context"); values.push("true"); }
        await client.query(`INSERT INTO messages (${columns.join(", ")}) VALUES (${values.join(", ")})`, params);
        await writeAudit(client, identity, {
          type: "message.saved",
          payload: {
            role, ...(restricted ? { restricted: true } : {}), ...(tainted ? { tainted: true, taint_sources: taintSources } : {}), ...(spoken ? { spoken: true } : {}),
            ...(connectorData ? { connector_data: true } : {}), ...(turnRestricted ? { turn_restricted: true } : {}), ...(unsettledContext ? { unsettled_context: true } : {}),
            ...(redactedKinds.length > 0 ? { secret_redacted: redactedKinds } : {})
          }
        });
        if (contextReset) await writeAudit(client, identity, { type: "conversation.context_reset", payload: { message_id: messageId } });
        return messageId;
      }
      if (restricted) {
        await client.query(
          `INSERT INTO messages (message_id, tenant_id, session_id, role, content, restricted)
           VALUES ($1, $2, $3, $4, $5, true)`,
          [messageId, identity.tenant_id, identity.session_id, role, stored]
        );
        await writeAudit(client, identity, { type: "message.saved", payload: { role, restricted: true, ...(redactedKinds.length > 0 ? { secret_redacted: redactedKinds } : {}) } });
        return messageId;
      }
      await client.query(
        `INSERT INTO messages (message_id, tenant_id, session_id, role, content)
         VALUES ($1, $2, $3, $4, $5)`,
        [messageId, identity.tenant_id, identity.session_id, role, stored]
      );
      await writeAudit(client, identity, { type: "message.saved", payload: { role, ...(redactedKinds.length > 0 ? { secret_redacted: redactedKinds } : {}) } });
      return messageId;
    });
  }

  /**
   * WP-N1: merker en allerede lagret melding som begrenset (brukermeldingen lagres FØR rutingen er kjent og merkes når en låst rute er avgjort). Idempotent og enveis: en melding som allerede er begrenset
   * endres ikke og gir ingen ny revisjonsrad. Gjelder KUN egen tenant (RLS + eksplisitt `tenant_id`) og egen sesjon (`identity.session_id`) - en annen tenants eller sesjons melding berøres aldri.
   * Returnerer `true` når meldingen finnes i egen tenant/sesjon og nå er (eller allerede var) begrenset, `false` når den ikke finnes der. Revisjonen bærer kun meldings-id-en, aldri innhold.
   */
  async markRestricted(identity: IdentityContext, messageId: string): Promise<boolean> {
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const updated = await client.query(
        `UPDATE messages SET restricted = true
          WHERE message_id = $1 AND tenant_id = $2 AND session_id = $3 AND restricted = false`,
        [messageId, identity.tenant_id, identity.session_id]
      );
      if ((updated.rowCount ?? 0) > 0) {
        await writeAudit(client, identity, { type: "message.restricted_marked", payload: { message_id: messageId } });
        return true;
      }
      const existing = await client.query(
        `SELECT 1 FROM messages WHERE message_id = $1 AND tenant_id = $2 AND session_id = $3`,
        [messageId, identity.tenant_id, identity.session_id]
      );
      return (existing.rowCount ?? 0) > 0;
    });
  }

  /**
   * WP-SECFIX16: samme som `markRestricted`, for `turn_restricted` (uansett begrenset-vakten). Idempotent og enveis, kun egen tenant og sesjon, revisjon kun med meldings-id-en.
   * Returnerer `true` når meldingen finnes i egen tenant/sesjon og nå er (eller allerede var) merket, `false` når den ikke finnes der.
   */
  async markTurnRestricted(identity: IdentityContext, messageId: string): Promise<boolean> {
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const updated = await client.query(
        `UPDATE messages SET turn_restricted = true
          WHERE message_id = $1 AND tenant_id = $2 AND session_id = $3 AND turn_restricted = false`,
        [messageId, identity.tenant_id, identity.session_id]
      );
      if ((updated.rowCount ?? 0) > 0) {
        await writeAudit(client, identity, { type: "message.turn_restricted_marked", payload: { message_id: messageId } });
        return true;
      }
      const existing = await client.query(
        `SELECT 1 FROM messages WHERE message_id = $1 AND tenant_id = $2 AND session_id = $3`,
        [messageId, identity.tenant_id, identity.session_id]
      );
      return (existing.rowCount ?? 0) > 0;
    });
  }

  /**
   * WP-SECFIX21: turen brukerraden hører til er ferdig avgjort (`turn_pending` true -> false; enveis, migrasjon 318). Kun egen tenant og sesjon. Ingen revisjonsrad (merket er en intern mellomtilstand) og ingen lås utover radens.
   * Returnerer `true` når raden finnes i egen tenant og sesjon.
   */
  async settleTurn(identity: IdentityContext, messageId: string): Promise<boolean> {
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const updated = await client.query(
        `UPDATE messages SET turn_pending = false
          WHERE message_id = $1 AND tenant_id = $2 AND session_id = $3`,
        [messageId, identity.tenant_id, identity.session_id]
      );
      return (updated.rowCount ?? 0) > 0;
    });
  }

  /**
   * De siste `limit` meldingene i sesjonen, eldste først. WP-SECFIX5b: kun rader ETTER den nyeste «ny samtale»-grensen (kommandoraden regnes ikke med); alt kontekstbygging går gjennom denne. Ingenting slettes.
   * `acrossReset: true` (kun til låseavgjørelser, se `HistoryOptions`) leser på tvers av grensene, uten kommandoradene og svaret rett etter hver av dem. Begge former ligger i ÉN setning hver, uten nye utdatakolonner.
   * Grensen kuttes i koden (radene kommer nyeste først), ikke med en delspørring: en delspørring i WHERE måtte lese og forkaste alle radene bak en nylig grense.
   */
  async history(identity: IdentityContext, limit = 20, opts: HistoryOptions = {}): Promise<StoredMessage[]> {
    if (opts.acrossReset === true) return this.historyAcrossResets(identity, limit);
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const result = await client.query(
        `SELECT message_id, role, content, created_at, restricted, tainted, taint_sources, spoken, context_reset, channel, connector_data, turn_restricted, turn_pending, unsettled_context FROM messages
         WHERE session_id = $1 ORDER BY created_at DESC, message_id DESC LIMIT $2`,
        [identity.session_id, limit]
      );
      const newest = result.rows as Array<StoredMessage & { context_reset?: boolean }>;
      const boundary = newest.findIndex((row) => row.context_reset === true);
      return (boundary === -1 ? newest : newest.slice(0, boundary)).reverse().map(({ context_reset: _reset, ...row }) => row);
    });
  }

  private async historyAcrossResets(identity: IdentityContext, limit: number): Promise<StoredMessage[]> {
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      // Dobbelt vindu: hver «ny samtale» tar to rader (kommando og kvittering) som fjernes. Det holder for inntil `limit`/2 slike utvekslinger blant de nyeste radene; flere gir færre eldre rader, og etter `limit` på rad er ingen igjen.
      const result = await client.query(
        `SELECT message_id, role, content, created_at, restricted, tainted, taint_sources, spoken, context_reset, channel, connector_data, turn_restricted, turn_pending, unsettled_context FROM messages
         WHERE session_id = $1 ORDER BY created_at DESC, message_id DESC LIMIT $2`,
        [identity.session_id, limit * 2]
      );
      const rows = (result.rows as Array<StoredMessage & { context_reset: boolean }>).reverse();
      // Kvitteringen (svaret rett etter kommandoen) er umerket; en merket eller begrenset rad på den plassen (f.eks. en jobblevering) er en vanlig rad og tas med.
      const isReceipt = (row: StoredMessage, index: number): boolean => row.role === "assistant" && rows[index - 1]?.context_reset === true && row.restricted !== true && row.tainted !== true;
      const kept = rows.filter((row, index) => !row.context_reset && !isReceipt(row, index));
      return kept.slice(-limit).map(({ context_reset: _reset, ...row }) => row);
    });
  }

  /** WP-SECFIX5b: tidspunktet (tekst, full presisjon) for den nyeste grensen i egen sesjon og tenant, eller `null`. Brukes til å holde minneepisoder fra før grensen ute av kontekstblokken. */
  async lastContextReset(identity: IdentityContext): Promise<string | null> {
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const result = await client.query(
        "SELECT created_at::text AS at FROM messages WHERE session_id = $1 AND tenant_id = $2 AND context_reset ORDER BY created_at DESC, message_id DESC LIMIT 1",
        [identity.session_id, identity.tenant_id]
      );
      return (result.rows[0] as { at: string } | undefined)?.at ?? null;
    });
  }
}
