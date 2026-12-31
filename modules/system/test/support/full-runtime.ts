import { randomBytes, randomInt } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FileCheckpointSink } from "../../../core/src/audit-chain/file-sink.ts";
import { freePort, type System } from "../../src/index.ts";
import { osloDate, osloWeekday } from "../../src/scheduler.ts";

/**
 * Kjøretidsverdiene profilen `full` ikke kan stå i filen (WP-SYSXX: XX-02, XX-03 og XX-04): FakeWorld-adresser, midlertidige mapper, porter og falske nøkler komponert i kjøretid.
 * Registeret `config/system/gates.json` merker hver av dem `runtime`, konfigurasjon, infrastruktur eller en faket kobling; vakten flags.guard fester at denne filen ikke setter noe annet.
 * Faste flaggverdier hører hjemme i profilen, aldri her.
 */

const hex = (bytes = 12): string => randomBytes(bytes).toString("hex");

/** Plattform-databaserollen som migreringen oppretter for hvelvet (kun miljø; passordet komponeres per kjøring). */
export function platformDbFlags(): { readonly flags: Record<string, string>; readonly password: string } {
  const password = `sys-plat-${hex(18)}`;
  return { flags: { JARVIS_PLATFORM_DB_USER: "jarvis_platform_rt", JARVIS_PLATFORM_DB_PASSWORD: password }, password };
}

export interface FullRuntime {
  readonly api: Record<string, string>;
  readonly worker: Record<string, string>;
  /** Bedriftstenanten eieren har provisjonert med den ekte CLI-en (eieren er tenant-eier). */
  readonly orgTenantId: string;
  readonly telegramChatId: string;
  /** Oslo-datoen de daglige jobbene kjøres for (`runDailyJobs`); ukesbriefen settes til denne ukedagen, så den prøves uansett hvilken dag flyten går. */
  readonly jobsDay: string;
  readonly stripeWebhookSecret: string;
  readonly githubRepo: string;
  readonly kbDir: string;
  readonly checkpointDir: string;
  readonly jobRelayPort: number;
}

export interface FullRuntimeOptions {
  /** Passordet `platformDbFlags()` ga migreringen (meldes som kanari). */
  readonly platformPassword: string;
  /** Filene i eierens kunnskapsmappe (navn -> innhold). */
  readonly kbFiles?: Readonly<Record<string, string>>;
}

const IDP_HOST = "idp.example.invalid";

/** En minimal IdP (kun discovery): nok til at `/auth/oidc/start` kan sende brukeren videre. Innlogging ut over det er ikke modellert. */
function registerIdp(system: System): void {
  const issuer = `https://${IDP_HOST}/sys`;
  system.world.addVendor({
    id: "sys-idp",
    hosts: [IDP_HOST],
    pathPrefixes: [],
    handle: (request) =>
      request.method === "GET" && request.path === "/sys/.well-known/openid-configuration"
        ? {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, code_challenge_methods_supported: ["S256"],
              response_types_supported: ["code"], grant_types_supported: ["authorization_code"], id_token_signing_alg_values_supported: ["RS256"]
            })
          }
        : undefined
  });
}

/**
 * Forbereder alt `full` trenger utenom profilfilen: provisjonerer bedriftstenanten, registrerer faker (GitHub-repo, IdP, hjerteslagsmonitor, Google OAuth),
 * lager mappene, og returnerer miljøet api og worker skal startes med. MÅ kalles FØR prosessene startes (vertsrutene sendes ved oppstart).
 */
export async function prepareFullRuntime(system: System, options: FullRuntimeOptions): Promise<FullRuntime> {
  system.scanner.addCanary("platform_db_password", options.platformPassword);
  const owner = system.db.owner;
  const slug = "sys-org-full";
  const orgTenantId = `tenant-${slug}`;
  await system.db.runAdminCli({ entry: "provision-business-tenant-main.ts", args: ["--name", "Sys Org Full", "--slug", slug, "--confirm", orgTenantId], flags: {} });

  const githubRepo = "sys-owner/sys-repo";
  const telegramChatId = String(900_000_000 + randomInt(1_000_000));
  const google = { clientId: `sys-gid-${hex(6)}`, clientSecret: `sys-gsec-${hex()}`, refreshToken: `sys-gtok-${hex()}` };
  system.vendors.github.setRepo(githubRepo);
  system.vendors.google.expectOAuth(google);
  registerIdp(system);
  system.world.addVendor({ id: "sys-heartbeat", hosts: [], pathPrefixes: ["/sys-heartbeat/"], handle: () => ({ status: 200, body: "ok" }) });

  const tmp = system.tmp;
  const kbDir = join(tmp, "kb");
  const checkpointDir = join(tmp, "checkpoints");
  const visionDir = join(tmp, "vision");
  for (const dir of [kbDir, checkpointDir, visionDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(options.kbFiles ?? { "notat.md": "# Notat\nSyntetisk innhold i kunnskapsmappen.\n" })) writeFileSync(join(kbDir, name), content);
  await new FileCheckpointSink(checkpointDir).acknowledge();
  const backupStatus = join(tmp, "backup-status.json");
  writeFileSync(backupStatus, JSON.stringify({ ok: true, finished_at: new Date().toISOString() }));
  const jobRelayPort = await freePort();
  const stripeWebhookSecret = `sys-whsig-${hex()}`;
  const jobsDay = osloDate();

  const common: Record<string, string> = {
    OPENAI_API_KEY: `sys-oa-${hex()}`,
    KIMI_API_KEY: `sys-km-${hex()}`,
    HERMES_API_KEY: `sys-hm-${hex()}`,
    JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
    LOCAL_LLM_BASE_URL: `${system.world.url}/model/local-llm`,
    JARVIS_TELEGRAM_TOKEN: `sys-tg-${hex(10)}`,
    JARVIS_TELEGRAM_CHAT_ID: telegramChatId,
    JARVIS_GOOGLE_CLIENT_ID: google.clientId,
    JARVIS_GOOGLE_CLIENT_SECRET: google.clientSecret,
    JARVIS_GOOGLE_TOKEN: google.refreshToken,
    // Gmail-koblingen fornyer mot samme Google-konto: samme oppdateringsnøkkel som den falske OAuth-en godtar.
    JARVIS_EMAIL_TOKEN: google.refreshToken,
    JARVIS_GOOGLE_ACCOUNT: "sys.eier@example.invalid",
    JARVIS_GITHUB_TOKEN: `sys-gh-${hex()}`,
    JARVIS_GITHUB_REPO: githubRepo
  };
  const api: Record<string, string> = {
    ...common,
    JARVIS_BACKGROUND_YIELD_MAX_MS: "0",
    JARVIS_BUSINESS_WEEKLY_BRIEF_WEEKDAY: String(osloWeekday(jobsDay)),
    JARVIS_SECEVENTS_RECIPIENT: telegramChatId,
    JARVIS_SECEVENTS_CREDENTIAL: `123456789:${hex(20)}`,
    JARVIS_SLACK_BOT_TOKEN: `sys-sl-${hex()}`,
    JARVIS_SLACK_SIGNING_SECRET: `sys-slsig-${hex()}`,
    JARVIS_TWILIO_ACCOUNT_SID: `SysFakeSid${hex(8)}`,
    JARVIS_TWILIO_AUTH_TOKEN: `sys-tw-${hex()}`,
    JARVIS_TWILIO_FROM_NUMBER: "+4700000000",
    JARVIS_STRIPE_SECRET_KEY: `sys-stripe-${hex()}`,
    JARVIS_STRIPE_TENANT_ID: owner.tenantId,
    JARVIS_STRIPE_WEBHOOK_SECRET: stripeWebhookSecret,
    JARVIS_COMMS_CONTENT_PEPPER: `sys-pepper-${hex(24)}`,
    JARVIS_COMMS_TENANT_ID: owner.tenantId,
    JARVIS_RECOVERY_SOURCE_KEY: `sys-rec-${hex(24)}`,
    JARVIS_PRODUCT_USAGE_TENANT_ID: orgTenantId,
    JARVIS_PRODUCT_USAGE_WEBHOOK_SECRET: `sys-usage-${hex(24)}`,
    JARVIS_TELEPHONY_WEBHOOK_SECRET: `sys-tel-${hex(24)}`,
    JARVIS_BUSINESS_INTERNAL_TOKEN: `sys-biz-${hex(24)}`,
    JARVIS_UPTIME_HEARTBEAT_URL: `${system.world.url}/sys-heartbeat/uptime`,
    JARVIS_BACKUP_STATUS_FILE: backupStatus,
    JARVIS_VISION_STORAGE_DIR: visionDir,
    JARVIS_VISION_LOCAL_URL: `${system.world.url}/model/vision-local`
  };
  const worker: Record<string, string> = {
    ...common,
    JARVIS_WATCHDOG_HEARTBEAT_URL: `${system.world.url}/sys-heartbeat/watchdog`,
    // Ingen `trust` satt: kilden får standarden (ubetrodd), slik ubetrodd innhold skal behandles.
    JARVIS_KNOWLEDGE_SOURCES: JSON.stringify([{ id: "notater", kind: "filesystem", memory_space: "personal", path: kbDir }]),
    JARVIS_KNOWLEDGE_FS_ROOTS: kbDir,
    JARVIS_MC_AUDIT_CHECKPOINT_DIR: checkpointDir,
    JARVIS_JOB_MODEL_RELAY_PORT: String(jobRelayPort)
  };
  for (const env of [api, worker]) {
    for (const [name, value] of Object.entries(env)) if (/TOKEN|SECRET|API_KEY|CREDENTIAL|PEPPER|SOURCE_KEY/.test(name)) system.scanner.addCanary(name, value);
  }
  return { api, worker, orgTenantId, telegramChatId, jobsDay, stripeWebhookSecret, githubRepo, kbDir, checkpointDir, jobRelayPort };
}
