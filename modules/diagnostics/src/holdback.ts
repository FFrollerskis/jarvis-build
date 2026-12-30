/**
 * WP-DX3a: tilbakeholdstid for hendelser som nettopp feilet, KUN i minnet. Uten den ville en hendelse som alltid feiler eie hodet av køen (eldste først) og kunne sulte ut alle nyere.
 * Den utelates i `holdMs`, prøves igjen etterpå (etter alle andre), og en omstart glemmer alt. Antall oppføringer er avgrenset: den eldste feilen glemmes først.
 * ALLE feil gir samme tilbakehold, også forbigående (vranglås, tidsavbrudd, tapt forbindelse): SQLSTATE brukes kun i loggen.
 */
export interface FailureHoldback {
  /** Id-er som holdes tilbake NÅ. */
  held(): string[];
  /** Id-er som har feilet før og kan prøves igjen. */
  due(): string[];
  failed(incidentId: string): void;
  succeeded(incidentId: string): void;
}

export const FAILURE_HOLDBACK_MAX_ENTRIES = 10_000;

export function createFailureHoldback(options: { holdMs: number; maxEntries?: number; now?: () => number }): FailureHoldback {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? FAILURE_HOLDBACK_MAX_ENTRIES;
  /** Hendelses-id -> tidspunktet den kan prøves igjen (innsettingsrekkefølgen følger siste feil). */
  const releaseAt = new Map<string, number>();
  return {
    held: () => [...releaseAt].filter(([, at]) => at > now()).map(([id]) => id),
    due: () => [...releaseAt].filter(([, at]) => at <= now()).map(([id]) => id),
    failed(incidentId) {
      releaseAt.delete(incidentId);
      releaseAt.set(incidentId, now() + options.holdMs);
      if (releaseAt.size > maxEntries) releaseAt.delete(releaseAt.keys().next().value as string);
    },
    succeeded(incidentId) {
      releaseAt.delete(incidentId);
    }
  };
}
