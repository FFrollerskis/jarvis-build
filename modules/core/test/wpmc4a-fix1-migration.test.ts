import { copyFile, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC4a fiks-runde 1 (A-H1, F2c): migrasjon 163 mot en database som ALLEREDE har enheter med lange `device_id`-er (innrullingen godtar enhver ikke-tom streng). Før fiksen feilet bakfyllet av historikken (CHECK maks 200 tegn) og hele 163 ble rullet
 * tilbake (en utrullingsblokker). Nå går 163 gjennom, hver enhet får nøyaktig én historikkrad, og enhetene kan nedgraderes og tilbakekalles.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix1-mig-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
}, 300_000);
afterAll(async () => { await admin?.end(); await stop?.(); }, 120_000);

describe("A-H1 / F2c: migrasjon 163 mot eksisterende enheter med lange id-er", () => {
  it("163 går gjennom (ikke rullet tilbake), bakfyller én historikkrad pr enhet (også 201, 5000 og 20 000 tegn), og enhetene kan nedgraderes og tilbakekalles etterpå", async () => {
    const earlier = await mkdtemp(join(tmpdir(), "jarvis-mig-fix1-"));
    for (const file of (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) < 163)) await copyFile(join(MIGRATIONS, file), join(earlier, file));
    await runMigrations(admin, earlier);
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-ml', 'ML', 'business')");
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ('p-ml', 'ML')");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-ml', 't-ml')");
    const ids = [`a${"x".repeat(199)}`, `b${"x".repeat(200)}`, `c${"x".repeat(4999)}`, `d${"x".repeat(19_999)}`, "kort"];
    for (const id of ids) await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, 't-ml', 'p-ml', 'web', 'pem')", [id]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, revoked_at) VALUES ($1, 't-ml', 'p-ml', 'web', now())", [`r${"x".repeat(3000)}`]);
    const applied = await runMigrations(admin);
    expect(applied.some((f) => f.startsWith("163_")), applied.join(",")).toBe(true);
    const states = (await admin.query("SELECT device_id, trust_state, trust_state_source FROM devices WHERE tenant_id = 't-ml' ORDER BY char_length(device_id)")).rows as Array<{ device_id: string; trust_state: string; trust_state_source: string }>;
    expect(states.map((r) => `${r.trust_state}/${r.trust_state_source}`)).toEqual(["trusted/migration", "trusted/migration", "trusted/migration", "revoked/migration", "trusted/migration", "trusted/migration"]);
    const events = (await admin.query("SELECT device_id, from_state, to_state, reason_code FROM device_trust_events WHERE tenant_id = 't-ml'")).rows as Array<{ device_id: string; from_state: string | null; to_state: string; reason_code: string }>;
    expect(events).toHaveLength(6);
    expect(events.every((e) => e.from_state === null)).toBe(true);
    expect(events.filter((e) => e.reason_code === "backfill_revoked")).toHaveLength(1);
    // og tilbakekalling av den lange enheten (som main) går gjennom og skriver en ny historikkrad
    await admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [ids[3]]);
    expect((await admin.query("SELECT to_state, reason_code FROM device_trust_events WHERE device_id = $1 ORDER BY event_id", [ids[3]])).rows).toEqual([{ to_state: "trusted", reason_code: "backfill_active" }, { to_state: "revoked", reason_code: "key_revoked" }]);
  }, 240_000);
});
