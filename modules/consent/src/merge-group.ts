import type pg from "pg";
import type { ConsentDecision, ConsentPurpose } from "./types.ts";

/**
 * WP-JX4b: samtykke over merge-gruppen. `consent_decisions` er append-only og flyttes ALDRI ved en sammenslåing; tilstanden løses i stedet over kontaktene som `business_merge_ledger` (migrasjon 226) knytter sammen.
 * Drevet av ledgeren, uavhengig av flagg: en kontakt som ALDRI har vært med i en sammenslåing bruker nøyaktig spørringen fra før. Strengeste vinner, og en sammenslåing gir aldri nytt samtykke:
 *  1. er nyeste beslutning for NOEN i den aktive gruppen trukket, nektet eller utløpt, gjelder den (rekkefølge: trukket, nektet, utløpt; deretter nyeste);
 *  2. en tilbaketrekking eller et avslag registrert mens to kontakter var ÉN post, gjelder begge også etter at de er delt opp, til kontakten selv får en ny beslutning (et oppslag på e-post under sammenslåingen går til
 *     den aktive kontakten, så uten dette ville en tilbaketrekking fra den andre forsvunnet ved split);
 *  3. ellers gjelder «gitt» bare når ALLE i gruppen har gitt, eller når den aktive kontaktens samtykke er registrert ETTER den siste sammenslåingen (et nytt, uttrykkelig samtykke for den samlede posten);
 *  4. ellers finnes det ikke noe samtykke (UNKNOWN_NOT_CONFIGURED).
 */

export interface ConsentResolution {
  latest: ConsentDecision | null;
  /** Kort tillegg til begrunnelsen når svaret påvirkes av en sammenslåing; `null` uten. */
  note: string | null;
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

/** Alle sammenslåinger (også oppdelte) i kontaktens sammenhengende historikk. UNION (ikke UNION ALL) gjør at rekursjonen alltid stopper. */
const HISTORY_SQL = `WITH RECURSIVE history AS (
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
const restriction = (d: ConsentDecision, now: number): number | null => (d.state === "withdrawn" ? 0 : d.state === "denied" ? 1 : isExpired(d, now) ? 2 : null);

/** Nyeste beslutning som GJELDER kontakten: dens egen, eller - når den er eller har vært sammenslått - den strengeste etter reglene over. */
export async function resolveConsent(client: pg.PoolClient, tenantId: string, contactId: string, purpose: ConsentPurpose): Promise<ConsentResolution> {
  const edges = (await client.query(HISTORY_SQL, [tenantId, contactId])).rows.map((r: { source_id: string; target_id: string; since: string; until: string | null }): Edge => ({
    source_id: r.source_id, target_id: r.target_id, since: Number(r.since), until: r.until === null ? null : Number(r.until)
  }));
  if (edges.length === 0) {
    const { rows } = await client.query(
      `SELECT * FROM consent_decisions
         WHERE tenant_id = $1 AND contact_id = $2 AND purpose = $3
         ORDER BY recorded_at DESC, seq DESC LIMIT 1`,
      [tenantId, contactId, purpose]
    );
    return { latest: (rows[0] as ConsentDecision | undefined) ?? null, note: null };
  }
  const everyone = [...new Set(edges.flatMap((e) => [e.source_id, e.target_id]))];
  // Nyeste først (samme rekkefølge som enkeltoppslaget).
  const decisions: Decided[] = (await client.query(
    `SELECT *, (EXTRACT(EPOCH FROM recorded_at) * 1000000)::int8 AS recorded_us FROM consent_decisions
      WHERE tenant_id = $1 AND contact_id = ANY($2::text[]) AND purpose = $3 ORDER BY recorded_at DESC, seq DESC`,
    [tenantId, everyone, purpose]
  )).rows.map((r: ConsentDecision & { recorded_us: string }, order: number) => {
    const { recorded_us, ...row } = r;
    return { row: row as ConsentDecision, at: Number(recorded_us), order };
  });
  const members = together(edges, contactId, null);
  const latestOf = (id: string): Decided | undefined => decisions.find((d) => d.row.contact_id === id);
  const now = Date.now();

  const restricting: Decided[] = [];
  for (const member of members) {
    const own = latestOf(member);
    if (own !== undefined && restriction(own.row, now) !== null) restricting.push(own);
    for (const d of decisions) {
      const other = d.row.contact_id;
      if (other === member || (d.row.state !== "withdrawn" && d.row.state !== "denied")) continue;
      // Medlemmet har en nyere egen beslutning, de var ikke én post da, eller den andre har endret den mens de fortsatt var det.
      if (own !== undefined && own.order < d.order) continue;
      if (!together(edges, member, d.at).includes(other)) continue;
      if (decisions.some((e) => e.row.contact_id === other && e.order < d.order && together(edges, member, e.at).includes(other))) continue;
      restricting.push(d);
    }
  }
  restricting.sort((a, b) => (restriction(a.row, now) as number) - (restriction(b.row, now) as number) || a.order - b.order);
  const strongest = restricting[0];
  if (strongest !== undefined) {
    const owner = strongest.row.contact_id;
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
  const own = roots.length === 1 ? latestOf(roots[0] as string) : undefined;
  const everyoneGranted = members.every((m) => latestOf(m) !== undefined);
  if (own !== undefined && (everyoneGranted || own.at > mergedAt)) {
    return { latest: own.row, note: own.row.contact_id === contactId ? null : "samtykket er registrert på den aktive kontakten i samme sammenslåtte gruppe" };
  }
  return { latest: null, note: members.some((m) => latestOf(m) !== undefined) ? "sammenslåtte kontakter: et samtykke fra én av dem utvides ikke til de andre" : null };
}
