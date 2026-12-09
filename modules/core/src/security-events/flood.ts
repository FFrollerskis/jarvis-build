import { createHash } from "node:crypto";
import type { SecurityRisk } from "@jarvis/contracts";

/**
 * WP-MC13a K5: FLOMVERN for recorderen. Et løpsk eller fiendtlig produsent skal ikke kunne fylle databasen, og samtidig skal ingen hendelse forsvinne uten spor.
 *
 * Reglene (rene funksjoner, ingen I/O): innen vinduet (standard 1 time, regnet på DATABASENS lagringstid `recorded_at`, ikke produsentens `occurred_at`, så baklengs-daterte hendelser ikke kommer forbi taket) har hver tenant OG scope
 * (organisasjonens egne hendelser og plattformhendelser i systemtenanten teller hver for seg)
 *  - et tak per handling (`per_action_cap`, standard 200) og et tak for alt (`tenant_cap`, standard 1000);
 *  - to RESERVER, ÉN PER NIVÅ (NF-5): `high_reserve` (standard 100) for hendelser med effektiv risiko `high` og `critical_reserve` (standard 200) som KUN kritiske hendelser kan bruke. En høy-alvor-hendelse (hemmelighetsanomali, ny mottaker,
 *    tenant-escape) slippes inn forbi handlings- og tenanttaket helt til `tenant_cap + high_reserve`; en kritisk hendelse (gjenopprettingsforespørsel, break-glass, ny passkey, revisjonssjekkpunkt) helt til det harde taket
 *    (`tenant_cap + high_reserve + critical_reserve`). En fiendtlig flom av lavrisikohendelser kan dermed ikke dytte en gjenopprettingsforespørsel ut av lageret, og en flom av høy-alvor-hendelser kan ikke bruke opp den siste kritiske delen
 *    (før NF-5 delte de to nivåene én reserve). EFFEKTIV risiko er det høyeste av hendelsens egen risiko og alvorsgulvet til enkeltreglene (`each`) den mates inn i (A-F3).
 * Overskridelse lagrer IKKE selve hendelsen; i stedet lagres ÉN aggregert `plane.flood`-hendelse (deterministisk id per tenant og vindu, så den er idempotent) og det tilhørende varselet teller hver undertrykte hendelse. Ingenting er et stille tap:
 * antallet står på varselet, og eieren varsles.
 */
export interface SecurityFloodConfig {
  window_ms: number;
  per_action_cap: number;
  tenant_cap: number;
  high_reserve: number;
  critical_reserve: number;
}

export const DEFAULT_SECURITY_FLOOD_CONFIG: Readonly<SecurityFloodConfig> = Object.freeze({ window_ms: 3_600_000, per_action_cap: 200, tenant_cap: 1_000, high_reserve: 100, critical_reserve: 200 });

/** Tillatte intervaller (en konfigurasjon kan aldri gjøre vernet meningsløst: for lavt tak taper støy, for høyt tak er ingen grense). */
const FLOOD_BOUNDS: Readonly<Record<keyof SecurityFloodConfig, readonly [number, number]>> = {
  window_ms: [60_000, 24 * 3_600_000],
  per_action_cap: [10, 5_000],
  tenant_cap: [20, 20_000],
  high_reserve: [0, 5_000],
  critical_reserve: [0, 5_000]
};

export class SecurityFloodConfigError extends Error {
  constructor(readonly code: string, readonly field?: string) {
    super(field === undefined ? `security_flood_config_invalid:${code}` : `security_flood_config_invalid:${code}:${field}`);
    this.name = "SecurityFloodConfigError";
  }
}

/** Løser og validerer flomkonfigurasjonen (kaster `SecurityFloodConfigError`). `per_action_cap` kan ikke overstige `tenant_cap`. */
export function resolveSecurityFloodConfig(partial?: unknown): SecurityFloodConfig {
  if (partial === undefined) return { ...DEFAULT_SECURITY_FLOOD_CONFIG };
  if (typeof partial !== "object" || partial === null || Array.isArray(partial)) throw new SecurityFloodConfigError("config_not_object");
  const merged: SecurityFloodConfig = { ...DEFAULT_SECURITY_FLOOD_CONFIG };
  for (const [key, value] of Object.entries(partial)) {
    if (!(key in FLOOD_BOUNDS)) throw new SecurityFloodConfigError("unknown_key");
    const [min, max] = FLOOD_BOUNDS[key as keyof SecurityFloodConfig];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new SecurityFloodConfigError("out_of_range", key);
    merged[key as keyof SecurityFloodConfig] = value;
  }
  if (merged.per_action_cap > merged.tenant_cap) throw new SecurityFloodConfigError("per_action_cap_above_tenant_cap");
  return merged;
}

/** Taket for høy-alvor-hendelser: tenanttaket pluss høy-reserven (NF-5: nivåets EGEN reserve; den siste kritiske delen er ikke deres). */
export function securityFloodHighCap(config: SecurityFloodConfig): number {
  return config.tenant_cap + config.high_reserve;
}

/** Det harde taket: antall nylig lagrede hendelser der ingenting (heller ikke en kritisk hendelse) slippes inn lenger. Recorderen henter aldri flere enn dette. */
export function securityFloodHardCap(config: SecurityFloodConfig): number {
  return config.tenant_cap + config.high_reserve + config.critical_reserve;
}

export type SecurityFloodDecision = { admit: true } | { admit: false; reason: "action_cap" | "tenant_cap" | "high_cap" | "hard_cap" };

/**
 * Avgjør om en ny hendelse slippes inn, gitt de nylig lagrede hendelsenes handlinger i vinduet (`recent`, høyst `securityFloodHardCap` stykker).
 *  - critical: inn så lenge totalen er under det harde taket (ignorerer handlings- og tenanttaket: den kritiske reserven er KUN deres);
 *  - high: inn så lenge totalen er under `tenant_cap + high_reserve` (ignorerer handlings- og tenanttaket); ellers nei med årsak `high_cap`, eller `hard_cap` når det harde taket også er nådd;
 *  - ellers: nei når totalen har nådd tenanttaket, nei når handlingen har nådd handlingstaket, ellers inn.
 */
export function decideSecurityFlood(config: SecurityFloodConfig, recent: readonly string[], incoming: { action: string; risk: SecurityRisk }): SecurityFloodDecision {
  const total = recent.length;
  if (incoming.risk === "critical") return total < securityFloodHardCap(config) ? { admit: true } : { admit: false, reason: "hard_cap" };
  if (incoming.risk === "high") {
    if (total < securityFloodHighCap(config)) return { admit: true };
    return { admit: false, reason: total >= securityFloodHardCap(config) ? "hard_cap" : "high_cap" };
  }
  if (total >= config.tenant_cap) return { admit: false, reason: "tenant_cap" };
  let perAction = 0;
  for (const action of recent) if (action === incoming.action) perAction += 1;
  if (perAction >= config.per_action_cap) return { admit: false, reason: "action_cap" };
  return { admit: true };
}

/**
 * Deterministisk id for flom-hendelsen: samme (lagringstenant, scope, vindu) gir alltid samme id, så flere samtidige eller senere undertrykte hendelser i samme vindu gir ÉN lagret flom-hendelse (`ON CONFLICT DO NOTHING`) per scope.
 * Organisasjonens egne hendelser og plattformhendelser i systemtenanten har hver sin teller og hver sin markør. Formen er en UUID (sha256 av en fast streng), uten forbindelse til hendelsens egne data.
 */
export function securityFloodMarkerId(storageTenantId: string, windowIndex: number, scopeKind: "org" | "platform"): string {
  const hex = createHash("sha256").update(`jarvis.security-event-plane.flood|${storageTenantId}|${scopeKind}|${windowIndex}`, "utf8").digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
