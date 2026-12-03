import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ensurePlatformRole } from "../src/services/platform-role.ts";
import { PLATFORM_SEED_SPECS, PlatformSecretRegistry, applyPlatformSeed, planPlatformSeed } from "../src/platform-secrets/index.ts";

/**
 * WP-MC5a (K5): seed mot EKTE Postgres som platform-rollen. Bevist: tørrkjøring skriver ingenting, anvendelse er idempotent (ingen ny versjon/revisjonsrad ved gjentakelse), en konflikt overskrives aldri,
 * en avviklet oppføring gjenopprettes aldri, miljøene er adskilt, og alt er merket med aktør/kilde/task/session (regel 4).
 */
const N = PLATFORM_SEED_SPECS.length;
const clock = { current: new Date("2026-12-01T12:00:00.000Z") };
const now = (): Date => new Date(clock.current.getTime());
const OWNER = { kind: "person" as const, id: "owner-1", source: "platform_cli", task_id: "platform_cli:seed", session_id: "cli-session-1" };
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let platformPool: pg.Pool;
let registry: PlatformSecretRegistry;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-seed-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 3 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await ensurePlatformRole(admin, { user: "jarvis_platform_seed", password: "SeedPassw0rd-AAAAAAAAAAAAAAAAAA" });
  platformPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_platform_seed", password: "SeedPassw0rd-AAAAAAAAAAAAAAAAAA", max: 4 });
  platformPool.on("error", () => undefined);
  registry = new PlatformSecretRegistry(platformPool, { now });
}, 240_000);

afterAll(async () => {
  await platformPool?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const count = async (sql: string, params: unknown[] = []): Promise<number> => Number(((await admin.query(sql, params)).rows[0] as { n: string }).n);

describe("seed mot ekte Postgres", () => {
  it("tørrkjøring på et tomt register: alt er create, og INGENTING er skrevet", async () => {
    const plan = await planPlatformSeed(registry, "prod");
    expect(plan.counts).toEqual({ create: N, unchanged: 0, conflict: 0, retired: 0 });
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM platform_secret_audit")).toBe(0);
  });

  it("anvendelse: alt opprettes som not_migrated v1 uten rotasjonsgrunnlag, og hver rad har en revisjonsrad med aktør, kilde, task og session", async () => {
    const r = await applyPlatformSeed(registry, "prod", OWNER);
    expect(r).toMatchObject({ environment: "prod", conflicts: [], rejected: [] });
    expect(r.created.length).toBe(N);
    expect(r.unchanged).toEqual([]);
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry WHERE environment = 'prod' AND status = 'not_migrated' AND version = 1 AND last_rotated_at IS NULL AND last_used_at IS NULL AND created_by = 'person:owner-1'")).toBe(N);
    expect(await count("SELECT count(*) AS n FROM platform_secret_audit WHERE event_type = 'registered' AND actor_kind = 'person' AND actor_id = 'owner-1' AND source = 'platform_cli' AND task_id = 'platform_cli:seed' AND session_id = 'cli-session-1' AND registry_version = 1")).toBe(N);
  });

  it("idempotent: en ny kjøring gir unchanged for alle, ingen ny versjon og ingen ny revisjonsrad; planen sier unchanged", async () => {
    const versionsBefore = (await admin.query("SELECT platform_secret_id, version, updated_at FROM platform_secret_registry ORDER BY platform_secret_id")).rows;
    const auditBefore = await count("SELECT count(*) AS n FROM platform_secret_audit");
    clock.current = new Date(clock.current.getTime() + 3_600_000);
    const r = await applyPlatformSeed(registry, "prod", { ...OWNER, id: "annen-aktor" });
    expect(r.created).toEqual([]);
    expect(r.unchanged.length).toBe(N);
    expect((await admin.query("SELECT platform_secret_id, version, updated_at FROM platform_secret_registry ORDER BY platform_secret_id")).rows).toEqual(versionsBefore);
    expect(await count("SELECT count(*) AS n FROM platform_secret_audit")).toBe(auditBefore);
    expect((await planPlatformSeed(registry, "prod")).counts).toEqual({ create: 0, unchanged: N, conflict: 0, retired: 0 });
  });

  it("nyopprettede oppføringer gir ingen stale-funn (ikke flyttet = ikke vurdert), og verdi-kolonner finnes ikke", async () => {
    expect(await registry.listStale()).toEqual([]);
    const columns = (await admin.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'platform_secret_registry'")).rows.map((r) => String((r as { column_name: string }).column_name));
    expect(columns.filter((c) => /value|secret_value|password|token|key_material/.test(c))).toEqual([]);
  });

  it("en konflikt (eieren har endret metadata) overskrives ALDRI: planen og apply melder feltnavn, raden er urørt", async () => {
    const id = "prod.cloudflare-api-token";
    await registry.updateMetadata(id, { purpose: "Eierens egen formålstekst for denne oppføringen" }, OWNER);
    const plan = await planPlatformSeed(registry, "prod");
    expect(plan.counts).toEqual({ create: 0, unchanged: N - 1, conflict: 1, retired: 0 });
    expect(plan.entries.find((e) => e.action === "conflict")).toEqual({ platform_secret_id: id, action: "conflict", fields: ["purpose"] });
    const r = await applyPlatformSeed(registry, "prod", OWNER);
    expect(r.conflicts).toEqual([{ platform_secret_id: id, fields: ["purpose"] }]);
    expect(r.unchanged.length).toBe(N - 1);
    const row = await registry.get(id);
    expect(row).toMatchObject({ purpose: "Eierens egen formålstekst for denne oppføringen", version: 2 });
  });

  it("en avviklet oppføring gjenopprettes aldri av seed og er IKKE «uendret» (B-L3): planen sier retired, apply avviser med entry_retired, status forblir retired", async () => {
    const id = "prod.langfuse-init-user-password";
    await registry.retire(id, OWNER, "no_longer_needed");
    const plan = await planPlatformSeed(registry, "prod");
    expect(plan.entries.find((e) => e.platform_secret_id === id)).toEqual({ platform_secret_id: id, action: "retired" });
    expect(plan.counts).toMatchObject({ retired: 1, create: 0 });
    const r = await applyPlatformSeed(registry, "prod", OWNER);
    expect(r.unchanged).not.toContain(id);
    expect(r.rejected).toEqual([{ platform_secret_id: id, code: "entry_retired" }]);
    expect(r.conflicts.map((c) => c.platform_secret_id)).not.toContain(id); // (en tidligere test lot en annen oppføring avvike: den er fortsatt en konflikt)
    expect(await registry.get(id)).toMatchObject({ status: "retired" });
  });

  it("miljøene er adskilt: staging får sin egen komplette serie uten vault-referansekonflikt mot prod", async () => {
    const r = await applyPlatformSeed(registry, "staging", OWNER);
    expect(r).toMatchObject({ conflicts: [], rejected: [] });
    expect(r.created.length).toBe(N);
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry WHERE environment = 'staging' AND platform_secret_id LIKE 'staging.%'")).toBe(N);
    expect(await count("SELECT count(*) AS n FROM platform_secret_registry WHERE environment = 'prod'")).toBe(N);
  });
});
