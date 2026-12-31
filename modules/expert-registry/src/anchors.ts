/**
 * WP-EX0b del b: REVISJONSANKRE. Hver publisering, tilbakekalling og ferskhetskontroll skriver i SAMME transaksjon en revisjonsrad i den append-only `audit_events` (kun SELECT og INSERT for runtime-rollen, trigger mot UPDATE/DELETE) med overgangens `seq`,
 * `entry_hash` og kjedens første `entry_hash` (genesis). Ankrene er et kjedehode-sjekkpunkt utenfor registertabellene: en skriver som setter slette-GUC-en og fjerner overgangsrader kan ikke fjerne ankrene. Regler:
 *  - et tilbakekallingsanker gjør versjonen tilbakekalt FOR ALLTID, også om radene fjernes og samme innhold registreres på nytt;
 *  - et anker for den NÅVÆRENDE kjeden (samme genesis) hvor raden på `seq` mangler eller har annet avtrykk, betyr at historikken er endret: alt om eksperten feiler lukket.
 * Ankrene LESES ALLTID FØR kjeden: en overgang og ankeret committes sammen, så et anker som er synlig betyr at raden er synlig i en senere lesing (motsatt rekkefølge ville gitt falske avvik under samtidige skrivinger).
 * FORM (fiks-runde 1): ankeret er et eget objekt `payload.anchor` med KUN TALL: 256-bits referanser (ekspert, versjon, overgangens avtrykk, kjedens genesis) som åtte uint32, pluss `seq`. `writeAudit` skanner alle nyttelaster for hemmeligheter og redigerer
 * STRENGER, også søsken-strenger limt sammen (en ekspert-id som `sk-law` eller `law-bearer` redigerte ankerfeltene bort, stille); tall redigeres aldri etter form, så ankeret overlever uansett hva id-en heter. Skrivestien leser i tillegg ankeret tilbake
 * (`writeAnchoredAudit`), så en framtidig skannerregel oppdages i stedet for å gi en stille tapt sjekk.
 * Grensen: ankrene bor i samme database; en DBA som slår av triggerne kan endre begge (dokumentert som PARTIAL).
 */
import { sha256Hex } from "./expertise-adapter.ts";

export const ANCHOR_RECALL_TYPE = "expertise.version_recalled";
export const ANCHOR_TYPES = Object.freeze(["expertise.version_published", "expertise.version_recalled", "expertise.freshness_recorded"] as const);

const EXPERT_REF_DOMAIN = "jarvis.expertise.anchor-expert/v1";

/** Ankeret slik det står i revisjonsnyttelasten: kun tall og lister av tall. */
export interface AnchorRecord {
  readonly expert: readonly number[];
  readonly version: readonly number[];
  readonly seq: number;
  readonly entry: readonly number[];
  readonly genesis: readonly number[];
}

export interface AnchorRow {
  readonly tenant_id: string;
  readonly type: string;
  /** `payload.anchor` slik databasen ga det (ukjent form: `anchorsOf` leser det strengt). */
  readonly anchor: unknown;
}

interface Checkpoint {
  readonly expert_ref: string;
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
const SEQ = /^[1-9][0-9]{0,15}$/;
const VERSION = /^exv1_[a-f0-9]{64}$/;

const wordsOf = (hex: string): number[] => Array.from({ length: 8 }, (_, i) => Number.parseInt(hex.slice(i * 8, i * 8 + 8), 16));

const expertDigest = (expertId: string): string => sha256Hex(`${EXPERT_REF_DOMAIN}\n${expertId}`);

/** Referansen ankerradene for en ekspert filtreres på (aldri selve id-en). */
export const expertRef = (expertId: string): number[] => wordsOf(expertDigest(expertId));

export interface AnchorInput {
  readonly expert_id: string;
  readonly version_id: string;
  readonly seq: string;
  readonly entry_hash: string;
  /** Kjedens FØRSTE avtrykk. */
  readonly genesis_hash: string;
}

/** Ankeret for en overgang. Verdiene kommer fra registerets egne rader: en ugyldig form er en programmeringsfeil (kastes, aldri et halvt anker). */
export function anchorRecord(input: AnchorInput): AnchorRecord {
  const seq = SEQ.test(input.seq) ? Number(input.seq) : Number.NaN;
  if (!VERSION.test(input.version_id) || !HEX64.test(input.entry_hash) || !HEX64.test(input.genesis_hash) || !Number.isSafeInteger(seq)) throw new Error("anchor_input_invalid");
  return { expert: expertRef(input.expert_id), version: wordsOf(input.version_id.slice(5)), seq, entry: wordsOf(input.entry_hash), genesis: wordsOf(input.genesis_hash) };
}

const hexOf = (value: unknown): string | null =>
  Array.isArray(value) && value.length === 8 && value.every((word) => typeof word === "number" && Number.isInteger(word) && word >= 0 && word <= 0xffff_ffff)
    ? (value as number[]).map((word) => word.toString(16).padStart(8, "0")).join("")
    : null;

const recordOf = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** Rå revisjonsrader til ankre. En rad uten velformede felt teller ikke som sjekkpunkt (bare registeret skriver disse typene, og rader kan ikke endres), men et tilbakekallingsanker med en velformet versjonsreferanse strammer alltid. */
export function anchorsOf(rows: readonly AnchorRow[]): Anchors {
  const recalled = new Set<string>();
  const checkpoints: Checkpoint[] = [];
  for (const row of rows) {
    const anchor = recordOf(row.anchor);
    if (anchor === null) continue;
    const version = hexOf(anchor["version"]);
    if (row.type === ANCHOR_RECALL_TYPE && version !== null) recalled.add(`exv1_${version}`);
    const expert = hexOf(anchor["expert"]);
    const entry = hexOf(anchor["entry"]);
    const genesis = hexOf(anchor["genesis"]);
    const seq = anchor["seq"];
    if (expert !== null && entry !== null && genesis !== null && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) {
      checkpoints.push({ expert_ref: expert, seq: String(seq), entry_hash: entry, genesis_hash: genesis });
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
  const ref = expertDigest(expertId);
  return anchors.checkpoints.some((c) => {
    if (c.expert_ref !== ref || c.genesis_hash !== genesis) return false;
    const row = chain[Number(c.seq) - 1];
    return row === undefined || row.seq !== c.seq || row.entry_hash !== c.entry_hash;
  });
}
