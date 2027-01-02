import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { ConsentDecision, ConsentPurpose } from "./types.ts";

/**
 * WP-JX4b: samtykke over merge-gruppen. `consent_decisions` er append-only og flyttes ALDRI ved en sammenslåing; tilstanden løses i stedet over kontaktene som `business_merge_ledger` (migrasjon 226) knytter sammen.
 * Drevet av ledgeren, uavhengig av flagg: en kontakt som ALDRI har vært med i en sammenslåing bruker nøyaktig spørringen fra før. Strengeste vinner, og en sammenslåing gir aldri nytt samtykke:
 *  1. er nyeste beslutning for NOEN i den aktive gruppen trukket, nektet eller utløpt, gjelder den (rekkefølge: trukket, nektet, utløpt; deretter nyeste);
 *  2. en tilbaketrekking eller et avslag registrert mens to kontakter var ÉN post, gjelder begge også etter at de er delt opp, til kontakten selv får en ny beslutning (et oppslag på e-post under sammenslåingen går til
 *     den aktive kontakten, så uten dette ville en tilbaketrekking fra den andre forsvunnet ved split). Den andre kan selv endre det: varig bare mens de har vært ett uten opphold siden beslutningen, og i en senere
 *     sammenslåing bare så lenge de er ett;
 *  3. ellers gjelder «gitt» bare når ALLE i gruppen har gitt, eller når den aktive kontaktens samtykke er registrert ETTER den siste sammenslåingen (et nytt, uttrykkelig samtykke for den samlede posten);
 *  4. ellers finnes det ikke noe samtykke (UNKNOWN_NOT_CONFIGURED).
 *
 * En oppdeling skriver i tillegg regel 2 ut som egne, restriktive beslutninger på de to kontaktene (`recordSplitRestrictions`), så en lesing som bare ser kontaktens egne rader (eldre kode) gir samme svar. Kopiene
 * teller kun som kontaktens egen beslutning: de er aldri selv kilder for regel 2 (da ville de spredt seg til kontakter som aldri var én post med den som trakk). Slås de to sammen igjen og den andre DERETTER tar en
 * nyere, uttrykkelig beslutning, teller kopien ikke mens de fortsatt er én post (`withoutOverruledCopies`); selve sammenslåingen opphever aldri en kopi.
 */

export interface ConsentResolution {
  latest: ConsentDecision | null;
  /** Kort tillegg til begrunnelsen når svaret påvirkes av en sammenslåing; `null` uten. */
  note: string | null;
}

/** `evidence.origin` på beslutningene en oppdeling skriver. Reservert: `ConsentService.recordConsentDecision` avviser verdien fra andre. */
export const SPLIT_COPY_ORIGIN = "crm_merge_split";
export const isSplitCopy = (evidence: unknown): boolean => typeof evidence === "object" && evidence !== null && (evidence as { origin?: unknown }).origin === SPLIT_COPY_ORIGIN;

export interface SplitRestrictionInput {
  tenant_id: string;
  memory_space_id: string;
  merge_id: string;
  split_id: string;
  /** Kilden og målet i oppdelingen. */
  contact_ids: readonly string[];
  actor_person_id: string;
}

export interface SplitRestriction {
  decision_id: string;
  contact_id: string;
  purpose: ConsentPurpose;
  state: "withdrawn" | "denied";
}

interface Edge {
  source_id: string;
  target_id: string;
  /** Mikrosekunder siden epoke (presist nok til å ordne en beslutning mot en sammenslåing). */
  since: number;
  /** `null` = fortsatt sammenslått. */
  until: number | null;
}

interface Decided {
  row: ConsentDecision;
  at: number;
  /** Plass i rekkefølgen nyeste først (lavere = nyere). */
  order: number;
}

/** Alle sammenslåinger (også oppdelte) i kontaktens sammenhengende historikk. UNION (ikke UNION ALL) gjør at rekursjonen alltid stopper. NOT MATERIALIZED: ellers leses ALLE tenantens sammenslåinger ved hver vurdering. */
const HISTORY_SQL = `WITH RECURSIVE history AS NOT MATERIALIZED (
    SELECT m.source_id, m.target_id, (EXTRACT(EPOCH FROM m.created_at) * 1000000)::int8 AS since, (EXTRACT(EPOCH FROM s.created_at) * 1000000)::int8 AS until
      FROM business_merge_ledger m
      LEFT JOIN business_merge_ledger s ON s.tenant_id = m.tenant_id AND s.reverses_merge_id = m.merge_id
     WHERE m.tenant_id = $1 AND m.entity_type = 'contact' AND m.action = 'merge'
  ), edges AS (
    SELECT * FROM history WHERE source_id = $2 OR target_id = $2
    UNION
    SELECT h.* FROM edges e JOIN history h ON h.source_id IN (e.source_id, e.target_id) OR h.target_id IN (e.source_id, e.target_id)
  )
  SELECT source_id, target_id, since, until FROM edges`;

async function mergeEdges(client: pg.PoolClient, tenantId: string, contactId: string): Promise<Edge[]> {
  return (await client.query(HISTORY_SQL, [tenantId, contactId])).rows.map((r: { source_id: string; target_id: string; since: string; until: string | null }): Edge => ({
    source_id: r.source_id, target_id: r.target_id, since: Number(r.since), until: r.until === null ? null : Number(r.until)
  }));
}

const contactsOf = (edges: readonly Edge[]): string[] => [...new Set(edges.flatMap((e) => [e.source_id, e.target_id]))];

/** Kontaktenes beslutninger for formålet, nyeste først (samme rekkefølge som enkeltoppslaget). */
async function decisionsOf(client: pg.PoolClient, tenantId: string, contactIds: readonly string[], purpose: ConsentPurpose): Promise<Decided[]> {
  return (await client.query(
    `SELECT *, (EXTRACT(EPOCH FROM recorded_at) * 1000000)::int8 AS recorded_us FROM consent_decisions
      WHERE tenant_id = $1 AND contact_id = ANY($2::text[]) AND purpose = $3 ORDER BY recorded_at DESC, seq DESC`,
    [tenantId, contactIds, purpose]
  )).rows.map((r: ConsentDecision & { recorded_us: string }, order: number) => {
    const { recorded_us, ...row } = r;
    return { row: row as ConsentDecision, at: Number(recorded_us), order };
  });
}

/** Kontaktene som var (`at`) eller er (`at = null`) én post med `start`. */
function together(edges: readonly Edge[], start: string, at: number | null): string[] {
  const live = edges.filter((e) => (at === null ? e.until === null : e.since < at && (e.until === null || at < e.until)));
  const members = [start];
  for (let i = 0; i < members.length; i += 1) {
    for (const e of live) {
      const other = e.source_id === members[i] ? e.target_id : e.target_id === members[i] ? e.source_id : null;
      if (other !== null && !members.includes(other)) members.push(other);
    }
  }
  return members;
}

const isExpired = (d: ConsentDecision, now: number): boolean => d.expires_at !== null && new Date(d.expires_at).getTime() < now;
const isRefusal = (d: ConsentDecision): boolean => d.state === "withdrawn" || d.state === "denied";
const restriction = (d: ConsentDecision, now: number): number | null => (d.state === "withdrawn" ? 0 : d.state === "denied" ? 1 : isExpired(d, now) ? 2 : null);
const latestOf = (decisions: readonly Decided[], contactId: string): Decided | undefined => decisions.find((d) => d.row.contact_id === contactId);
const byStrength = (now: number) => (a: Decided, b: Decided): number => (restriction(a.row, now) as number) - (restriction(b.row, now) as number) || a.order - b.order;

/** Regel 2: tilbaketrekkingene og avslagene som ble registrert mens `member` og en annen kontakt var én post, og som fortsatt gjelder `member`. */
function carriedTo(member: string, edges: readonly Edge[], decisions: readonly Decided[]): Decided[] {
  const own = latestOf(decisions, member);
  const active = edges.filter((e) => e.until === null);
  return decisions.filter((d) => {
    const other = d.row.contact_id;
    if (other === member || !isRefusal(d.row) || isSplitCopy(d.row.evidence)) return false;
    // Medlemmet har en nyere egen beslutning, eller de var ikke én post da.
    if (own !== undefined && own.order < d.order) return false;
    if (!together(edges, member, d.at).includes(other)) return false;
    // Den andre har endret den: mens de fortsatt var ett uten opphold siden (varig), eller i den NÅVÆRENDE sammenslåingen (bare så lenge de er ett). En senere, avsluttet sammenslåing teller ikke - medlemmet har
    // aldri selv tatt en ny beslutning.
    return !decisions.some((e) => {
      if (e.row.contact_id !== other || e.order >= d.order || isSplitCopy(e.row.evidence)) return false;
      // `together` krever at leddene fortsatt gjelder ved `e`; filteret her at de fantes alt ved `d`.
      const sinceBefore = edges.filter((x) => x.since < d.at);
      return together(sinceBefore, member, e.at).includes(other) || together(active, member, e.at).includes(other);
    });
  });
}

/**
 * En oppdelingskopi gjenspeiler den ANDRES beslutning. Er de to én post igjen, og har den andre tatt en nyere, uttrykkelig beslutning MENS de har vært det uten opphold, teller kopien ikke: eierens nyeste valg
 * på den samlede posten overstyres aldri av en avledet rad. Ellers (adskilt, eller ingen slik beslutning) gjelder kopien som kontaktens egen. En beslutning fra en tidligere, avsluttet sammenslåing teller ikke:
 * da kunne en ny sammenslåing opphevet en restriksjon.
 */
function withoutOverruledCopies(edges: readonly Edge[], decisions: readonly Decided[]): Decided[] {
  // Kun de AKTIVE sammenslåingene: at de binder paret sammen på beslutningens tidspunkt betyr at de har vært én post siden da.
  const active = edges.filter((e) => e.until === null);
  return decisions.filter((copy) => {
    if (!isSplitCopy(copy.row.evidence)) return true;
    const from = (copy.row.evidence as { from_contact_id?: unknown }).from_contact_id;
    const holder = copy.row.contact_id;
    if (typeof from !== "string") return true;
    return !decisions.some((e) => e.row.contact_id === from && e.order < copy.order && !isSplitCopy(e.row.evidence) && together(active, holder, e.at).includes(from));
  });
}

/** Nyeste beslutning som GJELDER kontakten: dens egen, eller - når den er eller har vært sammenslått - den strengeste etter reglene over. */
export async function resolveConsent(client: pg.PoolClient, tenantId: string, contactId: string, purpose: ConsentPurpose): Promise<ConsentResolution> {
  const edges = await mergeEdges(client, tenantId, contactId);
  if (edges.length === 0) {
    const { rows } = await client.query(
      `SELECT * FROM consent_decisions
         WHERE tenant_id = $1 AND contact_id = $2 AND purpose = $3
         ORDER BY recorded_at DESC, seq DESC LIMIT 1`,
      [tenantId, contactId, purpose]
    );
    return { latest: (rows[0] as ConsentDecision | undefined) ?? null, note: null };
  }
  const decisions = withoutOverruledCopies(edges, await decisionsOf(client, tenantId, contactsOf(edges), purpose));
  const members = together(edges, contactId, null);
  const now = Date.now();

  const restricting: Decided[] = [];
  for (const member of members) {
    const own = latestOf(decisions, member);
    if (own !== undefined && restriction(own.row, now) !== null) restricting.push(own);
    restricting.push(...carriedTo(member, edges, decisions));
  }
  const strongest = restricting.sort(byStrength(now))[0];
  if (strongest !== undefined) {
    const owner = strongest.row.contact_id;
    if (isSplitCopy(strongest.row.evidence)) {
      return { latest: strongest.row, note: "beslutningen ble registrert på en annen kontakt mens de var sammenslått og er videreført ved oppdelingen" };
    }
    return {
      latest: strongest.row,
      note: owner === contactId ? null : members.includes(owner)
        ? "beslutningen er registrert på en annen kontakt i samme sammenslåtte gruppe"
        : "beslutningen ble registrert på en annen kontakt mens de var sammenslått, og gjelder til kontakten har en egen ny beslutning"
    };
  }

  const groupEdges = edges.filter((e) => e.until === null && members.includes(e.source_id));
  const roots = members.filter((m) => !groupEdges.some((e) => e.source_id === m));
  const mergedAt = Math.max(0, ...groupEdges.map((e) => e.since));
  const own = roots.length === 1 ? latestOf(decisions, roots[0] as string) : undefined;
  const everyoneGranted = members.every((m) => latestOf(decisions, m) !== undefined);
  if (own !== undefined && (everyoneGranted || own.at > mergedAt)) {
    return { latest: own.row, note: own.row.contact_id === contactId ? null : "samtykket er registrert på den aktive kontakten i samme sammenslåtte gruppe" };
  }
  return { latest: null, note: members.some((m) => latestOf(decisions, m) !== undefined) ? "sammenslåtte kontakter: et samtykke fra én av dem utvides ikke til de andre" : null };
}

/**
 * Kjøres i oppdelingens transaksjon, ETTER at oppdelingsraden er skrevet (ledgeren viser da sammenslåingen som avsluttet). For hver av kontaktene og hvert formål: en tilbaketrekking eller et avslag som etter regel 2
 * følger kontakten fra en kontakt den ikke lenger deler post med, skrives som ny, egen beslutning (kun `withdrawn`/`denied`, aldri et samtykke; append-only; opphavet står i `evidence`). Har kontakten alt en egen
 * nyeste beslutning som er trukket eller nektet, er det ingenting å skrive. `recorded_at` settes til skrivetidspunktet (kolonnens standard er transaksjonens start, som er FØR oppdelingsraden).
 */
export async function recordSplitRestrictions(client: pg.PoolClient, input: SplitRestrictionInput): Promise<SplitRestriction[]> {
  const written: SplitRestriction[] = [];
  for (const contactId of input.contact_ids) {
    const edges = await mergeEdges(client, input.tenant_id, contactId);
    const everyone = contactsOf(edges);
    const stillTogether = together(edges, contactId, null);
    const purposes = (await client.query(
      "SELECT DISTINCT purpose FROM consent_decisions WHERE tenant_id = $1 AND contact_id = ANY($2::text[]) ORDER BY purpose", [input.tenant_id, everyone]
    )).rows as Array<{ purpose: ConsentPurpose }>;
    for (const { purpose } of purposes) {
      const decisions = await decisionsOf(client, input.tenant_id, everyone, purpose);
      const own = latestOf(decisions, contactId);
      if (own !== undefined && isRefusal(own.row)) continue;
      const from = carriedTo(contactId, edges, decisions).filter((d) => !stillTogether.includes(d.row.contact_id)).sort(byStrength(Date.now()))[0]?.row;
      if (from === undefined) continue;
      const decision_id = `cst-dec-${randomUUID()}`;
      await client.query(
        `INSERT INTO consent_decisions
           (decision_id, tenant_id, memory_space_id, contact_id, purpose, state, legal_basis, evidence, policy_version, actor_person_id, expires_at, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, clock_timestamp())`,
        [
          decision_id, input.tenant_id, input.memory_space_id, contactId, purpose, from.state, from.legal_basis,
          JSON.stringify({ origin: SPLIT_COPY_ORIGIN, merge_id: input.merge_id, split_id: input.split_id, from_contact_id: from.contact_id, from_decision_id: from.decision_id }),
          from.policy_version, input.actor_person_id
        ]
      );
      written.push({ decision_id, contact_id: contactId, purpose, state: from.state as "withdrawn" | "denied" });
    }
  }
  return written;
}
