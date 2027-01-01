// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { EMPIRE_SWITCH, empireFlagOn, readBusinessTierView, type TierView } from "@jarvis/empire-runtime";
import type { PolicyGateway } from "@jarvis/policy";
import { empireConnectorCatalog } from "./empire-catalog.ts";
import type { EmpireRouteDeps } from "./empire-routes.ts";
import { EmpireTierService } from "./empire-tier-service.ts";
import { guardSwitchesOrExit } from "./guard-switches.ts";

/**
 * WP-MCE1: kobler sikkerhetsnivå per virksomhet til api-prosessen. AV som standard (`JARVIS_EMPIRE`, kun eksakt «on»; en ukjent verdi nekter oppstart): ingen katalog, ingen rute, ingen senterseksjon og ingen databasekall (identisk med main).
 * PÅ krever `JARVIS_MC_MEMBERSHIP_V2` (organisasjonsprofiler og livssyklus), ellers stopper oppstarten. Ingen planlagt jobb: nivået avstemmes ved lesing, med `ops/nas/empire-tier.sh` og etter en tilkoblingsendring.
 */
export interface EmpireRuntime {
  readonly routes: EmpireRouteDeps;
  readonly tierView: (tenantId: string) => Promise<TierView | null>;
}

export function empireOrExit(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pool: pg.Pool;
  readonly policy: Pick<PolicyGateway, "authorize">;
  readonly membershipEnabled: boolean;
}): EmpireRuntime | undefined {
  guardSwitchesOrExit(input.env, [EMPIRE_SWITCH], 1);
  if (!empireFlagOn(input.env)) return undefined;
  if (!input.membershipEnabled) {
    // Flaggnavnet for medlemskap v2 nevnes ikke i kode her (kun `mc-membership.ts` og eier-CLI-ene leser det); runbooken har variabelen.
    console.error(JSON.stringify({ msg: "empire_requires_membership_v2_refusing_to_start", hint: "JARVIS_EMPIRE=on krever medlemskap v2 (WP-MC2); se docs/runbooks/WPMCE_EMPIRE.md" }));
    process.exit(1);
  }
  const catalog = empireConnectorCatalog();
  console.log(JSON.stringify({ msg: "empire_tier_enabled" }));
  return {
    routes: new EmpireTierService({ pool: input.pool, policy: input.policy, catalog }),
    tierView: (tenantId) => readBusinessTierView(input.pool, catalog, tenantId)
  };
}
