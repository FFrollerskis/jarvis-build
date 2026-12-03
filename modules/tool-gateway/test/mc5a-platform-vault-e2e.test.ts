import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlatformSecretRegistry, PlatformVault, ensurePlatformRole, runMigrations, type PlatformActorInput } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InfisicalPlatformSecretProvider } from "../src/infisical-platform-provider.ts";
import { FakePlatformInfisical } from "./support/fake-infisical-platform.ts";

/**
 * WP-MC5a: ende-til-ende over ALLE tre lagene med syntetiske verdier - EKTE Postgres (platform-rollen, aldri jarvis_app), registeret, `PlatformVault`-fasaden og `InfisicalPlatformSecretProvider` mot en lokal
 * fake Infisical. Beviser eierens flytte-løp (not_migrated -> verdi i vaulten -> verifisert -> aktiv -> levert til tillatt tjeneste), revisjonsssporet for bruk/nektelse, driftdeteksjon, og at ingen verdi noen
 * gang havner i databasen (registeret og revisjonen skannes for kanarifuglen i HVER tekstkolonne).
 */
const VALUE = ["e2e-plattform-verdi", "a7d3190c5be2486f"].join("-");
const DAY = 86_400_000;
const clock = { current: new Date("2026-12-01T12:00:00.000Z") };
const now = (): Date => new Date(clock.current.getTime());
const OWNER: PlatformActorInput = { kind: "person", id: "owner-1", source: "owner_cli", task_id: "task-e2e", session_id: "session-e2e" };
const PLANE: PlatformActorInput = { kind: "service", id: "platform-plane", source: "platform_vault", task_id: "task-e2e", session_id: "session-e2e" };
const ID = "prod.dns-token";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let platformPool: pg.Pool;
let fx: FakePlatformInfisical;
let registry: PlatformSecretRegistry;
let vault: PlatformVault;
let provider: InfisicalPlatformSecretProvider;

beforeAll(async () => {
  fx = new FakePlatformInfisical();
  await fx.start();
  fx.clock = () => clock.current.getTime();
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-e2e-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 3 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await ensurePlatformRole(admin, { user: "jarvis_platform_e2e", password: "E2ePassw0rd-AAAAAAAAAAAAAAAAAA" });
  platformPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_platform_e2e", password: "E2ePassw0rd-AAAAAAAAAAAAAAAAAA", max: 4 });
  platformPool.on("error", () => undefined);
  registry = new PlatformSecretRegistry(platformPool, { now });
  provider = new InfisicalPlatformSecretProvider(
    { baseUrl: fx.baseUrl, clientId: fx.clientId, clientSecret: fx.clientSecret, projectId: fx.projectId, environment: "prod" }, { sleep: async () => undefined, now: () => clock.current.getTime() }
  );
  vault = new PlatformVault(registry, provider);
}, 240_000);

afterAll(async () => {
  await platformPool?.end();
  await admin?.end();
  await stop?.();
  await fx?.stop();
}, 120_000);

const audit = async () => (await admin.query("SELECT event_type, reason_code, service, actor_kind, actor_id, source, task_id, session_id, registry_version, platform_secret_id FROM platform_secret_audit WHERE platform_secret_id = $1 OR platform_secret_id IS NULL ORDER BY at, registry_version NULLS LAST, event_type", [ID])).rows as Array<Record<string, unknown>>;

describe("eierens flytte-løp, ende til ende (syntetiske verdier)", () => {
  it("1. registrert som not_migrated: fasaden nekter (verdien kan ikke leveres før flyttingen er bekreftet), og nektelsen er revidert", async () => {
    await registry.register({
      platform_secret_id: ID, environment: "prod", category: "dns", display_name: "DNS token", purpose: "Syntetisk e2e-oppforing", owner_role: "platform_owner", storage: "platform_vault",
      vault_path: "/dns", vault_key: "DNS_TOKEN", legacy_ref: "JARVIS_DNS_TOKEN", allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age", break_glass_policy: "none"
    }, OWNER);
    const r = await vault.resolve(ID, { service: "platform-plane", actor: PLANE });
    expect(r).toEqual({ status: "denied", reason: "not_migrated", audited: true });
    expect((await audit()).filter((a) => a["event_type"] === "use_denied")).toEqual([
      { event_type: "use_denied", reason_code: "not_migrated", service: "platform-plane", actor_kind: "service", actor_id: "platform-plane", source: "platform_vault", task_id: "task-e2e", session_id: "session-e2e", registry_version: null, platform_secret_id: ID }
    ]);
  });

  it("2. eieren flytter verdien (simulert via bibliotek-write mot fake-hvelvet); avstemmingen ser den FØR bekreftelsen: not_migrated_but_present", async () => {
    fx.addFolder("prod", "/dns");
    expect((await provider.write({ environment: "prod", path: "/dns", key: "DNS_TOKEN" }, VALUE)).status).toBe("written");
    const r = await vault.reconcile();
    expect(r.status === "ok" && r.report).toMatchObject({ environment: "prod", checked: 1, not_migrated_but_present: [ID], missing_in_vault: [], unknown_presence: [], orphans_in_vault: [], inventory_unavailable_paths: [], inventory_skipped: 0 });
  });

  it("3. bekreftelsen: verifyInVault (metadata, aldri verdien) -> markMigrated(vault_verified) -> aktiv med rotasjonsgrunnlag", async () => {
    const verified = await vault.verifyInVault(ID);
    expect(verified).toMatchObject({ status: "present", version: 1 });
    const entry = await registry.markMigrated(ID, OWNER, { rotated_at: now(), evidence: "vault_verified" });
    expect(entry).toMatchObject({ status: "active", version: 2 });
    expect((await audit()).some((a) => a["event_type"] === "migrated" && a["reason_code"] === "vault_verified" && a["registry_version"] === 2)).toBe(true);
  });

  it("4. nå leveres verdien til den tillatte tjenesten, og bruken er registrert (coalesced innenfor intervallet)", async () => {
    const first = await vault.resolve(ID, { service: "platform-plane", actor: PLANE });
    expect(first).toEqual({ status: "found", value: VALUE });
    const second = await vault.resolve(ID, { service: "platform-plane", actor: PLANE });
    expect(second).toEqual({ status: "found", value: VALUE });
    const used = (await audit()).filter((a) => a["event_type"] === "used");
    expect(used.length).toBe(1);
    expect(used[0]).toMatchObject({ service: "platform-plane", actor_id: "platform-plane", task_id: "task-e2e", session_id: "session-e2e" });
    expect((await registry.get(ID))?.last_used_by_service).toBe("platform-plane");
  });

  it("5. en annen tjeneste (selv en gyldig, men ikke tillatt) nektes og revideres; tenant-runtime-navn kan ikke engang registreres som tillatt", async () => {
    expect(await vault.resolve(ID, { service: "migrate", actor: PLANE })).toEqual({ status: "denied", reason: "service_not_allowed", audited: true });
    const denied = (await audit()).filter((a) => a["event_type"] === "use_denied" && a["reason_code"] === "service_not_allowed");
    expect(denied).toMatchObject([{ service: "migrate" }]);
    await expect(registry.updateMetadata(ID, { allowed_services: ["platform-plane", "api"] }, OWNER)).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("6. drift: verdien forsvinner fra hvelvet -> resolve gir absent (ingen bruk registrert), avstemmingen melder missing_in_vault", async () => {
    fx.secrets.clear();
    const usedBefore = (await audit()).filter((a) => a["event_type"] === "used").length;
    expect(await vault.resolve(ID, { service: "platform-plane", actor: PLANE })).toEqual({ status: "absent" });
    expect((await audit()).filter((a) => a["event_type"] === "used").length).toBe(usedBefore);
    const r = await vault.reconcile();
    expect(r.status === "ok" && r.report.missing_in_vault).toEqual([ID]);
  });

  it("7. en skygge-hemmelighet i en registrert mappe (utenfor registeret) vises som orphan; et hvelv som er nede gir unknown, ikke «mangler»", async () => {
    fx.seed("prod", "/dns", "SKYGGE_TOKEN", VALUE);
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const withOrphan = await vault.reconcile();
    expect(withOrphan.status === "ok" && withOrphan.report).toMatchObject({ missing_in_vault: [], orphans_in_vault: [{ environment: "prod", path: "/dns", key: "SKYGGE_TOKEN" }] });
    fx.failNext(/GET \/api\/v3\/secrets\/raw/, 503, 99);
    const down = await vault.reconcile();
    expect(down.status === "ok" && down.report).toMatchObject({ unknown_presence: [ID], missing_in_vault: [], inventory_unavailable_paths: ["/", "/dns"] });
  });

  it("8. rotasjon: kalenderen setter rotation_due (D = 30 dager), verdien leveres fortsatt, og markRotated gjenoppretter active", async () => {
    fx.reset();
    fx.addFolder("prod", "/dns");
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    clock.current = new Date(clock.current.getTime() + 31 * DAY);
    expect(await registry.syncRotationStatus({ kind: "system", id: "sweep", source: "sweep" })).toEqual([ID]);
    expect(await registry.get(ID)).toMatchObject({ status: "rotation_due", rotation_due_reason: "max_age" });
    expect((await vault.resolve(ID, { service: "platform-plane", actor: PLANE })).status).toBe("found");
    expect(await registry.markRotated(ID, OWNER, { rotated_at: now() })).toMatchObject({ status: "active", rotation_due_reason: null });
  });

  it("9. INGEN verdi finnes noe sted i databasen: hver tekst-/array-kolonne i registeret og revisjonen skannes for kanarifuglen (og for tokenet/klienthemmeligheten)", async () => {
    const needles = [VALUE, fx.clientSecret, fx.issuedToken ?? "ingen-token"];
    for (const table of ["platform_secret_registry", "platform_secret_audit", "platform_rotation_policy"]) {
      const rows = (await admin.query(`SELECT t::text AS row FROM ${table} t`)).rows as Array<{ row: string }>;
      for (const r of rows) for (const needle of needles) expect(r.row).not.toContain(needle);
    }
  });
});
