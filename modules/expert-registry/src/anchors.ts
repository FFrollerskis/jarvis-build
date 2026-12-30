/**
 * WP-EX0b del b: REVISJONSANKRE. Hver publisering, tilbakekalling og ferskhetskontroll skriver i SAMME transaksjon en revisjonsrad i den append-only `audit_events` (kun SELECT og INSERT for runtime-rollen, trigger mot UPDATE/DELETE) med overgangens `seq`,
 * `entry_hash` og kjedens første `entry_hash` (genesis). Ankrene er et kjedehode-sjekkpunkt utenfor registertabellene: en skriver som setter slette-GUC-en og fjerner overgangsrader kan ikke fjerne ankrene. Regler:
 *  - et tilbakekallingsanker gjør versjonen tilbakekalt FOR ALLTID, også om radene fjernes og samme innhold registreres på nytt;
 *  - et anker for den NÅVÆRENDE kjeden (samme genesis) hvor raden på `seq` mangler eller har annet avtrykk, betyr at historikken er endret: alt om eksperten feiler lukket.
 * Ankrene LESES ALLTID FØR kjeden: en overgang og ankeret committes sammen, så et anker som er synlig betyr at raden er synlig i en senere lesing (motsatt rekkefølge ville gitt falske avvik under samtidige skrivinger).
 * Grensen: ankrene bor i samme database; en DBA som slår av triggerne kan endre begge (dokumentert som PARTIAL).
 */
export const ANCHOR_RECALL_TYPE = "expertise.version_recalled";
export const ANCHOR_TYPES = Object.freeze(["expertise.version_published", "expertise.version_recalled", "expertise.freshness_recorded"] as const);

export interface AnchorRow {
  readonly tenant_id: string;
  readonly type: string;
  readonly expert_id: string | null;
  readonly version_id: string | null;
  readonly seq: string | null;
  readonly entry_hash: string | null;
  readonly genesis_hash: string | null;
}

interface Checkpoint {
  readonly expert_id: string;
  readonly seq: string;
  readonly entry_hash: string;
  readonly genesis_hash: string;
}

export interface Anchors {
  /** version_id-er med et tilbakekallingsanker (endelig). */
  readonly recalled: ReadonlySet<string>;
  readonly checkpoints: readonly Checkpoint[];
}

const HEX64 = /^[a-f0-9]{64}$/;
const SEQ = /^[1-9][0-9]{0,17}$/;
const VERSION = /^exv1_[a-f0-9]{64}$/;

/** Rå revisjonsrader til ankre. En rad uten velformede felt teller ikke som sjekkpunkt (bare registeret skriver disse typene, og rader kan ikke endres), men et tilbakekallingsanker med en velformet versjons-ID strammer alltid. */
export function anchorsOf(rows: readonly AnchorRow[]): Anchors {
  const recalled = new Set<string>();
  const checkpoints: Checkpoint[] = [];
  for (const row of rows) {
    if (row.type === ANCHOR_RECALL_TYPE && row.version_id !== null && VERSION.test(row.version_id)) recalled.add(row.version_id);
    if (row.expert_id !== null && row.seq !== null && row.entry_hash !== null && row.genesis_hash !== null && SEQ.test(row.seq) && HEX64.test(row.entry_hash) && HEX64.test(row.genesis_hash)) {
      checkpoints.push({ expert_id: row.expert_id, seq: row.seq, entry_hash: row.entry_hash, genesis_hash: row.genesis_hash });
    }
  }
  return { recalled, checkpoints };
}

export interface AnchoredRow {
  readonly seq: string;
  readonly entry_hash: string;
}

/** Har eksperten et sjekkpunkt for DENNE kjeden som ikke stemmer (fjernet eller erstattet rad)? `chain` er sortert på `seq`. */
export function checkpointMismatch(anchors: Anchors, expertId: string, chain: readonly AnchoredRow[]): boolean {
  const genesis = chain[0]?.entry_hash;
  return anchors.checkpoints.some((c) => {
    if (c.expert_id !== expertId || c.genesis_hash !== genesis) return false;
    const row = chain[Number(c.seq) - 1];
    return row === undefined || row.seq !== c.seq || row.entry_hash !== c.entry_hash;
  });
}
