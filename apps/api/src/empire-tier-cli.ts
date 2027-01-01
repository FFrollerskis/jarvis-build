// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { TENANT_ID_PATTERN } from "@jarvis/contracts";
import {
  empireFlagOn, listOrganizationTenants, readTierView, reconcileTier,
  type ConnectorCapabilityCatalog, type TierActor, type TierView
} from "@jarvis/empire-runtime";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MCE1: EIER-CLI for sikkerhetsnivå per virksomhet (`ops/nas/empire-tier.sh`, i `migrate`-tjenesten med admin-database). Kommandoer:
 *   status    [--tenant <id>]                          les (skriver aldri): lagret nivå, levende gulv og årsaker per virksomhet
 *   reconcile --tenant <id> [--confirm <id>]           tildel eller hev nivået (aldri senk); DRY-RUN uten --confirm
 *   reconcile --all [--confirm all]                    samme for alle virksomheter
 * Ingen kommando kan SETTE eller senke et nivå: det er eierens klasse D-endring via api (`POST /empire/tier/change`). Krever `JARVIS_EMPIRE=on` (ellers ingen databasetilgang).
 */
export interface EmpireTierCliContext {
  /** ADMIN-pool (kun `migrate`): virksomhetene kan listes; hver spørring filtrerer likevel eksplisitt på tenant. */
  readonly pool: pg.Pool;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly io: { out(line: string): void; err(line: string): void };
  readonly catalog: ConnectorCapabilityCatalog;
}

export const EMPIRE_TIER_COMMANDS: readonly string[] = Object.freeze(["status", "reconcile"]);
const USAGE = "bruk: empire-tier-main.ts <status [--tenant <id>] | reconcile (--tenant <id> [--confirm <id>] | --all [--confirm all])>";
const ACTOR: TierActor = Object.freeze({ person_id: "system", source: "cli" as const });

interface Args {
  readonly command: "status" | "reconcile";
  readonly tenant?: string;
  readonly all: boolean;
  readonly confirm?: string;
}

class UsageError extends Error {}

export function parseEmpireTierArgs(argv: readonly string[]): Args {
  const [command, ...rest] = argv;
  if (command !== "status" && command !== "reconcile") throw new UsageError("ukjent kommando");
  let tenant: string | undefined;
  let confirm: string | undefined;
  let all = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (token === "--all" && command === "reconcile" && !all) {
      all = true;
      continue;
    }
    const value = rest[i + 1];
    if (token === "--tenant" && tenant === undefined && value !== undefined && TENANT_ID_PATTERN.test(value)) tenant = value;
    else if (token === "--confirm" && command === "reconcile" && confirm === undefined && value !== undefined) confirm = value;
    else throw new UsageError("ukjent, duplisert eller ugyldig flagg");
    i += 1;
  }
  if (command === "reconcile" && (tenant === undefined) === !all) throw new UsageError("reconcile krever nøyaktig én av --tenant og --all");
  return { command, all, ...(tenant !== undefined ? { tenant } : {}), ...(confirm !== undefined ? { confirm } : {}) };
}

export function tierViewLine(view: TierView): string {
  if (!view.resolved) return `${view.tenant_id}: UAVKLART (${view.unresolved_reason}); lagret ${view.stored?.tier ?? "ingen"}`;
  const stored = view.stored === null ? "ikke tildelt" : `lagret ${view.stored.tier} (epoke ${view.stored.tier_epoch}, ${view.stored.assigned_by_kind === "person" ? "eier" : "regler"})`;
  return `${view.tenant_id}: ${stored}; gulv ${view.floor}; gjeldende ${view.effective_tier ?? "-"}; livssyklus ${view.lifecycle}; årsaker ${view.floor_reasons.join(",") || "ingen"}`;
}

/** Hva en utført avstemming ville gjort med denne visningen (kun til dry-run). */
export function reconcilePlan(view: TierView): string {
  if (!view.resolved) return "ingen endring (uavklart)";
  if (view.stored === null) return view.lifecycle === "removed" ? "ingen tildeling (fjernet virksomhet)" : `ville tildele ${view.floor}`;
  if (view.raise_pending) return `ville heve ${view.stored.tier} -> ${view.floor}`;
  return view.floor !== view.stored.floor || view.inventory_digest !== view.stored.inventory_digest ? "ville oppdatere lagret gulv (nivået uendret)" : "ingen endring";
}

export async function runEmpireTierCli(argv: readonly string[], rawCtx: EmpireTierCliContext): Promise<number> {
  const io = { out: (line: string) => rawCtx.io.out(terminalSafe(line)), err: (line: string) => rawCtx.io.err(terminalSafe(line)) };
  let args: Args;
  try {
    args = parseEmpireTierArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    io.err(err.message);
    io.err(USAGE);
    return 2;
  }
  if (!empireFlagOn(rawCtx.env)) {
    io.err("JARVIS_EMPIRE er ikke «on»: sikkerhetsnivå er av, ingenting leses eller skrives.");
    return 2;
  }
  const { pool, catalog } = rawCtx;
  const tenants = args.tenant !== undefined ? [args.tenant] : await listOrganizationTenants(pool);

  if (args.command === "status") {
    if (tenants.length === 0) io.out("ingen virksomheter med organisasjonsprofil");
    for (const tenant of tenants) io.out(tierViewLine(await readTierView(pool, catalog, tenant)));
    return 0;
  }

  const expected = args.all ? "all" : (args.tenant as string);
  if (args.confirm === undefined) {
    for (const tenant of tenants) {
      const view = await readTierView(pool, catalog, tenant);
      io.out(tierViewLine(view));
      io.out(`  DRY-RUN: ${reconcilePlan(view)}`);
    }
    io.out(`ingenting er endret; kjør på nytt med --confirm ${expected}`);
    return 0;
  }
  if (args.confirm !== expected) {
    io.err(`--confirm må være nøyaktig «${expected}»; ingenting er endret`);
    return 2;
  }
  let failed = 0;
  for (const tenant of tenants) {
    try {
      const result = await reconcileTier(pool, catalog, tenant, ACTOR);
      io.out(`${result.outcome}: ${tierViewLine(result.view)}`);
      if (result.outcome === "unresolved") failed += 1;
    } catch {
      io.err(`${tenant}: avstemmingen feilet (ingenting endret for denne virksomheten)`);
      failed += 1;
    }
  }
  return failed === 0 ? 0 : 3;
}

/**
 * Etter en UTFØRT (`--confirm`) tilkoblingsendring avstemmes virksomhetens nivå (kun med `JARVIS_EMPIRE=on`), så en ny kobling hever nivået uten ventetid. Feil her endrer aldri tilkoblingskommandoens utfall;
 * nivået avstemmes uansett ved neste lesing.
 */
export async function reconcileAfterConnectionCommand(input: {
  readonly argv: readonly string[];
  readonly exitCode: number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pool: pg.Pool;
  readonly io: { out(line: string): void; err(line: string): void };
  readonly catalog: () => ConnectorCapabilityCatalog;
}): Promise<void> {
  if (input.exitCode !== 0 || !input.argv.includes("--confirm") || !empireFlagOn(input.env)) return;
  const tenant = input.argv[input.argv.indexOf("--tenant") + 1];
  if (!input.argv.includes("--tenant") || tenant === undefined || !TENANT_ID_PATTERN.test(tenant)) return;
  try {
    const result = await reconcileTier(input.pool, input.catalog(), tenant, { person_id: "system", source: "connection" });
    input.io.out(terminalSafe(`sikkerhetsnivå: ${result.outcome}; ${tierViewLine(result.view)}`));
  } catch {
    input.io.err("sikkerhetsnivået kunne ikke avstemmes nå; kjør ops/nas/empire-tier.sh reconcile");
  }
}
