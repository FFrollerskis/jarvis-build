import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { withTenantTransaction } from "@jarvis/core";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { SecretSink } from "./log-scanner.ts";
import { killPostmasterOf } from "./proc-table.ts";
import { ManagedProcess, onHardExit, type ProcessManager } from "./process-manager.ts";
import { buildServiceEnv, loadProfile, type Profile } from "./profile.ts";
import type { FakeWorld } from "./world/fake-world.ts";

const SUPERUSER = "postgres";
// Kun en loopback-bundet engangs-Postgres i testens egen tmp-mappe; samme fastsatte verdi som identitetsbeviset i startLeasedEmbeddedPostgres bruker.
const SUPERUSER_PASSWORD = "pw";

export interface TenantSeed {
  readonly tenantId: string;
  readonly personId: string;
  readonly memorySpaceId: string;
  readonly name: string;
}

export interface SystemDbDeps {
  readonly world: FakeWorld;
  readonly procs: ProcessManager;
  readonly profile: Profile;
  /** Rotmappe for denne kjøringen (cwd/HOME til CLI-prosessene ligger under den). */
  readonly tmp: string;
  /** Hvor hemmelighetene databasen lager (runtime-passord, engangsbilletter) meldes som kanarier, i samme øyeblikk de lages. */
  readonly secrets: SecretSink;
  /** Ekstra env KUN til migrate-kjøringen (kun navn i `SERVICE_ENV.migrate`), f.eks. plattformrollens egne credentials i full-profilen. */
  readonly migrateFlags?: Readonly<Record<string, string>>;
}

/**
 * Ekte embedded PostgreSQL (fenced port-lease + identitetsbevis) med den ekte migreringsveien: `apps/api/src/migrate-main.ts` kjøres som
 * prosess med ADMIN-config, akkurat som compose-tjenesten `migrate`. Runtime-rollen (`NOSUPERUSER NOBYPASSRLS`) lages av samme CLI
 * (`ensureRuntimeRole`); api og worker kobler KUN til som den. Eier-tenant/-person seedes av `seedOwner` i samme kjøring.
 */
export class SystemDb {
  readonly host = "127.0.0.1";
  readonly database = "jarvis_sys";
  readonly adminUser = SUPERUSER;
  readonly adminPassword = SUPERUSER_PASSWORD;
  readonly runtimeUser = "jarvis_sys_rt";
  /** Komponert i kjøretid (aldri en bokstavelig i kildekoden). */
  readonly runtimePassword: string = `rt${randomBytes(18).toString("hex")}`;
  readonly owner: TenantSeed = { tenantId: "tenant-sys-owner", personId: "person-sys-owner", memorySpaceId: "personal", name: "SysOwner" };
  readonly port: number;
  readonly adminPool: pg.Pool;
  #runtimePool: pg.Pool | undefined;
  #cliCount = 0;
  #tenantCount = 0;
  readonly #stopPg: () => Promise<void>;
  readonly #deps: SystemDbDeps;
  readonly #dataDir: string;
  /** Tar nødoppryddingen (se `start`) bort igjen når den vanlige stoppen er gjort. */
  readonly #unhook: () => void;

  private constructor(deps: SystemDbDeps, port: number, stopPg: () => Promise<void>, dataDir: string, unhook: () => void) {
    this.#deps = deps;
    this.port = port;
    this.#stopPg = stopPg;
    this.#dataDir = dataDir;
    this.#unhook = unhook;
    this.adminPool = new pg.Pool({ host: this.host, port, database: this.database, user: this.adminUser, password: this.adminPassword, max: 4 });
    this.adminPool.on("error", () => undefined);
    // Den som lager en hemmelighet melder den fra: runtime-passordet skal aldri stå i noen prosesslogg.
    deps.secrets.addCanary("db_runtime_password", this.runtimePassword);
  }

  /** Starter Postgres, oppretter databasen og kjører den ekte migreringen (inkl. eier-seed og runtime-rolle). */
  static async start(deps: SystemDbDeps): Promise<SystemDb> {
    const dataDir = await mkdtemp(join(tmpdir(), "jarvis-sys-pg-"));
    // Nødopprydding hvis testløperen avsluttes uten sin vanlige stopp (Ctrl+C, timeout/SIGTERM, krasj): postmasteren (kun hvis den fortsatt kjører mot
    // NETTOPP denne mappen) og datamappen. Registreres FØR oppstarten så en avbrutt oppstart også ryddes.
    const unhook = onHardExit(() => {
      killPostmasterOf(dataDir);
      // Postmasteren og barna kan fortsatt skrive noen millisekunder etter SIGQUIT: sletting prøves på nytt med økende ventetid.
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    let leased: Awaited<ReturnType<typeof startLeasedEmbeddedPostgres<EmbeddedPostgres>>>;
    try {
      leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dataDir, user: SUPERUSER, password: SUPERUSER_PASSWORD, port, persistent: false }));
    } catch (error) {
      unhook();
      await rm(dataDir, { recursive: true, force: true });
      throw error;
    }
    const db = new SystemDb(deps, leased.port, async () => {
      await leased.stop();
      await rm(dataDir, { recursive: true, force: true });
    }, dataDir, unhook);
    try {
      await leased.postgres.createDatabase(db.database);
      await db.migrate();
    } catch (error) {
      await db.stop().catch(() => undefined);
      throw error;
    }
    return db;
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  /** Hvor hemmeligheter denne kjøringen lager meldes som kanarier (`OwnerDevice` bruker den for enhetsnøkler og grants). */
  get secrets(): SecretSink {
    return this.#deps.secrets;
  }

  /**
   * Infra-env (kun nøklene compose setter som literaler) til en tjeneste som kobler til denne databasen. PATH er en TOM mappe eid av harnessen:
   * barneprosessene får verken curl, docker, git eller shell å finne (preloaden nekter dessuten all prosessstart; dette er andre lag, og et
   * selvstendig bevis på at ingen flyt trenger en binær fra verten).
   */
  infraEnv(): Record<string, string> {
    const bin = join(this.#deps.tmp, "bin");
    mkdirSync(bin, { recursive: true });
    return {
      PATH: bin,
      HOME: join(this.#deps.tmp, "home"),
      JARVIS_DB_HOST: this.host,
      JARVIS_DB_PORT: String(this.port),
      JARVIS_DB_NAME: this.database
    };
  }

  /** Env api/worker får for DB-tilgang: kun runtime-rollen (aldri admin). */
  runtimeServiceEnv(): Record<string, string> {
    return { JARVIS_DB_USER: this.runtimeUser, JARVIS_DB_PASSWORD: this.runtimePassword };
  }

  #cliEnv(owner: { tenantId: string; personId: string; name: string }, flags: Readonly<Record<string, string>> = {}, profile: Profile = this.#deps.profile): Record<string, string> {
    return buildServiceEnv({
      service: "migrate",
      profile,
      infra: this.infraEnv(),
      serviceEnv: {
        JARVIS_DB_ADMIN_USER: this.adminUser,
        JARVIS_DB_ADMIN_PASSWORD: this.adminPassword,
        ...this.runtimeServiceEnv(),
        JARVIS_TENANT_ID: owner.tenantId,
        JARVIS_OWNER_PERSON_ID: owner.personId,
        JARVIS_OWNER_NAME: owner.name,
        ...flags
      }
    });
  }

  async #runCli(entry: string, args: readonly string[], owner: { tenantId: string; personId: string; name: string }, flags: Readonly<Record<string, string>> = {}, profile?: Profile): Promise<string> {
    this.#cliCount += 1;
    const name = `${entry.replace(/-main\.ts$/, "")}-${this.#cliCount}`;
    const cwd = join(this.#deps.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    await mkdir(join(this.#deps.tmp, "home"), { recursive: true });
    const proc: ManagedProcess = this.#deps.procs.create({ name, service: "migrate", entry, args, env: this.#cliEnv(owner, flags, profile), cwd });
    await proc.start();
    let exit: { code: number | null; signal: NodeJS.Signals | null };
    try {
      exit = await proc.waitForExit(120_000);
    } catch (error) {
      const tail = proc.tail(2500);
      await proc.stop();
      throw new Error(`${(error as Error).message}\n${tail}`);
    }
    await proc.stop();
    if (exit.code !== 0) throw new Error(`cli_failed:${entry}:exit=${exit.code}\n${proc.tail(2500)}`);
    return proc.output();
  }

  /**
   * En av de ekte eier-CLI-ene (`apps/api/src/<entry>`) med nøyaktig den env-en eieren har på NAS (migrate-tjenesten: admin-database + eier-konfig), pluss radens flagg.
   * `buildServiceEnv` nekter alt som ikke står i `SERVICE_ENV.migrate`. Returnerer utdataene; en annen avslutningskode enn 0 kaster med halen av utdataene.
   * `profile` kjører CLI-en med en ANNEN profil enn systemets (tilbakerulling: samme database, færre flagg).
   */
  async runAdminCli(input: { entry: string; args: readonly string[]; flags?: Readonly<Record<string, string>>; profile?: string }): Promise<string> {
    return this.#runCli(input.entry, input.args, this.owner, input.flags ?? {}, input.profile === undefined ? undefined : loadProfile(input.profile));
  }

  /** Den ekte `migrate`-tjenesten: migrasjoner, eier-seed (tenant/person/enheter/memory space) og runtime-rolle. */
  async migrate(): Promise<string> {
    const output = await this.#runCli("migrate-main.ts", [], this.owner, this.#deps.migrateFlags ?? {});
    if (!output.includes("migrations_complete")) throw new Error(`migrate_incomplete\n${output.slice(-1500)}`);
    return output;
  }

  /** En ny, frisk tenant + person (+ memory space med egen id) per flyt, seedet som røyktesten gjør; enheten innrulleres via den ekte veien. */
  async addTenant(label: string): Promise<TenantSeed> {
    this.#tenantCount += 1;
    const slug = `${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${this.#tenantCount}`;
    const seed: TenantSeed = { tenantId: `tenant-sys-${slug}`, personId: `person-sys-${slug}`, memorySpaceId: `personal-sys-${slug}`, name: `Sys ${label}` };
    await this.adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, 'person')", [seed.tenantId, seed.name]);
    await this.adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $2)", [seed.personId, seed.name]);
    await this.adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [seed.personId, seed.tenantId]);
    await this.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [seed.memorySpaceId, seed.tenantId]);
    return seed;
  }

  /**
   * WP-SECFIX28 (D-534 b): utgående betalinger krever en aktiv dagsgrense (fail closed). Publiserer en romslig grense for tenanten (samme rad som eierens `finance-budget`-CLI skriver, `kind = 'payout_cap'`).
   */
  async allowPayouts(tenantId: string, currency = "NOK"): Promise<void> {
    await this.adminPool.query(
      `INSERT INTO finance_budgets (tenant_id, budget_id, version, kind, period, currency, hard_limit_minor, status, created_by)
       VALUES ($1, $2, 1, 'payout_cap', 'day', $3, 1000000000000, 'active', 'system:test')`,
      [tenantId, `utbetaling-day-${currency.toLowerCase()}`, currency]
    );
  }

  /**
   * Admin fjerner personens medlemskap i tenanten (en administrativ handling utenfor api-et; admin-SQL). Eksisterende enheter og grants står igjen:
   * spørsmålet flyten stiller er om api-et fortsatt godtar dem (identiteten slås opp på nytt per forespørsel).
   */
  async revokeMembership(tenant: TenantSeed): Promise<void> {
    const result = await this.adminPool.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [tenant.personId, tenant.tenantId]);
    if (result.rowCount !== 1) throw new Error(`revoke_membership_no_row:${tenant.tenantId}`);
  }

  /** Engangs innrulleringsbillett via den ekte CLI-en (`enroll-ticket-main.ts`, admin-config); billetten vises kun her og lagres kun som hash. */
  async issueEnrollmentTicket(input: { tenantId: string; personId: string; deviceId: string; kind: string }): Promise<string> {
    // Eier-konfigen i env er alltid den ekte eieren (som i produksjon); `--tenant`/`--person` velger hvem billetten gjelder.
    const output = await this.#runCli("enroll-ticket-main.ts", ["--kind", input.kind, "--tenant", input.tenantId, "--person", input.personId, "--device", input.deviceId, "--ttl-minutes", "15"], this.owner);
    const match = /billett[^\n]*\n\s*\n\s+([A-Za-z0-9_-]{32,})\s*\n/.exec(output);
    if (!match) throw new Error("enroll_ticket_not_found_in_output");
    const ticket = match[1] as string;
    // Billetten står legitimt i EN logg (CLI-en som viser den for eieren). Står den i en annen (api, worker, andre CLI-er), er det en lekkasje.
    this.#deps.secrets.addCanary(`enrollment_ticket:${input.deviceId}`, ticket, { except: (source) => /[\\/]enroll-ticket-\d+\.log$/.test(source) });
    return ticket;
  }

  /** Runtime-rollens egen pool (samme rolle api/worker bruker: RLS gjelder). */
  runtimePool(): pg.Pool {
    if (this.#runtimePool === undefined) {
      this.#runtimePool = new pg.Pool({ host: this.host, port: this.port, database: this.database, user: this.runtimeUser, password: this.runtimePassword, max: 3 });
      this.#runtimePool.on("error", () => undefined);
    }
    return this.#runtimePool;
  }

  /** Les som runtime-rollen med RLS-kontekst for `tenantId` (samme mekanisme som tjenestene: `set_config('jarvis.tenant_id')`). */
  async asTenant<T>(tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withTenantTransaction(this.runtimePool(), tenantId, fn);
  }

  async stop(): Promise<void> {
    await this.#runtimePool?.end().catch(() => undefined);
    await this.adminPool.end().catch(() => undefined);
    await this.#stopPg();
    this.#unhook();
  }
}
