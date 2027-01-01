// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  budgetEvents, changeFreeze, computeDeployUsage, currentLkg, databaseNow, listReleases, releaseSchemaPresent, utcDayStart, verifyReleaseChain,
  type ChainState, type ConstitutionFact, type DeployUsage, type ReleaseSummary
} from "@jarvis/self-modification";
import { collectReleaseSignals, loadReleaseConstitution, parseReleasePlaneFlag, RELEASE_PLANE_FLAG, type ReleaseSignalDeps } from "./release-signals.ts";

/**
 * WP-EV8 del a: ETT lesebilde av utgivelsesregisteret, brukt av BÅDE eierens CLI (`status`) og Evolusjon-senteret, slik at de to aldri kan vise ulike tall. Kun SELECT (runtime-pool); ingenting skrives eller
 * utføres. En kilde som ikke kan leses kaster (senteret viser da seksjonen som ukjent - aldri «i orden»).
 */
export const RELEASE_VIEW_LIMIT = 5;

export interface ReleasePlaneView {
  readonly schema_present: boolean;
  /** Change freeze slik utgivelsesporten ser den nå (systemsignalene og om konstitusjonen er verifisert). */
  readonly freeze: { readonly frozen: boolean; readonly reasons: readonly string[] };
  readonly constitution: ConstitutionFact;
  /** Forbruket i inneværende UTC-time og -døgn; `null` når migrasjon 288 ikke er kjørt. */
  readonly usage: DeployUsage | null;
  readonly lkg: { readonly git_sha: string; readonly recorded_at: Date; readonly images: Readonly<Record<string, string>> } | null;
  readonly chain: ChainState | null;
  readonly releases: readonly ReleaseSummary[];
}

export type ReleaseViewDeps = ReleaseSignalDeps & {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configDir: string;
};

export function createReleasePlaneView(deps: ReleaseViewDeps): () => Promise<ReleasePlaneView> {
  return async () => {
    const [signals, constitution] = await Promise.all([collectReleaseSignals(deps), loadReleaseConstitution(deps.env, deps.configDir)]);
    const reasons = [...changeFreeze(signals).reasons, ...(constitution.verified ? [] : ["constitution_unverified"])];
    const freeze = { frozen: reasons.length > 0, reasons };
    if (!(await releaseSchemaPresent(deps.pool))) return { schema_present: false, freeze, constitution, usage: null, lkg: null, chain: null, releases: [] };
    const now = await databaseNow(deps.pool);
    const [events, lkg, chain, releases] = await Promise.all([
      budgetEvents(deps.pool, utcDayStart(now)), currentLkg(deps.pool, null), verifyReleaseChain(deps.pool), listReleases(deps.pool, RELEASE_VIEW_LIMIT)
    ]);
    return {
      schema_present: true, freeze, constitution, usage: computeDeployUsage(events, now),
      lkg: lkg === null ? null : { git_sha: lkg.git_sha, recorded_at: lkg.recorded_at, images: lkg.images }, chain, releases
    };
  };
}

/** Flagget for api-prosessen (leses ÉN gang): en ugyldig verdi stopper oppstarten (kun koden i meldingen, aldri verdien). */
export function releasePlaneEnabledOrExit(env: Readonly<Record<string, string | undefined>>): boolean {
  const flag = parseReleasePlaneFlag(env[RELEASE_PLANE_FLAG]);
  if (flag === "invalid") {
    console.error(JSON.stringify({ msg: "release_plane_flag_invalid_refusing_to_start" }));
    process.exit(1);
  }
  return flag === "on";
}
