import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLATFORM_SEED_SPECS, PlatformRegistryError, PlatformSecretRegistry, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InfisicalPlatformSecretProvider } from "@jarvis/tool-gateway";
import { FakePlatformInfisical } from "../../../modules/tool-gateway/test/support/fake-infisical-platform.ts";
import { PLATFORM_CLI_COMMANDS, runPlatformSecretsCli, type CliDeps } from "../src/platform-secrets-cli.ts";
import { openPlatformRuntime, type PlatformRuntime } from "../src/platform-secrets-runtime.ts";
import { bootstrapPlatformRole } from "../src/platform-vault-wiring.ts";

/**
 * WP-MC5a (K3/K5/K9): plattform-CLI-en mot EKTE Postgres (som plattformrollen) og en lokal fake Infisical. Bevist: DORMANT uten bryteren (kode 5, ingenting åpnet), tørrkjøring som standard for alt som oppretter/endrer/
 * avvikler, alt revidert med eier/kilde/task/session, vault-oppføringer bekreftes KUN etter at verdien finnes i hvelvet (metadata, aldri lest), special krever attestert prosedyre, og at INGEN verdi, ingen klienthemmelighet
 * og ingen token noen gang står i utdata.
 */
const VALUE = ["cli-plattform-verdi", "e41b7a09c2d5836f"].join("-");
const PW_PLATFORM = "CliPlatformPassw0rd-AAAAAAAAAAAA";
const OWNER_ID = "person-owner-1";
const clock = { current: new Date("2026-12-01T12:00:00.000Z") };
const now = (): Date => new Date(clock.current.getTime());
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let fx: FakePlatformInfisical;
let port = 0;
let session = 0;
const allOutput: string[] = [];

const baseEnv = (over: Record<string, string> = {}): Record<string, string> => ({
  JARVIS_PLATFORM_VAULT: "on", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(port), JARVIS_DB_NAME: "jarvis_test", JARVIS_DB_USER: "jarvis_runtime_c", JARVIS_DB_PASSWORD: "CliRuntimePassw0rd-BBBBBBBBBBBB",
  JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: "pw", JARVIS_PLATFORM_DB_USER: "jarvis_platform_c", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM, JARVIS_OWNER_PERSON_ID: OWNER_ID,
  INFISICAL_PLATFORM_URL: fx.baseUrl, INFISICAL_PLATFORM_CLIENT_ID: fx.clientId, INFISICAL_PLATFORM_CLIENT_SECRET: fx.clientSecret, INFISICAL_PLATFORM_PROJECT_ID: fx.projectId, INFISICAL_PLATFORM_ENV: "prod", ...over
});

async function cli(args: string[], envOver: Record<string, string> = {}, unset: string[] = []): Promise<{ code: number; out: string; err: string }> {
  const env: Record<string, string | undefined> = baseEnv(envOver);
  for (const k of unset) delete env[k];
  const out: string[] = [];
  const err: string[] = [];
  session += 1;
  const deps: CliDeps = { env, open: (e) => openPlatformRuntime(e, { now }), now, sessionId: () => `cli-session-${session}` };
  const code = await runPlatformSecretsCli(args, deps, { out: (l) => out.push(l), err: (l) => err.push(l) });
  allOutput.push(...out, ...err);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const count = async (sql: string, params: unknown[] = []): Promise<number> => Number(((await admin.query(sql, params)).rows[0] as { n: string }).n);

beforeAll(async () => {
  fx = new FakePlatformInfisical();
  await fx.start();
  fx.clock = () => clock.current.getTime();
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-cli-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw", max: 3 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  const boot = await bootstrapPlatformRole(admin, baseEnv());
  expect(boot).toMatchObject({ msg: "platform_role_ensured" });
}, 240_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
  await fx?.stop();
}, 120_000);

beforeEach(() => {
  clock.current = new Date("2026-12-01T12:00:00.000Z");
});

describe("A: bruk, DORMANT og feilkonfigurasjon (ingenting åpnes uten bryteren)", () => {
  it("ingen/ukjent kommando, ukjent/duplisert flagg, manglende verdi og feil antall argumenter gir kode 2", async () => {
    expect((await cli([])).code).toBe(2);
    for (const bad of [["write"], ["read"], ["delete"], ["set-secret"], ["STATUS"], ["toString"], ["__proto__"]]) expect((await cli(bad)).code, bad.join(" ")).toBe(2);
    expect((await cli(["status", "--json"])).code).toBe(2);
    expect((await cli(["list", "--status"])).err).toMatch(/mangler verdi/);
    expect((await cli(["list", "--status", "active", "--status", "active"])).err).toMatch(/flere ganger/);
    expect((await cli(["show"])).code).toBe(2);
    expect((await cli(["show", "a", "b"])).code).toBe(2);
    expect((await cli(["list", "--status", "ugyldig"])).err).toMatch(/må være en av/);
  });

  it("bryteren AV: kode 5 med DORMANT-melding, og databasen er aldri åpnet (ingen oppføringer, ingen revisjon)", async () => {
    for (const raw of ["", "off", "ON", "true"]) {
      const r = await cli(["status"], { JARVIS_PLATFORM_VAULT: raw });
      expect(r.code, raw).toBe(5);
      expect(r.err).toMatch(/DORMANT/);
      // WP-SECFIX8 (H2): en skrivefeil meldes som ugyldig verdi (api, worker og migrate nekter å starte med den), ikke som «ikke slått på».
      expect(r.err.includes("ugyldig verdi"), raw).toBe(raw === "ON" || raw === "true");
    }
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry")).toBe(0);
  });

  it("mangler eier-id -> 2; mangler plattformnøkler -> 5 med FASTE koder (aldri verdier)", async () => {
    expect((await cli(["status"], {}, ["JARVIS_OWNER_PERSON_ID"])).code).toBe(2);
    const r = await cli(["status"], { JARVIS_PLATFORM_DB_USER: "" });
    expect(r.code).toBe(5);
    expect(r.err).toContain("JARVIS_PLATFORM_DB_USER:missing");
    const reused = await cli(["status"], { JARVIS_PLATFORM_DB_PASSWORD: "CliRuntimePassw0rd-BBBBBBBBBBBB" });
    expect(reused.err).toContain("JARVIS_PLATFORM_DB_PASSWORD:reused");
    expect(reused.err).not.toContain("CliRuntimePassw0rd");
  });

  it("feil databasepassord for plattformrollen -> kode 4 (utilgjengelig) uten tilkoblingsdetaljer i meldingen", async () => {
    const r = await cli(["status"], { JARVIS_PLATFORM_DB_PASSWORD: "FeilPassordFeilPassordFeil-123" });
    expect(r.code).toBe(4);
    expect(r.err).toContain("platform_db_unavailable");
    expect(r.err).not.toMatch(/127\.0\.0\.1|password|FeilPassord/i);
  });

  it("registerfeil under en kommando: db_error -> 4 (utilgjengelig), annen avvisning -> 3, ukjent feil -> 4 med KUN feilnavnet (meldingen kan baere tilkoblingsdetaljer og gjengis aldri)", async () => {
    const run = async (error: unknown): Promise<{ code: number; err: string }> => {
      const throwing = async (): Promise<never> => { throw error; };
      const runtime = { pool: {}, registry: { list: throwing, getRotationPolicy: throwing }, vault: null, provider: null, vaultProblems: [], close: async () => undefined } as unknown as PlatformRuntime;
      const out: string[] = [];
      const err: string[] = [];
      session += 1;
      const deps: CliDeps = { env: baseEnv(), open: async () => ({ ok: true, runtime }), now, sessionId: () => `cli-session-${session}` };
      const code = await runPlatformSecretsCli(["list"], deps, { out: (l) => out.push(l), err: (l) => err.push(l) });
      allOutput.push(...out, ...err);
      return { code, err: err.join("\n") };
    };
    const db = await run(new PlatformRegistryError("db_error:23505:platform_secret_registry_pkey"));
    expect(db.code).toBe(4);
    expect(db.err).toBe("avvist: db_error:23505:platform_secret_registry_pkey");
    const refused = await run(new PlatformRegistryError("not_found"));
    expect(refused.code).toBe(3);
    expect(refused.err).toBe("avvist: not_found");
    const detail = ["host=10.0.0.5", ["pass", "word=hunter2-lekkasje"].join("")].join(" ");
    const unknown = await run(new TypeError(`connect ECONNREFUSED ${detail}`));
    expect(unknown.code).toBe(4);
    expect(unknown.err).toBe("intern feil: TypeError");
    expect(unknown.err).not.toMatch(/10\.0\.0\.5|hunter2|ECONNREFUSED/);
    const notAnError = await run("streng-som-kastes");
    expect(notAnError).toEqual({ code: 4, err: "intern feil: ukjent" });
  });
});

describe("B: status, seed (tørrkjøring som standard), liste", () => {
  it("status på tomt register: kode 0, kobler til som plattformrollen, viser hvelvet som konfigurert for prod uten å kontakte det", async () => {
    const r = await cli(["status"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("tilkoblet som jarvis_platform_c");
    expect(r.out).toContain("oppføringer: 0");
    expect(r.out).toContain("konfigurert for miljø prod");
    expect(fx.requests).toEqual([]);
  });

  it("seed uten --confirm er en TØRRKJØRING (ingenting skrives); --confirm må være NØYAKTIG miljøet; miljø er påkrevd og lukket", async () => {
    const dry = await cli(["seed", "--environment", "prod"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`${PLATFORM_SEED_SPECS.length} nye`);
    expect(dry.out).toContain("Tørrkjøring: ingenting er skrevet");
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry")).toBe(0);
    expect((await cli(["seed", "--environment", "prod", "--confirm", "staging"])).code).toBe(2);
    expect((await cli(["seed"])).code).toBe(2);
    expect((await cli(["seed", "--environment", "produksjon"])).code).toBe(2);
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry")).toBe(0);
  });

  it("seed --confirm prod registrerer alt som not_migrated, reviderer med eier/kilde/task/session, og skriver ut eierens sjekkliste S1-S10; gjentakelse er idempotent", async () => {
    const r = await cli(["seed", "--environment", "prod", "--confirm", "prod"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`${PLATFORM_SEED_SPECS.length} opprettet`);
    for (const id of ["S1", "S5", "S10"]) expect(r.out).toContain(`${id}.`);
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry WHERE environment = 'prod' AND status = 'not_migrated'")).toBe(PLATFORM_SEED_SPECS.length);
    expect(await count(`SELECT count(*) AS n FROM platform_secret_audit WHERE event_type = 'registered' AND actor_id = $1 AND source = 'platform_cli' AND task_id = 'platform_cli:seed' AND session_id LIKE 'cli-session-%'`, [OWNER_ID])).toBe(PLATFORM_SEED_SPECS.length);
    const again = await cli(["seed", "--environment", "prod", "--confirm", "prod"]);
    expect(again.out).toContain("0 opprettet");
    expect(again.out).toContain(`${PLATFORM_SEED_SPECS.length} fantes fra før`);
    expect(await count("SELECT count(*) AS n FROM platform_secret_audit WHERE event_type = 'registered'")).toBe(PLATFORM_SEED_SPECS.length);
  });

  it("list/show/audit: kun metadata; --json er gyldig; filtre er validert; ukjent id gir kode 3", async () => {
    const list = await cli(["list", "--environment", "prod", "--status", "not_migrated"]);
    expect(list.out).toContain(`${PLATFORM_SEED_SPECS.length} oppføringer`);
    expect(list.out).toContain("prod.cloudflare-api-token | not_migrated | D | platform_vault");
    const json = JSON.parse((await cli(["list", "--json", "--category", "dns"])).out) as Array<{ platform_secret_id: string }>;
    expect(json.map((e) => e.platform_secret_id)).toEqual(["prod.cloudflare-api-token"]);
    const show = await cli(["show", "prod.cloudflare-api-token"]);
    expect(show.out).toContain("lagring:          platform_vault (/dns / CLOUDFLARE_API_TOKEN)");
    expect(show.out).toContain("gammel kopi:      JARVIS_CLOUDFLARE_API_TOKEN (IKKE bekreftet fjernet)");
    expect(show.out).toContain("registered");
    expect((await cli(["show", "prod.finnes-ikke"])).code).toBe(3);
    const audit = await cli(["audit", "prod.cloudflare-api-token", "--limit", "5"]);
    expect(audit.out).toMatch(/registered .* person:person-owner-1 \(platform_cli\) \| task platform_cli:seed/);
  });

  it("en ukjent id i feilmeldingen gjengis REDIGERT og kuttet (skann foerst, en linje, kutt sist) for show/update/mark-migrated: aldri et token (heller ikke en kuttet rest), aldri kontrolltegn, aldri over 80 tegn", async () => {
    const token = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const hostile = `prod.${"x".repeat(50)} ${token} ${"y".repeat(40)}`;
    for (const args of [["show", hostile], ["mark-migrated", hostile], ["update", hostile, "--purpose", "Ny beskrivelse"]]) {
      const r = await cli(args);
      const label = args[0] as string;
      expect(r.code, label).toBe(3);
      expect(r.err, label).toMatch(/^finnes ikke: prod\.x+/);
      expect(r.err, label).not.toContain(token.slice(0, 20)); // en rå .slice(0, 80) ville latt de første ~24 tegnene av tokenet stå igjen
      expect(r.err, label).not.toContain("\n");
      expect(r.err.length, label).toBeLessThanOrEqual("finnes ikke: ".length + 80);
    }
    const control = await cli(["show", "prod.a\u0007b\u001b[31mc"]);
    expect(control.code).toBe(3);
    // eslint-disable-next-line no-control-regex -- testen beviser nettopp at kontrolltegn er borte
    expect(control.err).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(control.err).toContain("finnes ikke: prod.a");
  });
});

describe("C: flytting og rotasjon (vault_verified, owner_confirmed, special)", () => {
  it("mark-migrated for en vault-oppføring: avvises til verdien FINNES i hvelvet (metadata), --owner-confirmed er forbudt der; deretter active med rotasjonsgrunnlag", async () => {
    const id = "prod.cloudflare-api-token";
    const absent = await cli(["mark-migrated", id]);
    expect(absent.code).toBe(3);
    expect(absent.err).toContain("finnes IKKE i platform-vault");
    expect((await cli(["mark-migrated", id, "--owner-confirmed"])).code).toBe(3);
    expect((await cli(["mark-migrated", id], {}, ["INFISICAL_PLATFORM_URL"])).code).toBe(5);
    // eieren flytter verdien (simulert: bibliotek-write mot fake-hvelvet - CLI-en har INGEN slik kommando)
    fx.addFolder("prod", "/dns");
    const provider = new InfisicalPlatformSecretProvider({ baseUrl: fx.baseUrl, clientId: fx.clientId, clientSecret: fx.clientSecret, projectId: fx.projectId, environment: "prod" });
    expect((await provider.write({ environment: "prod", path: "/dns", key: "CLOUDFLARE_API_TOKEN" }, VALUE)).status).toBe("written");
    // Selv NAAR verdien finnes i hvelvet kan eieren ikke omgaa verifiseringen med --owner-confirmed for en vault-oppfoering: avvist (3), og oppfoeringen er uendret.
    const bypass = await cli(["mark-migrated", id, "--owner-confirmed"]);
    expect(bypass.code).toBe(3);
    expect(bypass.err).toContain("fjern --owner-confirmed");
    expect(await new PlatformSecretRegistry(admin).get(id)).toMatchObject({ status: "not_migrated", version: 1 });
    const ok = await cli(["mark-migrated", id]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain("Flyttet og verifisert");
    expect(ok.out).toContain("Ingen verdi er lest");
    const entry = await new PlatformSecretRegistry(admin).get(id);
    expect(entry).toMatchObject({ status: "active", version: 2 });
    expect(entry?.last_rotated_at?.toISOString()).toBe(clock.current.toISOString());
    expect(await count("SELECT count(*) AS n FROM platform_secret_audit WHERE event_type = 'migrated' AND reason_code = 'vault_verified' AND task_id = 'platform_cli:mark-migrated'")).toBe(1);
    expect((await cli(["mark-migrated", id])).code).toBe(3); // ikke not_migrated lenger
  });

  it("host_env/offline_escrow: krever --owner-confirmed; --rotated-at valideres (ISO, ikke fremtid)", async () => {
    const id = "prod.db-admin-password";
    expect((await cli(["mark-migrated", id])).code).toBe(3);
    expect((await cli(["mark-migrated", id, "--owner-confirmed", "--rotated-at", "i går"])).code).toBe(2);
    const future = await cli(["mark-migrated", id, "--owner-confirmed", "--rotated-at", "2027-01-01"]);
    expect(future.code).toBe(3);
    expect(future.err).toContain("rotated_at_in_future");
    const ok = await cli(["mark-migrated", id, "--owner-confirmed", "--rotated-at", "2026-11-20"]);
    expect(ok.code, ok.err).toBe(0);
    expect((await new PlatformSecretRegistry(admin).get(id))?.last_rotated_at?.toISOString()).toBe("2026-11-20T00:00:00.000Z");
    expect(await count("SELECT count(*) AS n FROM platform_secret_audit WHERE platform_secret_id = $1 AND event_type = 'migrated' AND reason_code = 'owner_confirmed'", [id])).toBe(1);
  });

  it("special krever attestert testet prosedyre (--procedure-tested); en reviewer må være en ANNEN person; en eneeier kan fullføre uten reviewer", async () => {
    const id = "prod.infisical-encryption-key";
    expect((await cli(["mark-migrated", id, "--owner-confirmed"])).code).toBe(0);
    const no = await cli(["mark-rotated", id]);
    expect(no.code).toBe(3);
    expect(no.err).toContain("tested_procedure_required");
    const same = await cli(["mark-rotated", id, "--procedure-tested", "--reviewer", OWNER_ID]);
    expect(same.err).toContain("reviewer_must_differ");
    expect((await cli(["mark-rotated", id, "--procedure-tested", "--reviewer", "ikke gyldig!"])).code).toBe(2);
    clock.current = new Date("2026-12-02T12:00:00.000Z");
    const ok = await cli(["mark-rotated", id, "--procedure-tested"]);
    expect(ok.code, ok.err).toBe(0);
    clock.current = new Date("2026-12-03T12:00:00.000Z"); // en NY rotasjon (samme tidspunkt ville vært en no-op uten ny versjon og uten reviewer-rad)
    const second = await cli(["mark-rotated", id, "--procedure-tested", "--reviewer", "person-reviewer-2"]);
    expect(second.code, second.err).toBe(0);
    expect(await count("SELECT count(*) AS n FROM platform_secret_audit WHERE platform_secret_id = $1 AND event_type = 'rotated' AND reason_code = 'second_review' AND actor_id = 'person-reviewer-2'", [id])).toBe(1);
  });

  it("require-rotation (hendelse) og sync-rotation (kalender): status rotation_due, ingenting roteres; max_age er ikke en hendelse", async () => {
    const id = "prod.db-admin-password";
    expect((await cli(["require-rotation", id, "--reason", "max_age"])).code).toBe(2);
    expect((await cli(["require-rotation", id])).code).toBe(2);
    const ev = await cli(["require-rotation", id, "--reason", "incident"]);
    expect(ev.code, ev.err).toBe(0);
    expect(ev.out).toContain("rotasjon er PÅKREVD");
    expect((await new PlatformSecretRegistry(admin).get(id))?.status).toBe("rotation_due");
    clock.current = new Date("2027-02-01T12:00:00.000Z");
    const sweep = await cli(["sync-rotation"]);
    expect(sweep.code).toBe(0);
    expect(sweep.out).toMatch(/rotasjonsfristen er nådd for|Ingen oppføringer/i);
  });

  it("confirm-legacy-removed: ok for en aktiv vault-oppføring med gammel kopi; avvist uten legacy_ref", async () => {
    const ok = await cli(["confirm-legacy-removed", "prod.cloudflare-api-token"]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain("JARVIS_CLOUDFLARE_API_TOKEN");
    const none = await cli(["confirm-legacy-removed", "prod.infisical-platform-client-secret"]);
    expect(none.code).toBe(3);
  });
});

describe("D: register, update og retire (tørrkjøring uten --confirm) og verdi-fri validering", () => {
  const REG = ["register", "--id", "prod.backup-key-test", "--category", "backup", "--display-name", "Backup-nøkkel (test)", "--purpose", "Syntetisk testoppføring for sikkerhetskopi", "--owner-role", "recovery_custodian", "--storage", "offline_escrow",
    "--services", "platform-plane", "--risk-class", "special", "--rotation-policy", "runbook_only", "--break-glass", "offline_escrow"];

  it("register: tørrkjøring (ingenting skrives) -> --confirm må være NØYAKTIG id-en -> opprettet; idempotent; konflikt avvises", async () => {
    const dry = await cli(REG);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("Tørrkjøring");
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry WHERE platform_secret_id = 'prod.backup-key-test'")).toBe(0);
    expect((await cli([...REG, "--confirm", "prod.annen-id"])).code).toBe(2);
    const done = await cli([...REG, "--confirm", "prod.backup-key-test"]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("Registrert");
    const again = await cli([...REG, "--confirm", "prod.backup-key-test"]);
    expect(again.out).toContain("fantes allerede");
    const conflict = await cli(REG.map((a) => (a === "special" ? "special" : a === "Syntetisk testoppføring for sikkerhetskopi" ? "Helt annet formål for oppføringen" : a)));
    expect(conflict.code).toBe(3);
    expect(conflict.err).toContain("purpose");
  });

  it("verdi-lignende tekst i et metadatafelt avvises med koden value_like, og teksten står ALDRI i utdata", async () => {
    const secretLike = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const r = await cli(REG.map((a) => (a === "Backup-nøkkel (test)" ? secretLike : a)).map((a) => (a === "prod.backup-key-test" ? "prod.backup-key-bad" : a)));
    expect(r.code).toBe(3);
    expect(r.err).toContain("display_name:");
    expect(r.out + r.err).not.toContain(secretLike);
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry WHERE platform_secret_id = 'prod.backup-key-bad'")).toBe(0);
  });

  it("update: tørrkjøring viser feltnavn; --confirm anvender (revidert, +1 versjon); ugyldig endring avvises; tenant-runtime-tjeneste kan aldri tillates", async () => {
    const id = "prod.backup-key-test";
    const dry = await cli(["update", id, "--purpose", "Oppdatert formål for testoppføringen"]);
    expect(dry.out).toContain("ville fått endret: purpose");
    const before = (await new PlatformSecretRegistry(admin).get(id))?.version;
    const applied = await cli(["update", id, "--purpose", "Oppdatert formål for testoppføringen", "--confirm", id]);
    expect(applied.code, applied.err).toBe(0);
    expect((await new PlatformSecretRegistry(admin).get(id))?.version).toBe((before ?? 0) + 1);
    const api = await cli(["update", id, "--services", "platform-plane,api", "--confirm", id]);
    expect(api.code).toBe(3);
    expect(api.err).toContain("allowed_services:tenant_runtime_service");
    expect((await cli(["update", id])).code).toBe(2);
    expect((await cli(["update", id, "--expected-version", "abc", "--purpose", "x", "--confirm", id])).code).toBe(2);
  });

  it("retire: tørrkjøring uten --confirm (ingenting endres), feil bekreftelse -> 2, riktig -> avviklet (irreversibelt); gjentatt avvikling avvises", async () => {
    const id = "prod.backup-key-test";
    const dry = await cli(["retire", id, "--reason", "no_longer_needed"]);
    expect(dry.out).toContain("Det kan ikke angres");
    expect((await new PlatformSecretRegistry(admin).get(id))?.status).toBe("not_migrated");
    expect((await cli(["retire", id, "--reason", "no_longer_needed", "--confirm", "prod.feil"])).code).toBe(2);
    expect((await cli(["retire", id, "--reason", "ugyldig", "--confirm", id])).code).toBe(2);
    const done = await cli(["retire", id, "--reason", "no_longer_needed", "--confirm", id]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("sletter aldri en verdi");
    expect((await cli(["retire", id, "--reason", "no_longer_needed", "--confirm", id])).code).toBe(3);
  });
});

describe("E: stale-rapport (kontrakten mot EV-17), avstemming og hvelvhelse", () => {
  it("stale --json er en sanert, versjonert rapport uten pekere/navn; menneskelig utskrift viser funn", async () => {
    const report = JSON.parse((await cli(["stale", "--json"])).out) as { schema: string; counts: { total: number }; findings: Array<Record<string, unknown>> };
    expect(report.schema).toBe("platform-stale-report/v1");
    expect(report.counts.total).toBeGreaterThan(10);
    const text = JSON.stringify(report);
    for (const forbidden of ["vault_path", "vault_key", "legacy_ref", "display_name", "purpose", "allowed_services", "CLOUDFLARE_API_TOKEN", "/dns"]) expect(text, forbidden).not.toContain(forbidden);
    clock.current = new Date("2027-06-01T12:00:00.000Z");
    const human = await cli(["stale"]);
    expect(human.out).toContain("Stale-/forfallsrapport");
    expect(human.out).toMatch(/\[(high|medium|low)\] prod\./);
  });

  it("ev17: filkontrakten (platform-ev17-states/v1) har KUN levende oppføringer (aktive/forfalt), med referanse og utløp - ingen pekere, navn eller tjenester", async () => {
    clock.current = new Date("2026-12-01T12:00:00.000Z");
    const exported = JSON.parse((await cli(["ev17"])).out) as { schema: string; generated_at: string; states: Array<Record<string, unknown>> };
    expect(exported.schema).toBe("platform-ev17-states/v1");
    expect(exported.generated_at).toBe("2026-12-01T12:00:00.000Z");
    const refs = exported.states.map((s) => s["ref"]);
    expect(refs).toEqual(expect.arrayContaining(["prod.cloudflare-api-token", "prod.infisical-encryption-key", "prod.db-admin-password"]));
    expect(refs).not.toContain("prod.vercel-token"); // ikke flyttet = ikke levende
    for (const s of exported.states) expect(Object.keys(s).sort()).toEqual(["expires_at", "kind", "last_refresh_ok", "ref", "revoked", "scopes_granted", "scopes_required"]);
    const text = JSON.stringify(exported);
    for (const forbidden of ["vault_path", "legacy_ref", "display_name", "purpose", "allowed_services", "CLOUDFLARE_API_TOKEN", "JARVIS_CLOUDFLARE"]) expect(text, forbidden).not.toContain(forbidden);
    expect(exported.states.find((s) => s["ref"] === "prod.infisical-encryption-key")).toMatchObject({ kind: "root", expires_at: null });
  });

  it("verify-vault: ok mot fake-hvelvet (ingen verdi lest); feil identitet -> 4 med fast kode; hvelv ikke konfigurert -> 5", async () => {
    fx.requests.length = 0;
    const ok = await cli(["verify-vault"]);
    expect(ok.code, ok.err).toBe(0);
    expect(fx.requests.filter((r) => r.method === "GET").every((r) => r.query["viewSecretValue"] === "false")).toBe(true);
    const bad = await cli(["verify-vault"], { INFISICAL_PLATFORM_CLIENT_SECRET: "feil-klienthemmelighet-12345" });
    expect(bad.code).toBe(4);
    expect(bad.err).toContain("auth_failed");
    expect(bad.err).not.toContain("feil-klienthemmelighet");
    expect((await cli(["verify-vault"], {}, ["INFISICAL_PLATFORM_ENV"])).code).toBe(5);
  });

  it("reconcile: ser verdien som ble flyttet (ikke drift), melder manglende/skygge; --json er gyldig; hvelvet nede -> kontrollert 'ukjent', ikke 'mangler'", async () => {
    clock.current = new Date("2026-12-01T12:00:00.000Z");
    const clean = await cli(["reconcile"]);
    expect(clean.code, clean.err).toBe(0);
    expect(clean.out).toContain("Ingen verdi er lest");
    expect(clean.out).toContain("mangler i hvelvet (drift): ingen");
    fx.seed("prod", "/dns", "SKYGGE_TOKEN", VALUE);
    const withOrphan = JSON.parse((await cli(["reconcile", "--json"])).out) as { orphans_in_vault: Array<{ key: string }>; schema: string };
    expect(withOrphan.schema).toBe("platform-vault-reconcile/v1");
    expect(withOrphan.orphans_in_vault.map((o) => o.key)).toEqual(["SKYGGE_TOKEN"]);
    fx.secrets.clear();
    const drift = await cli(["reconcile"]);
    expect(drift.out).toContain("mangler i hvelvet (drift): prod.cloudflare-api-token");
    fx.failNext(/GET \/api\/v3\/secrets\/raw/, 503, 99);
    const down = await cli(["reconcile"]);
    expect(down.out).toContain("ukjent (hvelvet kunne ikke spørres)");
    expect(down.out).toMatch(/mapper som ikke lot seg liste/);
  });
});

describe("G: fiks-runde 1 (A-L8: kalenderfrist er synlig; B-M2: not_migrated er ikke usynlig for rotasjon)", () => {
  const day = (d: Date): string => d.toISOString().slice(0, 10);

  it("A-L8: show og list sier ingen kalenderfrist for en oppføring uten kalenderpolicy, og viser fristen for en kalenderoppføring", async () => {
    clock.current = new Date("2026-12-10T12:00:00.000Z");
    expect((await cli(["mark-migrated", "prod.docker-host-access", "--owner-confirmed"])).code).toBe(0);
    expect((await cli(["mark-migrated", "prod.infisical-db-password", "--owner-confirmed"])).code).toBe(0);
    const due = day(new Date(clock.current.getTime() + 180 * 86_400_000));
    const noCalendar = await cli(["show", "prod.docker-host-access"]);
    expect(noCalendar.out).toContain("sist rotert:      2026-12-10, ingen kalenderfrist");
    const calendar = await cli(["show", "prod.infisical-db-password"]);
    expect(calendar.out).toContain(`sist rotert:      2026-12-10, frist ${due}`);
    expect(calendar.out).not.toContain("ingen kalenderfrist");
    const list = await cli(["list", "--status", "active", "--environment", "prod"]);
    expect(list.out).toContain("prod.docker-host-access | active | D | host_env | rotasjon event_driven | sist rotert 2026-12-10 | ingen kalenderfrist");
    expect(list.out).toContain(`prod.infisical-db-password | active | B | host_env | rotasjon max_age | sist rotert 2026-12-10 | frist ${due}`);
  });

  it("B-M2: en lekkasje på en not_migrated oppføring sier PÅKREVD, vises som migration_pending (høy), et bakdatert grunnlag avvises, og en rotasjon etter hendelsen svarer den", async () => {
    clock.current = new Date("2027-02-01T12:00:00.000Z");
    const id = "prod.langfuse-db-password";
    const registry = new PlatformSecretRegistry(admin);
    const ev = await cli(["require-rotation", id, "--reason", "leak_suspected"]);
    expect(ev.code, ev.err).toBe(0);
    expect(ev.out).toContain("rotasjon er PÅKREVD (leak_suspected), men status er uendret (not_migrated)");
    expect(ev.out).toContain("migration_pending");
    expect(await registry.get(id)).toMatchObject({ status: "not_migrated" });
    const report = JSON.parse((await cli(["stale", "--json"])).out) as { findings: Array<{ platform_secret_id: string; kind: string; severity: string }> };
    expect(report.findings.find((f) => f.platform_secret_id === id)).toMatchObject({ kind: "migration_pending", severity: "high" });
    const backdated = await cli(["mark-migrated", id, "--owner-confirmed", "--rotated-at", "2027-01-15T00:00:00Z"]);
    expect(backdated.code).toBe(3);
    expect(backdated.err).toContain("rotated_at_before_event");
    expect(await registry.get(id)).toMatchObject({ status: "not_migrated" });
    const answered = await cli(["mark-migrated", id, "--owner-confirmed"]);
    expect(answered.code, answered.err).toBe(0);
    expect(await registry.get(id)).toMatchObject({ status: "active" });
    const after = JSON.parse((await cli(["stale", "--json"])).out) as { findings: Array<{ platform_secret_id: string; kind: string }> };
    expect(after.findings.find((f) => f.platform_secret_id === id && f.kind === "migration_pending")).toBeUndefined();
  });

  it("hjelpeteksten skiller toerrkjoering (register/update/retire/seed) fra de fem FAKTA-kommandoene (B-INFO); retire-toerrkjoeringen sier hva som gjelder for id og vault-referanse (B-L3)", async () => {
    const help = await cli([]);
    expect(help.code).toBe(2);
    expect(help.err).toContain("register, update, retire og seed er tørrkjøring uten --confirm");
    for (const command of ["mark-migrated", "mark-rotated", "confirm-legacy-removed", "require-rotation", "sync-rotation"]) expect(help.err, command).toContain(command);
    expect(help.err).toContain("FAKTA");
    expect(help.err).toContain("ingen kommando leser, skriver eller viser en hemmelighetsverdi");
    const dry = await cli(["retire", "prod.langfuse-init-secret-key", "--reason", "no_longer_needed"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("samme id gir entry_retired");
    expect(dry.out).toContain("kan gjenbruke vault-referansen");
    expect(dry.out).toContain("--confirm prod.langfuse-init-secret-key");
  });
});

describe("H: fiks-runde 2 (B-N6: toerrkjoeringen av register sier det samme som --confirm for en avviklet id)", () => {
  const ID = "prod.n6-retired-key";
  const REG = ["register", "--id", ID, "--category", "backup", "--display-name", "Avviklet nøkkel (test)", "--purpose", "Syntetisk testoppføring for avvikling", "--owner-role", "recovery_custodian", "--storage", "offline_escrow",
    "--services", "platform-plane", "--risk-class", "special", "--rotation-policy", "runbook_only", "--break-glass", "offline_escrow"];

  it("en avviklet id: toerrkjoeringen (identisk OG avvikende metadata) gir avvist: entry_retired med exit 3, noeyaktig som --confirm; en levende id er fortsatt idempotent i toerrkjoeringen", async () => {
    expect((await cli([...REG, "--confirm", ID])).code).toBe(0);
    const live = await cli(REG);
    expect(live.code, live.err).toBe(0);
    expect(live.out).toContain("idempotent");
    expect((await cli(["retire", ID, "--reason", "no_longer_needed", "--confirm", ID])).code).toBe(0);
    const changed = REG.map((a) => (a === "Syntetisk testoppføring for avvikling" ? "Helt annet formål for avviklingen" : a));
    for (const [label, args] of [["identisk metadata", REG], ["avvikende metadata", changed]] as const) {
      const dry = await cli(args);
      const confirmed = await cli([...args, "--confirm", ID]);
      expect(confirmed.code, label).toBe(3);
      expect(confirmed.err.trim(), label).toBe("avvist: entry_retired");
      expect(dry.err.trim(), label).toBe("avvist: entry_retired");
      expect(dry.code, label).toBe(confirmed.code);
      expect(dry.err, label).toBe(confirmed.err);
      expect(dry.out, label).not.toContain("idempotent");
      expect(dry.out + dry.err, label).not.toContain("konflikt");
    }
    expect(await new PlatformSecretRegistry(admin).get(ID)).toMatchObject({ status: "retired" });
  });
});

describe("F: INGEN verdi, ingen hemmelighet og ingen skrivekommando", () => {
  it("kommandolisten er fast og har ingen kommando som leser/skriver/sletter en verdi", () => {
    expect([...PLATFORM_CLI_COMMANDS].sort()).toEqual([
      "audit", "confirm-legacy-removed", "ev17", "list", "mark-migrated", "mark-rotated", "reconcile", "register", "require-rotation", "retire", "seed", "show", "stale", "status", "sync-rotation", "update", "verify-vault"
    ]);
    for (const cmd of PLATFORM_CLI_COMMANDS) expect(cmd).not.toMatch(/write|put|read|get|delete|secret|value|set-/);
  });

  it("over HELE sesjonen: verken verdien, klienthemmeligheten, tokenet eller DB-passordene står noe sted i utdata", () => {
    const text = allOutput.join("\n");
    expect(allOutput.length).toBeGreaterThan(50);
    for (const needle of [VALUE, fx.clientSecret, fx.issuedToken ?? "ingen-token", PW_PLATFORM, "CliRuntimePassw0rd-BBBBBBBBBBBB"]) expect(text).not.toContain(needle);
  });
});
