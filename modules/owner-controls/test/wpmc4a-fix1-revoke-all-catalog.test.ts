import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceService, SessionGrantService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import { OwnerControlsService } from "../src/service.ts";

/**
 * WP-MC4a fiks-runde 1 (B-L1): `person_all_orgs` oppdager organisasjonene via tenantkatalogen, som aldri gir mer enn 1000 id-er. Før avkortet den STILLE: en organisasjon utenfor taket var verken tilbakekalt eller meldt (`failed_tenants` tom). Nå er resultatet
 * `catalog_truncated: true` når katalogen når taket (eget testløp: 1005 fyll-tenants endrer katalogen for alle andre tester, derfor en egen database).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: OwnerControlsService;
const OWNER = "p-fix1cat-owner";
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix1cat-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_fix1cat_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_fix1cat_rt");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_fix1cat_rt", password: "pw2" });
  app.on("error", () => undefined);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  const authority = { owner_person_id: OWNER };
  const killSwitch = new KillSwitch(app, authority);
  service = new OwnerControlsService(killSwitch, new OwnerControls(killSwitch, app, authority), { pool: app, grants: new SessionGrantService(app), devices: new DeviceService(app), authority });
}, 300_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

async function org(tenant: string, pem: string): Promise<void> {
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [OWNER, tenant]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`d-${tenant}`, tenant, OWNER, pem]);
}

describe("B-L1: katalogtaket er synlig i resultatet", () => {
  it("under taket: catalog_truncated = false (alle organisasjoner med samme nøkkel tas, ingen avkorting)", async () => {
    const pem = pemOf(generateKeyPairSync("ed25519"));
    await org("t-fix1cat-a", pem);
    await org("t-fix1cat-b", pem);
    const result = await service.revokeAllDevices({ tenant_id: "t-fix1cat-a", scope: "person_all_orgs", person_id: OWNER, reason: "under taket", actor_person_id: OWNER });
    expect(result).toMatchObject({ catalog_truncated: false, failed_tenants: [] });
    expect(result.tenants.map((t) => t.tenant_id).sort()).toEqual(["t-fix1cat-a", "t-fix1cat-b"]);
    // `person` og `tenant` har ingen katalog: alltid false
    const person = await service.revokeAllDevices({ tenant_id: "t-fix1cat-a", scope: "person", person_id: OWNER, reason: "person", actor_person_id: OWNER });
    expect(person.catalog_truncated).toBe(false);
  });

  it("over taket (1005 fyll-tenants som sorterer FØR): en organisasjon utenfor katalogen er verken tilbakekalt eller meldt som feilet, men resultatet er MERKET (catalog_truncated = true), også for en dry-run; person og tenant er fortsatt false", async () => {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT '0fill-' || lpad(g::text, 5, '0'), 'fill', 'business' FROM generate_series(1, 1005) g");
    const pem = pemOf(generateKeyPairSync("ed25519"));
    await org("zt-fix1cat-1", pem);
    await org("zt-fix1cat-2", pem);
    const result = await service.revokeAllDevices({ tenant_id: "zt-fix1cat-1", scope: "person_all_orgs", person_id: OWNER, reason: "over taket", actor_person_id: OWNER });
    expect(result.catalog_truncated).toBe(true);
    expect(result.failed_tenants).toEqual([]);
    const missed = (await admin.query("SELECT (revoked_at IS NOT NULL) AS r FROM devices WHERE device_id = 'd-zt-fix1cat-2'")).rows[0] as { r: boolean };
    expect(missed.r, "organisasjonen utenfor katalogtaket er ikke tilbakekalt (og det er nettopp derfor resultatet er merket)").toBe(false);
    const dry = await service.revokeAllDevices({ tenant_id: "zt-fix1cat-1", scope: "person_all_orgs", person_id: OWNER, reason: "dry", actor_person_id: OWNER, dry_run: true });
    expect(dry).toMatchObject({ dry_run: true, catalog_truncated: true });
    // omfangene uten katalog er aldri merket, og den manglende organisasjonen kan tas med et per-tenant-kall
    expect((await service.revokeAllDevices({ tenant_id: "zt-fix1cat-2", scope: "person", person_id: OWNER, reason: "per tenant", actor_person_id: OWNER })).catalog_truncated).toBe(false);
    expect((await service.revokeAllDevices({ tenant_id: "zt-fix1cat-2", scope: "tenant", reason: "tenant", actor_person_id: OWNER })).catalog_truncated).toBe(false);
  }, 120_000);
});
