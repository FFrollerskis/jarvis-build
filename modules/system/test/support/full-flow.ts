import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { API_SRC_DIR, PREFIX_MODULES, REPO_ROOT, dailyJobNames, extractRouteLiterals, readApiSources, sweepLiterals, until, type ApiHandle, type ManagedProcess, type System } from "../../src/index.ts";
import { jobsRunDay, osloEvening } from "../../src/scheduler.ts";
import type { FullRuntime } from "./full-runtime.ts";

/** Delte hjelpere for flytene som kjører hele systemet (XX-02, XX-03 og XX-04). Ingen produksjonskode: kun lesing av kilder og de ekte CLI-ene. */

export const BASELINE_ROUTES_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "baseline-routes.json");

/** Stien slik serveren ser den (`/a/./b` blir `/a/b`). */
export const normalized = (path: string): string => new URL(path, "http://sys.invalid").pathname;

/** Utviklerruter (kun `enableDevRoutes`, aldri satt av main): lest fra den innsjekkede baseline-tabellen. */
export function devOnlyPaths(): Set<string> {
  const fixture = JSON.parse(readFileSync(BASELINE_ROUTES_PATH, "utf8")) as { routes: ReadonlyArray<{ path: string; gate?: string }> };
  return new Set(fixture.routes.filter((row) => row.gate === "dev_only").map((row) => normalized(row.path)));
}

/** Rutene `full` MÅ montere, lest fra kildene: literalene i server.ts, eksporterte `*_PATH`-konstanter og alle stiliteraler under de delegerte prefiksene. */
export function sourcedRoutes(): Set<string> {
  const files = readApiSources();
  const server = extractRouteLiterals(readFileSync(join(API_SRC_DIR, "server.ts"), "utf8")).map((route) => route.path);
  const constants = files.flatMap((file) => [...file.text.matchAll(/export const [A-Z0-9_]+_PATH(?:\s*:\s*[^=]+)?\s*=\s*"(\/[^"]+)"/g)].map((match) => match[1] as string));
  const prefixes = Object.keys(PREFIX_MODULES);
  const delegated = sweepLiterals(files).filter((literal) => !literal.endsWith("/") && prefixes.some((prefix) => literal.startsWith(prefix)));
  const dev = devOnlyPaths();
  return new Set([...server, ...constants, ...delegated].map(normalized).filter((path) => !dev.has(path)));
}

/** Arbeidstreet: ingen flyt får skrive i repoet. */
export const gitStatus = (): string =>
  execFileSync("git", ["--no-optional-locks", "-c", `safe.directory=${REPO_ROOT}`, "-C", REPO_ROOT, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });

/** Sendestien til plattformens egen varslingsbot (sikkerhets- og gjenopprettingsvarsler). */
export const platformAlertPath = (runtime: FullRuntime): string => `/bot${runtime.api["JARVIS_SECEVENTS_CREDENTIAL"]}/sendMessage`;

/** Sondene uten identitet mot webhookene: fast avslag (ingen signatur/nøkkel), aldri innhold. */
export function allowProbeRefusals(system: System): void {
  const reason = "rutesonden uten identitet mot webhooken: fast avslag (ingen signatur/nøkkel), aldri innhold";
  for (const provider of ["neonomics", "stripe", "vipps", "wallester"]) system.allowStderr({ msg: "finance_webhook_refused", match: { provider }, reason });
  for (const provider of ["slack", "twilio"]) system.allowStderr({ msg: "comms_webhook_rejected", match: { provider, reason: "missing_header" }, reason });
  system.allowStderr({ msg: "product_usage_webhook_rejected", match: { reason: "missing_signature_header" }, reason });
}

/**
 * Q-48: en bedriftstenant uten egne tilkoblinger får ærlige feil fra de tre synkjobbene (aldri eierens legitimasjon). Eierens valg (D-450, D-442/D-443). Bare disse, med nøyaktig disse verdiene, tillates.
 */
export function allowQ48(system: System, org: string): void {
  const reason = "Q-48: bedriftstenanten har ingen egne tilkoblinger; synken feiler ærlig og rører aldri eierens nøkler (D-442/D-443, D-450)";
  const denied = "credential_not_bound_to_identity";
  for (const msg of ["support_inbox_sync_tenant_failed", "conversation_graph_sync_tenant_failed"]) system.allowStderr({ msg, match: { tenant_id: org, error: denied }, reason });
  const summaries: Record<string, string> = {
    "support-inbox-sync": `support-inbox-sync: 1 tenant-feil (${org}: ${denied})`,
    "conversation-graph-sync": `conversation-graph-sync: 1 tenant-feil (${org}: ${denied})`,
    "business-events-sync": `business-events-sync: 2 tenant-feil (${org}/gmail: ${denied}; ${org}/calendar: ${denied})`
  };
  for (const [job_name, error] of Object.entries(summaries)) system.allowStderr({ msg: "daily_scheduler_tick_failed", match: { job_name, error }, reason });
}

const GATES_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "config", "system", "gates.json");

/** Miljøet etter tilbakerulling: hvert FLAGG (etter flaggregisteret) er fjernet; tilkoblinger, nøkler, konfigurasjon og infrastruktur står igjen. */
export function withoutFlags(env: Readonly<Record<string, string>>): Record<string, string> {
  const flags = new Set(Object.keys((JSON.parse(readFileSync(GATES_PATH, "utf8")) as { flags: Record<string, unknown> }).flags));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !flags.has(name)));
}

/**
 * Destruktive setninger i en migrering (kommentarer fjernet): sletting eller omdøping av en tabell, kolonne, skjema, type eller visning, tømming av en tabell og typeendring av en kolonne.
 * `DELETE FROM` i funksjonskropper (oppbevaringsjobbene) kjører ikke under migrering og regnes ikke.
 */
export function destructiveStatements(sql: string): string[] {
  const code = sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
  const patterns = [
    /\bDROP\s+(?:TABLE|COLUMN|SCHEMA|TYPE|VIEW|MATERIALIZED\s+VIEW|DATABASE)\b/gi,
    /\bRENAME\s+(?:TO|COLUMN|CONSTRAINT|VALUE)\b/gi,
    /(?:^|;)\s*TRUNCATE\s+(?:TABLE\s+)?[A-Za-z_"]/gim,
    /\bALTER\s+COLUMN\s+[A-Za-z_"0-9]+\s+(?:SET\s+DATA\s+)?TYPE\b/gi,
    /\bALTER\s+TABLE\s+[^;]*?\bDROP\s+(?!CONSTRAINT|NOT\s+NULL|DEFAULT)[A-Za-z_"]+/gi
  ];
  return patterns.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[0].trim().replace(/\s+/g, " ")));
}

export interface SchedulerRow {
  readonly job_name: string;
  readonly completed_at: Date | null;
  readonly last_error: string | null;
}

/**
 * Kjør api-ets daglige jobber (alle registrerte, radar-sveipet unntatt: det har kun eksterne kilder) ferdig NÅ: klokken flyttes fram til kl. 23 i Oslo på kjøredatoen (aldri bakover), intervallene fyres, og klokken flyttes tilbake.
 * Kjøredatoen har alltid ukesbriefens ukedag (`jobsRunDay`): `runtime.jobsDay`, eller samme dag en uke senere når døgnet har skiftet (eller nesten) siden oppsettet. Returnerer kjøredatoens rader i `scheduler_state`, og krever at
 * ukesbriefen faktisk ble prøvd: org-tenanten er ikke suveren i `full` (Q-54), så den hoppes bevisst over. Jobbene kjører ikke igjen for den datoen, så bakgrunnskall mot leverandørfakene blandes ikke inn i senere kontroller.
 */
export async function runDailyJobs(system: System, api: ApiHandle, runtime: Pick<FullRuntime, "jobsDay" | "orgTenantId">): Promise<SchedulerRow[]> {
  const day = jobsRunDay(runtime.jobsDay);
  // `shiftTime(0)` gir forskyvningen som allerede ligger på prosessen (flyter flytter klokken for å nullstille rategrenser).
  const offset = Math.max(0, osloEvening(day) - (Date.now() + await api.proc.shiftTime(0)));
  await api.proc.shiftTime(offset);
  await api.proc.fireIntervals(60_000);
  const expected = dailyJobNames().filter((name) => name !== "evolution-radar-sweep");
  const rows = await until("alle daglige jobber", async () => {
    const found = (await system.db.adminPool.query("SELECT job_name, completed_at, last_error FROM scheduler_state WHERE run_date = $1::date ORDER BY job_name", [day])).rows as SchedulerRow[];
    const byName = new Map(found.map((row) => [row.job_name, row]));
    return expected.every((name) => byName.get(name)?.completed_at != null || byName.get(name)?.last_error != null) ? found : undefined;
  }, 90_000, 500);
  await api.proc.shiftTime(-offset);
  const tried = (line: string): boolean => line.includes('"business_weekly_brief_skipped"') && line.includes(`${runtime.orgTenantId}:owner_not_sovereign`);
  await until("ukesbriefen prøvd og bevisst hoppet over for org-tenanten", async () => api.proc.allOutput().split("\n").some(tried) || undefined, 10_000, 100);
  return rows;
}

/**
 * Kunnskapssynken går av seg selv ca. 20 s etter at workeren starter, og entitetspasset over `file` er et strukturert modellkall. Ventes det ikke ut, kan det spise et manussteg lagt i køen for minneuttrekket
 * (fakta og karantene uteblir da tilfeldig).
 */
export async function firstKnowledgeSync(system: System, worker: ManagedProcess, file: string): Promise<void> {
  await until("kunnskapssynken med entitetspasset", async () => {
    await worker.fireIntervals(25_000);
    return system.vendors.model.calls.some((call) => call.structured && JSON.stringify(call.messages).includes(file)) ? true : undefined;
  }, 90_000, 2_000);
}

/** Linjen porten skriver når en skytur nektes før vilkårene er godkjent (én JSON-post): tillates kun med nøyaktig disse feltene. */
export const EGRESS_DENIED_LINE = {
  msg: "ai_egress.denied", match: { surface: "model_gateway", provider: "openai", service: "llm", data_class: "S2", reason: "provider_terms_not_approved" }
} as const;

/**
 * Eieren godkjenner skyleverandøren med de ekte CLI-ene: vilkårene i plattformregisteret og verifiseringen (juridisk og teknisk) i hver tenant.
 * `evidence` er en syntetisk, ugjennomsiktig referanse.
 */
export async function approveCloudAi(system: System, tenantIds: readonly string[], evidence: string): Promise<void> {
  await system.db.runAdminCli({
    entry: "ai-egress-main.ts",
    args: ["registry-set", "--provider", "openai", "--service", "llm", "--verification", "VERIFIED", "--evidence", evidence, "--owner", "platform_operator",
      "--max-class", "S2", "--enabled", "true", "--reason", "owner_decision", "--confirm", "openai/llm"]
  });
  for (const tenant of tenantIds) {
    await system.db.runAdminCli({ entry: "connections-main.ts", args: ["provider-seed", "--tenant", tenant, "--providers", "openai", "--confirm", tenant] });
    const listed = await system.db.runAdminCli({ entry: "connections-main.ts", args: ["provider-list", "--tenant", tenant, "--provider", "openai"] });
    const ids = [...new Set(listed.match(/pver_[0-9A-Za-z]{26}/g) ?? [])];
    if (ids.length !== 2) throw new Error(`provider_verification_rows:${tenant}:${ids.length}`);
    for (const id of ids) {
      await system.db.runAdminCli({ entry: "connections-main.ts", args: ["provider-set", "--tenant", tenant, "--verification", id, "--to", "waived", "--evidence", evidence, "--confirm", id] });
    }
  }
}
