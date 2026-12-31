import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/paths.ts";

/**
 * WP-CRIT1: felles regler for waiver-filene i `config/system/`. En waiver er et synlig, tidsbegrenset unntak med eier, aldri en stille utelatelse:
 * begrunnelse, eier-WP (bare kjente pakkenavn, ellers `UNASSIGNED`) og utløpsdato (utløpt = rød test). Tallene og fingeravtrykkene pinnes i TESTKODEN
 * (samme mønster som `mc8a-baseline-ratchet`), så en ny eller endret waiver er en synlig endring i en test.
 */
export interface WaiverRow {
  readonly reason: string;
  readonly owner_wp: string;
  readonly expires: string;
}

export interface WaiverRules {
  readonly today: string;
  /** Ingen waiver kan gjelde lenger enn dette (ellers er «utløpsdato» bare pynt). */
  readonly maxExpiry: string;
  readonly owners: ReadonlySet<string>;
}

export const MIN_REASON = 20;
/** Lengste utløpsdato noen waiver i disse vaktene kan ha. */
export const MAX_EXPIRY = "2027-12-31";
export const todayUtc = (now: Date = new Date()): string => now.toISOString().slice(0, 10);

const isDate = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/** Brudd på reglene for én rad; `id` er radens navn i meldingen. Tom liste = grønn. */
export function waiverRowViolations(id: string, row: WaiverRow, rules: WaiverRules): string[] {
  const out: string[] = [];
  if (typeof row.reason !== "string" || row.reason.trim().length < MIN_REASON) out.push(`waiver_reason_short:${id}`);
  if (typeof row.owner_wp !== "string" || !rules.owners.has(row.owner_wp)) out.push(`waiver_owner_unknown:${id}:${String(row.owner_wp)}`);
  if (typeof row.expires !== "string" || !isDate(row.expires)) out.push(`waiver_bad_date:${id}:${String(row.expires)}`);
  else {
    if (row.expires < rules.today) out.push(`waiver_expired:${id}:${row.expires}`);
    if (row.expires > rules.maxExpiry) out.push(`waiver_horizon:${id}:${row.expires}`);
  }
  return out;
}

/** Kjente eier-pakker: `pending_work` i programkomponentene og øktene i rutedekningen, pluss `UNASSIGNED`. Et navn som fullføres og fjernes derfra gjør waiveren rød til den får en ny eier. */
export function knownOwnerWps(root: string = REPO_ROOT): ReadonlySet<string> {
  const out = new Set<string>(["UNASSIGNED"]);
  const components = join(root, "config", "program", "components");
  for (const file of readdirSync(components).filter((f) => f.endsWith(".json"))) {
    const component = JSON.parse(readFileSync(join(components, file), "utf8")) as { pending_work?: Array<{ wp?: string }> };
    for (const work of component.pending_work ?? []) if (typeof work.wp === "string") out.add(work.wp);
  }
  const coverage = JSON.parse(readFileSync(join(root, "config", "owner-ui", "route-coverage.json"), "utf8")) as { routes: Array<{ session?: string }>; families: Array<{ session?: string }> };
  for (const row of [...coverage.routes, ...coverage.families]) if (typeof row.session === "string") out.add(row.session);
  return out;
}

/** SHA-256 over de sorterte linjene: en byttet, utvidet eller forlenget waiver gir et nytt fingeravtrykk. */
export const digestOf = (lines: readonly string[]): string => createHash("sha256").update([...lines].sort().join("\n")).digest("hex");

export function readConfig<T>(name: string, root: string = REPO_ROOT): T {
  return JSON.parse(readFileSync(join(root, "config", "system", name), "utf8")) as T;
}
