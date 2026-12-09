import { randomBytes, randomUUID } from "node:crypto";
import type { EventEnvelope } from "@jarvis/contracts";

/**
 * WP-EV18: små porter registeret trenger for å være deterministisk testbart (tid, id-er) og for å sende hendelsen etter commit. Selve skriveporten for aktivering (`ActivationAuthorityPort`) og katalogporten
 * (`CapabilityCatalogPort`) ligger i `@jarvis/contracts` (de er en del av kontrakten og implementeres utenfor modulen).
 */
export interface RegistryClock {
  now(): Date;
}

export const systemClock: RegistryClock = Object.freeze({ now: () => new Date() });

export interface RegistryIds {
  /** `cap_` + 24 heksadesimale tegn. */
  newCapabilityId(): string;
  /** UUID for en gjennomgangsforespørsel. */
  newRequestId(): string;
  /** UUID for en hendelseskonvolutt. */
  newEventId(): string;
}

export const cryptoIds: RegistryIds = Object.freeze({
  newCapabilityId: () => `cap_${randomBytes(12).toString("hex")}`,
  newRequestId: () => randomUUID(),
  newEventId: () => randomUUID()
});

/** Sender `CapabilityStateChanged` ETTER commit. Standard er `EventWriter` fra `@jarvis/core` (`EventWriterPublisher`); samme-transaksjon-utboks via DX1 er DEFERRED. */
export interface CapabilityEventPublisher {
  publish(event: EventEnvelope): Promise<void>;
}
