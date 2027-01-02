// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IdentityContext } from "@jarvis/contracts";
import { DEFAULT_MAX_AGE_MS } from "./read.ts";
import type { ContextBasis, ContextDimension, PersonContextSnapshot } from "./types.ts";

/**
 * WP-JX6a (JX6-03): hvor og hvordan brukeren er til stede NÅ, utledet deterministisk av det som allerede er kjent: det verifiserte grantet (kanal, økt, enhet, rom) og context-signalene (sted, møte, aktivitet).
 * Ren funksjon uten lagring (bevisst ingen egen tabell for tilstedeværelse: signalene leses der de allerede ligger, og et avledet øyeblikksbilde som ikke leses av noe skal ikke lagres).
 *
 * Regler: konflikt, foreldet eller ugyldig gir `ukjent` (uten basis); et utledet signal forblir utledet og har konfidens under 1; grantets fakta kommer aldri fra et signal, og ingenting her velger identitet
 * eller gir autoritet. Verdiene er data (sted og aktivitet er fritekst).
 */
export type PresenceDimension = "channel" | "session" | "conversation" | "device" | "room" | "place" | "meeting" | "activity";
export type PresenceReason = "identity" | "signal" | "no_signal" | "stale" | "conflict" | "not_bound";

export interface PresenceFact {
  status: "known" | "unknown";
  value: string | null;
  basis: ContextBasis | null;
  confidence: number;
  reason: PresenceReason;
  observed_at: string | null;
}

/** Sensor-/context-signal. `device` hører ikke hit: forespørselens verifiserte enhet slår alltid et tidligere sett. */
export interface PresenceSignal {
  dimension: Exclude<ContextDimension, "device">;
  value: string;
  basis: ContextBasis;
  observed_at: string;
  confidence?: number | null;
  stale?: boolean;
}

export interface UserPresence {
  resolved_at: string;
  /** `site` (anlegg) finnes bare når grantet binder et: et sted-id er aldri et rom. */
  facts: Record<PresenceDimension, PresenceFact> & { site?: PresenceFact };
}

export type PresenceIdentity = Pick<IdentityContext, "session_id" | "device_id" | "room_id" | "site_id" | "channel" | "auth_strength">;

export const PRESENCE_VALUE_MAX = 120;
export const INFERRED_CONFIDENCE_CAP = 0.8;
export const FUTURE_SKEW_MS = 60_000;
const SIGNAL_DIMENSIONS = ["place", "meeting", "activity"] as const;

const unknownFact = (reason: PresenceReason): PresenceFact => ({ status: "unknown", value: null, basis: null, confidence: 0, reason, observed_at: null });
const identityFact = (value: string, now: string): PresenceFact => ({ status: "known", value, basis: "deterministic", confidence: 1, reason: "identity", observed_at: now });

interface Candidate { value: string; basis: ContextBasis; observed: number; observed_at: string; confidence: number; stale: boolean }

// Usynlige tegn (formattegn og alt Unicode merker som ignorerbart) kan skjule innhold i en sensorverdi: verdien forkastes. ZWJ (U+200D) og VS16 (U+FE0F) tillates for sammensatte emoji.
const HIDDEN_IN_VALUE = /\p{Cf}|\p{Default_Ignorable_Code_Point}/u;
const EMOJI_JOINERS = /\u200d|\ufe0f/g;

function cleanValue(raw: unknown): string | null {
  if (typeof raw !== "string" || HIDDEN_IN_VALUE.test(raw.replace(EMOJI_JOINERS, ""))) return null;
  const text = raw.replace(/\s+/g, " ").trim();
  return text.length === 0 || [...text].length > PRESENCE_VALUE_MAX || /\p{Cc}/u.test(text) ? null : text;
}

function confidenceOf(basis: ContextBasis, raw: unknown): number {
  const fallback = basis === "deterministic" ? 1 : 0.5;
  const value = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
  return Math.min(Math.max(value, 0), basis === "deterministic" ? 1 : INFERRED_CONFIDENCE_CAP);
}

function candidatesFor(dimension: ContextDimension, signals: readonly PresenceSignal[], now: number, maxAgeMs: number): Candidate[] {
  const out: Candidate[] = [];
  for (const s of signals) {
    if (s.dimension !== dimension || (s.basis !== "deterministic" && s.basis !== "inferred")) continue;
    const value = cleanValue(s.value);
    const observed = Date.parse(s.observed_at);
    if (value === null || !Number.isFinite(observed) || observed - now > FUTURE_SKEW_MS) continue;
    out.push({ value, basis: s.basis, observed, observed_at: s.observed_at, confidence: confidenceOf(s.basis, s.confidence), stale: s.stale === true || now - observed > maxAgeMs });
  }
  return out;
}

function resolveSignals(candidates: readonly Candidate[]): PresenceFact {
  if (candidates.length === 0) return unknownFact("no_signal");
  const fresh = candidates.filter((c) => !c.stale);
  if (fresh.length === 0) return unknownFact("stale");
  if (new Set(fresh.map((c) => c.value.toLowerCase())).size > 1) return unknownFact("conflict");
  // Enige signaler: deterministisk foran utledet, så nyeste.
  const best = [...fresh].sort((a, b) => Number(b.basis === "deterministic") - Number(a.basis === "deterministic") || b.observed - a.observed)[0]!;
  return { status: "known", value: best.value, basis: best.basis, confidence: best.confidence, reason: "signal", observed_at: best.observed_at };
}

export function resolveUserPresence(input: { identity: PresenceIdentity; signals?: readonly PresenceSignal[]; now: Date; maxAgeMs?: Partial<Record<ContextDimension, number>> }): UserPresence {
  const { identity, now } = input;
  const nowIso = now.toISOString();
  const signals = input.signals ?? [];
  const ages = { ...DEFAULT_MAX_AGE_MS, ...input.maxAgeMs };
  const facts = {
    channel: identityFact(identity.channel, nowIso),
    session: identityFact(identity.auth_strength, nowIso),
    // Samtalen er grantets egen økt; den står i dataene (korrelasjon), ikke i rapportteksten.
    conversation: identityFact(identity.session_id, nowIso),
    device: identityFact(identity.device_id, nowIso),
    room: identity.room_id === undefined ? unknownFact("not_bound") : identityFact(identity.room_id, nowIso),
    ...(identity.site_id !== undefined ? { site: identityFact(identity.site_id, nowIso) } : {})
  } as UserPresence["facts"];
  for (const dimension of SIGNAL_DIMENSIONS) facts[dimension] = resolveSignals(candidatesFor(dimension, signals, now.getTime(), ages[dimension]));
  return { resolved_at: nowIso, facts };
}

/** Context-motorens øyeblikksbilde -> signaler. Koordinater sendes aldri videre: kun stedets etikett (ellers sted-id). */
export function presenceSignalsFromSnapshot(snapshot: PersonContextSnapshot): PresenceSignal[] {
  const out: PresenceSignal[] = [];
  for (const dimension of SIGNAL_DIMENSIONS) {
    const d = snapshot.dimensions[dimension];
    if (d === null) continue;
    const raw = dimension === "place" ? (d.value["label"] ?? d.value["place_id"]) : dimension === "meeting" ? d.value["status"] : d.value["state"];
    if (typeof raw !== "string") continue;
    out.push({ dimension, value: raw, basis: d.basis, observed_at: d.observed_at, confidence: d.confidence, stale: d.stale });
  }
  return out;
}
