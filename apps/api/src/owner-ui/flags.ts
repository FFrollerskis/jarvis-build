import { OWNER_UI_SURFACE_IDS, type OwnerUiSurfaceId } from "./contract.ts";

/**
 * WP-UI1 (UI1a): flaggene for eier-flaten. FAIL-CLOSED parser (REN: miljøet kommer kun som parameter, aldri fra prosessmiljøet; en vakttest låser at filen aldri nevner `process`):
 *   - `JARVIS_OWNER_UI` slår på flaten KUN med den eksakte verdien `on` (ikke `ON`, `true`, `1` eller ` on `). En ikke-tom verdi som ikke er `on`/`off` meldes (`invalid_flag`) og tolkes som AV: aldri en stille aktivering.
 *   - `JARVIS_OWNER_UI_SURFACES` er en kommaliste av flate-id-er. Tom/usatt = INGEN flate (siden viser «ingen flater aktivert»). `*` og `all` finnes ikke: en ukjent id (også skrivefeil og storbokstaver) ignoreres og meldes i oppstartsloggen.
 *   - Uten hovedbryteren leses ikke flatelisten.
 * Begge flaggene er bundet til step-up-kanalbindingen (gruppen `owner_ui`): uten `JARVIS_STEPUP_CHANNEL_BINDING=enforce` fjerner porten dem fra miljøet wiringen leser, og flaten finnes ikke.
 */
export const OWNER_UI_FLAG = "JARVIS_OWNER_UI";
export const OWNER_UI_SURFACES_FLAG = "JARVIS_OWNER_UI_SURFACES";

/** Høyeste antall oppføringer som vurderes i flatelisten (en lang liste skal aldri blåse opp loggen). */
const MAX_LISTED = 50;
const MAX_REPORTED = 20;

export interface OwnerUiFlags {
  readonly enabled: boolean;
  /** Kjente, unike flate-id-er i kontraktens rekkefølge. */
  readonly surfaces: readonly OwnerUiSurfaceId[];
  /** Ukjente oppføringer (avkortet, kun synlig ASCII), maks 20. */
  readonly unknown_surface_ids: readonly string[];
  /** Hovedflagget har en ikke-tom verdi som ikke er `on`/`off` (tolket som AV). */
  readonly invalid_flag: boolean;
}

/** Visning av en uvurdert verdi i logg/status: kun synlig ASCII, avkortet. */
function visible(value: string): string {
  return value.slice(0, 40).replace(/[^\x21-\x7e]/g, "?");
}

export function parseOwnerUiFlags(env: Readonly<Record<string, string | undefined>>): OwnerUiFlags {
  const raw = env[OWNER_UI_FLAG];
  const invalid_flag = raw !== undefined && raw !== "" && raw !== "on" && raw !== "off";
  if (raw !== "on") return { enabled: false, surfaces: [], unknown_surface_ids: [], invalid_flag };
  const listed = (env[OWNER_UI_SURFACES_FLAG] ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "").slice(0, MAX_LISTED);
  const known = new Set<string>();
  const unknown: string[] = [];
  for (const entry of listed) {
    if ((OWNER_UI_SURFACE_IDS as readonly string[]).includes(entry)) known.add(entry);
    else if (unknown.length < MAX_REPORTED && !unknown.includes(visible(entry))) unknown.push(visible(entry));
  }
  return { enabled: true, surfaces: OWNER_UI_SURFACE_IDS.filter((id) => known.has(id)), unknown_surface_ids: unknown, invalid_flag };
}
