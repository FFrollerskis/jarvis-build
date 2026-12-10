import { randomBytes, randomUUID } from "node:crypto";
import type { CapabilityStateChangedPayload } from "@jarvis/contracts";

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

/**
 * `CapabilityStateChanged` som en EventEnvelope v2 (DX1): utkastet har alt unntatt `envelope_version` og `observed_at` (skriveren stempler dem). Tenant, aktør, sporing og tillitsnivå står i konvolutten, aldri i nyttelasten;
 * `dedupe_key` er radens `entry_hash`, så samme overgang aldri gir to hendelser. `payload` er `CapabilityStateChangedPayload` (kun refs, enum og `v`-versjon).
 */
export interface CapabilityEventDraft {
  readonly event_id: string;
  readonly event_type: string;
  readonly payload_schema_version: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly tenant_id: string;
  readonly actor_ref: string;
  readonly source_system: string;
  readonly task_id?: string;
  readonly session_id?: string;
  readonly occurred_at: string;
  readonly payload: CapabilityStateChangedPayload;
  readonly dedupe_key: string;
  readonly trust_level: "internal";
}

/** Sender `CapabilityStateChanged` ETTER commit. Standard er `appendEventV2` fra `@jarvis/core` (`EventWriterPublisher`); samme-transaksjon-utboks via DX1 er DEFERRED. */
export interface CapabilityEventPublisher {
  publish(event: CapabilityEventDraft): Promise<void>;
}
