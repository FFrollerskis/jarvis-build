import type { RowFactory } from "@jarvis/core/testing";

/**
 * WP-MC13b (migrasjon 180): `audit_event_chain` i fixture-databasen. Kjede-innsettingen fra `audit_events` (utsatt constraint-trigger) holdes PÅ i harnisken og lager en plassholder-rad per revisjonsrad
 * (`audit_id` = radens id, domene `tenant`); fabrikken bruker derfor høye `audit_id` og et eget domene så radene aldri kolliderer.
 */
export const iso: Record<string, RowFactory> = {
  audit_event_chain: (a) => a.auto("audit_event_chain", { audit_id: 9_000_000 + a.seq, chain_seq: a.seq, audit_domain: "matrix" })
};
