// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  experienceStats, forgetExperience, getExperience, isExperienceId, listExperiences, parseListFilter, purgeExpiredExperiences,
  type LearningPool
} from "@jarvis/learning";
import { experienceRetentionWindows, experienceWritePorts, parseExperienceFlag } from "./experience-ledger-wiring.ts";

/**
 * WP-CI1a: eierens kommandolinje for erfaringsregisteret (status, list, show, forget, purge). Samme tjenester og samme RLS som HTTP-rutene, kjørt av den som har tilgang til maskinen. Eierens innsyn og sletting
 * virker UANSETT `JARVIS_CI_EXPERIENCE`: avslått flagg stopper fangsten og den automatiske oppryddingen, aldri eierens rett til å se og fjerne. `status` viser flagget. `forget` og `purge` (utløpte rader) er
 * tørrkjøringer uten `--confirm <tenant>`. Ingen hemmeligheter og intet innhold skrives ut: registeret har kun referanser, lukkede trekk og tellere.
 */
export const EXPERIENCE_CLI_USAGE = "bruk: experience-ledger <status|list|show|forget|purge> --tenant <id> [--id exp_...] [--space <rom>] [--family <familie>] [--outcome SUCCESS|FAILED|UNKNOWN] [--limit n] [--before exp_...] [--confirm <tenant>]";

export interface ExperienceCliDeps {
  pool: LearningPool;
  env: Readonly<Record<string, string | undefined>>;
  owner: { owner_person_id: string };
  io: { out(line: string): void; err(line: string): void };
}

const FLAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  status: ["tenant"],
  list: ["tenant", "space", "family", "outcome", "limit", "before"],
  show: ["tenant", "id"],
  forget: ["tenant", "id", "confirm"],
  purge: ["tenant", "confirm"]
});

function parseArgs(argv: readonly string[]): { command: string; flags: Record<string, string> } | undefined {
  const [command, ...rest] = argv;
  if (command === undefined || !Object.hasOwn(FLAGS, command) || rest.length % 2 !== 0) return undefined;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i] as string;
    const value = rest[i + 1] as string;
    const key = name.startsWith("--") ? name.slice(2) : "";
    if (!(FLAGS[command] as readonly string[]).includes(key) || Object.hasOwn(flags, key) || value.length === 0 || value.length > 200) return undefined;
    flags[key] = value;
  }
  return flags["tenant"] === undefined ? undefined : { command, flags };
}

/** Exit-koder: 0 ok, 2 bruksfeil, 4 nektet eller ikke funnet. Feil fra databasen forplanter seg til kalleren (inngangen viser aldri meldingen). */
export async function runExperienceLedgerCli(argv: readonly string[], deps: ExperienceCliDeps): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed === undefined) {
    deps.io.err(EXPERIENCE_CLI_USAGE);
    return 2;
  }
  const { command, flags } = parsed;
  const tenantId = flags["tenant"] as string;
  const print = (value: unknown): void => deps.io.out(JSON.stringify(value));

  // Kun `status` leser flagget: innsyn og sletting (list, show, forget, purge) skal virke også når det er av eller feilskrevet.
  if (command === "status") {
    let enabled: boolean;
    try {
      enabled = parseExperienceFlag(deps.env);
    } catch {
      deps.io.err("nektet: ci_experience_flag_invalid (JARVIS_CI_EXPERIENCE har en ukjent verdi)");
      return 4;
    }
    print({ flag: enabled ? "on" : "off", tenant: tenantId, stats: await experienceStats(deps.pool, tenantId) });
    return 0;
  }
  if (command === "purge") {
    const dryRun = flags["confirm"] !== tenantId;
    const result = await purgeExpiredExperiences({
      pool: deps.pool, tenantId, windows: experienceRetentionWindows(deps.env), ports: experienceWritePorts(), dryRun, actorPersonId: deps.owner.owner_person_id
    });
    print(dryRun ? { dry_run: true, would_purge: result } : { purged: result });
    if (dryRun) deps.io.err(`dry-run: legg til --confirm ${tenantId} for å slette de utløpte radene`);
    return 0;
  }
  if (command === "list") {
    const filter = parseListFilter({
      memory_space: flags["space"], task_family: flags["family"], outcome: flags["outcome"], before: flags["before"],
      limit: flags["limit"] === undefined ? undefined : Number(flags["limit"])
    });
    if (!filter.ok) {
      deps.io.err(`ugyldig filter: ${filter.field}`);
      return 2;
    }
    print({ experiences: await listExperiences(deps.pool, tenantId, filter.filter) });
    return 0;
  }

  const experienceId = flags["id"];
  if (!isExperienceId(experienceId)) {
    deps.io.err("--id må være en erfarings-id (exp_ etterfulgt av 32 hex-tegn)");
    return 2;
  }
  const detail = await getExperience(deps.pool, tenantId, experienceId);
  if (detail === undefined) {
    deps.io.err("ikke funnet");
    return 4;
  }
  if (command === "show") {
    print(detail);
    return 0;
  }
  if (flags["confirm"] !== tenantId) {
    print({ dry_run: true, would_forget: detail.experience["experience_id"], missed_opportunities: detail.missed_opportunities.length, corrections: detail.corrections.length });
    deps.io.err(`dry-run: legg til --confirm ${tenantId} for å glemme`);
    return 0;
  }
  const result = await forgetExperience({ pool: deps.pool, tenantId, ports: experienceWritePorts() }, experienceId, deps.owner.owner_person_id);
  print(result);
  return result.forgotten ? 0 : 4;
}
