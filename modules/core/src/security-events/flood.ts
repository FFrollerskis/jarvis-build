import { createHash } from "node:crypto";
import type { SecurityRisk } from "@jarvis/contracts";

/**
 * WP-MC13a K5: FLOMVERN for recorderen. Et løpsk eller fiendtlig produsent skal ikke kunne fylle databasen, og samtidig skal ingen hendelse forsvinne uten spor.
 *
 * Reglene (rene funksjoner, ingen I/O): innen vinduet (standard 1 time, regnet på DATABASENS lagringstid `recorded_at`, ikke produsentens `occurred_at`, så baklengs-daterte hendelser ikke kommer forbi taket) har hver tenant OG scope
 * (organisasjonens egne hendelser og plattformhendelser i systemtenanten teller hver for seg)
 *  - et tak per handling (`per_action_cap`, standard 200) og et tak for alt (`tenant_cap`, standard 1000);
 *  - en RESERVE for hendelser med effektiv risiko `critical` (`critical_reserve`, standard 200): en kritisk hendelse slippes inn også når handlings-/tenanttaket er nådd, helt til det harde taket (`tenant_cap + critical_reserve`). En fiendtlig
 *    flom av lavrisikohendelser kan dermed ikke dytte en gjenopprettingsforespørsel eller et break-glass ut av lageret. EFFEKTIV risiko er hendelsens egen risiko løftet til alvorsgulvet til enkeltreglene den mates inn i, og et gulv på `high`
 *    eller høyere løfter til `critical` (A-F3: hemmelighetsanomali, ny mottaker og tenant-escape er høy-alvor og får reserven, ikke bare gjenopprettings-/break-glass-hendelser).
 * Overskridelse lagrer IKKE selve hendelsen; i stedet lagres ÉN aggregert `plane.flood`-hendelse (deterministisk id per tenant og vindu, så den er idempotent) og det tilhørende varselet teller hver undertrykte hendelse. Ingenting er et stille tap:
 * antallet står på varselet, og eieren varsles.
 */
export interface SecurityFloodConfig {
  window_ms: number;
  per_action_cap: number;
  tenant_cap: number;
  critical_reserve: number;
}

export const DEFAULT_SECURITY_FLOOD_CONFIG: Readonly<SecurityFloodConfig> = Object.freeze({ window_ms: 3_600_000, per_action_cap: 200, tenant_cap: 1_000, critical_reserve: 200 });

/** Tillatte intervaller (en konfigurasjon kan aldri gjøre vernet meningsløst: for lavt tak taper støy, for høyt tak er ingen grense). */
const FLOOD_BOUNDS: Readonly<Record<keyof SecurityFloodConfig, readonly [number, number]>> = {
  window_ms: [60_000, 24 * 3_600_000],
  per_action_cap: [10, 5_000],
  tenant_cap: [20, 20_000],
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

/** Det harde taket: antall nylig lagrede hendelser der ingenting (heller ikke en kritisk hendelse) slippes inn lenger. Recorderen henter aldri flere enn dette. */
export function securityFloodHardCap(config: SecurityFloodConfig): number {
  return config.tenant_cap + config.critical_reserve;
}

export type SecurityFloodDecision = { admit: true } | { admit: false; reason: "action_cap" | "tenant_cap" | "hard_cap" };

/**
 * Avgjør om en ny hendelse slippes inn, gitt de nylig lagrede hendelsenes handlinger i vinduet (`recent`, høyst `securityFloodHardCap` stykker).
 *  - critical: inn så lenge totalen er under det harde taket (ignorerer handlings- og tenanttaket: reserven);
 *  - ellers: nei når totalen har nådd tenanttaket, nei når handlingen har nådd handlingstaket, ellers inn.
 */
export function decideSecurityFlood(config: SecurityFloodConfig, recent: readonly string[], incoming: { action: string; risk: SecurityRisk }): SecurityFloodDecision {
  const total = recent.length;
  if (incoming.risk === "critical") return total < securityFloodHardCap(config) ? { admit: true } : { admit: false, reason: "hard_cap" };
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
