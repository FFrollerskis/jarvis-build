import type { CoverageFile } from "./route-coverage.ts";
import { waiverRowViolations, type WaiverRow, type WaiverRules } from "./waivers.ts";

/**
 * WP-CRIT1 AC5: `route-coverage.json` klassifiserer allerede hver rute (klient, eier-UI, webhook, edge-agent, idp, dev) og krever økt og begrunnelse for `deferred`. Det den manglet: et utløp.
 * Hver økt med utsatte ruter har derfor en rad i `config/system/route-waivers.json` (begrunnelse, eier-WP, utløpsdato); en utløpt eller manglende rad feller, og en rad uten utsatte ruter er foreldet.
 * Antallet utsatte ruter er fortsatt pinnet av dekningsvakten (`deferredMax`). Hvilken ØKT hver utsatte rute hører til pinnes i tillegg her (`deferredDigestLines`):
 * ellers kunne et utløp skyves ved å flytte ruten til en senere økt uten at noe ble rødt.
 */
export interface RouteWaiver extends WaiverRow {
  readonly session: string;
}
export interface RouteWaiverRegister {
  readonly schema_version: string;
  readonly waivers: readonly RouteWaiver[];
}

export function deferredSessions(coverage: CoverageFile): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (session: string | undefined, key: string): void => {
    const name = session ?? "(uten økt)";
    out.set(name, [...(out.get(name) ?? []), key]);
  };
  for (const row of coverage.routes) if (row.category === "deferred") add(row.session, row.key);
  for (const family of coverage.families) if (family.category === "deferred") add(family.session, family.prefix);
  return out;
}

export function routeWaiverViolations(coverage: CoverageFile, register: RouteWaiverRegister, rules: WaiverRules): string[] {
  const out: string[] = [];
  if (register.schema_version !== "1.0.0") out.push(`schema_version:${register.schema_version}`);
  const sessions = deferredSessions(coverage);
  const covered = new Set<string>();
  for (const waiver of register.waivers) {
    if (covered.has(waiver.session)) out.push(`waiver_duplicate_session:${waiver.session}`);
    covered.add(waiver.session);
    out.push(...waiverRowViolations(waiver.session, waiver, rules));
    if (waiver.owner_wp !== waiver.session) out.push(`waiver_owner_mismatch:${waiver.session}:${waiver.owner_wp}`);
    if (!sessions.has(waiver.session)) out.push(`route_waiver_stale:${waiver.session}`);
  }
  for (const [session, keys] of [...sessions].sort(([a], [b]) => a.localeCompare(b))) if (!covered.has(session)) out.push(`session_without_waiver:${session}:${keys.length}`);
  return out;
}

export const routeWaiverDigestLines = (register: RouteWaiverRegister): string[] => register.waivers.map((w) => `${w.session}|${w.owner_wp}|${w.expires}`);

/** Én linje per utsatt rute og rutefamilie: nøkkelen og økten den er utsatt til. */
export const deferredDigestLines = (coverage: CoverageFile): string[] =>
  [...deferredSessions(coverage)].flatMap(([session, keys]) => keys.map((key) => `${key}|${session}`));
