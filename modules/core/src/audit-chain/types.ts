import { chainField, type AuditDomain } from "./hash.ts";

/**
 * WP-MC13b (TA2): signerte sjekkpunkter. Signering og ekstern lagring er ADAPTERGRENSESNITT uten implementasjon av signerer og uten valgt leverandør (D-64: eierbeslutning); ingen privatnøkkel finnes i Jarvis-miljøet
 * eller koden. Et sjekkpunkt uten signatur beviser bare sammenheng med kjeden, ikke mot en databaseadministrator.
 */
export interface CheckpointRecord {
  readonly tenant_id: string;
  readonly audit_domain: AuditDomain;
  readonly from_seq: string;
  readonly to_seq: string;
  readonly root_hash: string;
  readonly genesis_legacy_max: string;
  /** Digesten av radene eldre enn kjeden (64 nuller når tenanten ikke har genesis). */
  readonly genesis_digest: string;
  readonly created_at: string;
  readonly signer_id: string | null;
  readonly signature_alg: string | null;
  readonly signature: string | null;
}

/** Ekstern signerer (DVALE): nøkkelen ligger utenfor Jarvis; `sign` gir base64. */
export interface CheckpointSigner {
  readonly signerId: string;
  readonly algorithm: string;
  sign(message: Uint8Array): Promise<string>;
  verify(message: Uint8Array, signature: string): Promise<boolean>;
}

export interface SinkListing {
  readonly records: readonly CheckpointRecord[];
  /** Antall linjer/poster sinken ikke kunne tolke. */
  readonly unreadable: number;
}

export interface SinkScopes {
  readonly scopes: readonly { tenant_id: string; audit_domain: AuditDomain }[];
  /** Poster i sinken som ikke kan være skrevet av Jarvis (ugyldig navn): gjettes aldri på, kun telt. */
  readonly rejected: number;
}

/**
 * Ekstern lagring av sjekkpunkter, utenfor databasen (append-only fra Jarvis' side). En ny eller tapt sink er IKKE kvittert: runden skriver ingenting dit og varsler, til eieren har kvittert (og fylt den på nytt fra en
 * verifisert database). Uten det kravet ville en slettet eller avkortet sink stille blitt fylt igjen med det databasen nå sier.
 */
export interface CheckpointSink {
  readonly sinkId: string;
  /**
   * Tilføyer poster som ikke alt finnes (samme grense skrives én gang). Gir antallet skrevne. Må virke også mot en UKVITTERT sink: kvitteringen fyller sinken før den skriver merket. Det er kalleren, ikke sinken,
   * som lar være å skrive til en ukvittert sink.
   */
  append(records: readonly CheckpointRecord[]): Promise<number>;
  list(tenantId: string, domain: AuditDomain): Promise<SinkListing>;
  /** Alle scope sinken har poster for (slik at en tenant som mangler i katalogen likevel etterprøves). */
  scopes(): Promise<SinkScopes>;
  isAcknowledged(): Promise<boolean>;
  /** Kun eierens kvitteringsvei (`acknowledgeCheckpointSink`) kaller denne. */
  acknowledge(): Promise<void>;
  /** Fjerner kvitteringen igjen: kvitteringsveien bruker den når noe etter `acknowledge` feiler, så kjøringen kan gjentas. */
  revokeAcknowledgement(): Promise<void>;
  /** Kaster hvis sinken ikke kan skrives til (brukt ved oppstart i `enforce`). */
  checkWritable(): Promise<void>;
}

export const CHECKPOINT_MESSAGE_VERSION = "jarvis-audit-checkpoint-v1";

/** Det signerte innholdet: versjonsmerket og feltene i fast rekkefølge, lengdekodet. `created_at` settes av databasen etter signering og er ikke med. */
export function checkpointMessage(record: Pick<CheckpointRecord, "tenant_id" | "audit_domain" | "from_seq" | "to_seq" | "root_hash" | "genesis_legacy_max" | "genesis_digest">): Buffer {
  const parts = [record.tenant_id, record.audit_domain, record.from_seq, record.to_seq, record.root_hash, record.genesis_legacy_max, record.genesis_digest];
  return Buffer.from(CHECKPOINT_MESSAGE_VERSION + parts.map((part) => chainField(part)).join(""), "utf8");
}

