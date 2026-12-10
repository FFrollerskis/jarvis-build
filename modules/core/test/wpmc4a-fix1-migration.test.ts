import { createHash, generateKeyPairSync } from "node:crypto";
import { copyFile, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { inlineSql, preflightStep, readRunbook } from "./support/wpmc4a-runbook-sql.ts";

/**
 * WP-MC4a fiks-runde 1 (A-H1, F2c) og fiks-runde 2 (N-H1): migrasjon 163 mot en database som ALLEREDE har enheter med lange `device_id`-er (før taket på 512 tegn godtok innrullingen enhver ikke-tom streng). Før fiks-runde 1 feilet bakfyllet av historikken (CHECK maks 200 tegn) og hele 163
 * ble rullet tilbake (en utrullingsblokker). Nå går 163 gjennom, hver enhet får nøyaktig én historikkrad, og enhetene kan nedgraderes og tilbakekalles.
 * Fiks-runde 2: id-ene er INKOMPRESSIBLE (SHA-256-blokker i base64url; `x`-gjentakelser komprimeres i indekstuppelen og nådde aldri btree-radgrensen på ca. 2704 byte). EN eldre id i det smale vinduet (den lengste `devices`-indeksene tar) stopper 163: bakfyllets INSERT i historikken
 * bruker en bredere indeks. Det er ÆRLIG dokumentert og målt her: migrasjonen feiler og rulles helt tilbake, pre-flight-spørringen i runbooken finner enheten FØR migrasjonen kjøres, og etter at enheten er avklart går 163 gjennom.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
/** Pre-flight-spørringen leses ORDRETT ut av runbook §7 steg 1 (fiks-runde 3, N2-L2: i BYTE, ikke tegn): eldre enheter med en id utover det en ny id kan være (1536 byte). Forventet: ingen rader. */
let PREFLIGHT_SQL = "";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;

/** Deterministisk, INKOMPRESSIBEL tekst (SHA-256-blokker i base64url). */
function incompressible(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) out += createHash("sha256").update(`${seed}:${i}`).digest("base64url");
  return out.slice(0, length);
}
const pem = (): string => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();

beforeAll(async () => {
  PREFLIGHT_SQL = inlineSql(preflightStep(await readRunbook()), "SELECT tenant_id, device_id, char_length(device_id) AS tegn");
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix1-mig-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  // databasen står på migrasjon 162 (alt før 163), med én tenant og én person
  const earlier = await mkdtemp(join(tmpdir(), "jarvis-mig-fix1-"));
  for (const file of (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) < 163)) await copyFile(join(MIGRATIONS, file), join(earlier, file));
  await runMigrations(admin, earlier);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-ml', 'ML', 'business')");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ('p-ml', 'ML')");
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-ml', 't-ml')");
}, 300_000);
afterAll(async () => { await admin?.end(); await stop?.(); }, 120_000);

describe("N-H1: en eldre id i btree-vinduet stopper 163 (dokumentert og målt), og pre-flight-spørringen finner den", () => {
  it("pre-flight-spørringen står ordrett i runbooken; den lengste id-en `devices` tar stopper 163 (rullet helt tilbake, ingen delvis tilstand); etter at enheten er fjernet går pre-flight tom", async () => {
    expect(PREFLIGHT_SQL, "pre-flight står i runbooken og er i byte").toContain("octet_length(device_id) > 1536");
    expect((await admin.query(PREFLIGHT_SQL)).rows).toEqual([]);
    // finn og sett inn den LENGSTE inkompressible id-en `devices`-indeksene tar (vinduet flytter seg med tenant-id-lengden)
    let stuck = "";
    for (let length = 2712; length >= 2500 && stuck === ""; length -= 1) {
      const id = incompressible(length, `win-${length}`);
      try {
        await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, 't-ml', 'p-ml', 'web', $2)", [id, pem()]);
        stuck = id;
      } catch (err) {
        if (!/index row size/.test(String(err instanceof Error ? err.message : err))) throw err;
      }
    }
    expect(stuck.length, "vinduet ligger rundt 2670 tegn").toBeGreaterThanOrEqual(2600);
    // pre-flight finner den FØR migrasjonen kjøres
    expect((await admin.query(PREFLIGHT_SQL)).rows).toEqual([{ tenant_id: "t-ml", device_id: stuck, tegn: stuck.length, byte: Buffer.byteLength(stuck, "utf8") }]);
    await expect(runMigrations(admin)).rejects.toThrow(/Migrasjon 163_device_trust\.sql feilet: .*index row size/);
    // hele 163 er rullet tilbake: ingen tillitskolonner, ingen nye tabeller, ingen migrasjonsrad
    expect((await admin.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'devices' AND column_name = 'trust_state'")).rows[0].n).toBe(0);
    expect((await admin.query("SELECT to_regclass('device_trust_events') AS a, to_regclass('device_posture_evidence') AS b")).rows[0]).toEqual({ a: null, b: null });
    expect((await admin.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name LIKE '163\\_%'")).rows[0].n).toBe(0);
    // eieren avklarer enheten (her: fjernes); pre-flight er tom og 163 kan kjøres
    await admin.query("DELETE FROM devices WHERE device_id = $1", [stuck]);
    expect((await admin.query(PREFLIGHT_SQL)).rows).toEqual([]);
  }, 240_000);
});

describe("A-H1 / F2c: migrasjon 163 mot eksisterende enheter med lange id-er (inkompressible)", () => {
  it("163 går gjennom (ikke rullet tilbake), bakfyller én historikkrad pr enhet (også 201, 512, 513 og 2000 inkompressible tegn og en komprimerbar id på 20 000 tegn), og enhetene kan nedgraderes og tilbakekalles etterpå", async () => {
    const long = [
      [`a${incompressible(199, "m-a")}`, "trusted"], [`b${incompressible(200, "m-b")}`, "trusted"], [incompressible(512, "m-512"), "trusted"], [incompressible(513, "m-513"), "trusted"],
      [incompressible(2000, "m-2000"), "trusted"], [`d${"x".repeat(19_999)}`, "trusted"], ["kort", "trusted"]
    ] as const;
    for (const [id] of long) await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, 't-ml', 'p-ml', 'web', 'pem')", [id]);
    const revoked = incompressible(2001, "m-revoked");
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, revoked_at) VALUES ($1, 't-ml', 'p-ml', 'web', now())", [revoked]);
    // pre-flight (i byte): id-ene over 1536 byte er synlige (2000, 2001 og 20 000), men ingen av dem stopper 163; en id på 513 ASCII-tegn er over taket i tegn, men under 1536 byte og er ikke flagget (den stopper heller ikke 163)
    expect((await admin.query(PREFLIGHT_SQL)).rows.map((r) => r.byte)).toEqual([20_000, 2001, 2000]);
    const applied = await runMigrations(admin);
    expect(applied.some((f) => f.startsWith("163_")), applied.join(",")).toBe(true);
    const states = (await admin.query("SELECT device_id, trust_state, trust_state_source FROM devices WHERE tenant_id = 't-ml' ORDER BY char_length(device_id)")).rows as Array<{ device_id: string; trust_state: string; trust_state_source: string }>;
    const expected = [...long.map(([id, state]) => ({ id, state })), { id: revoked, state: "revoked" }].sort((x, y) => x.id.length - y.id.length);
    expect(states.map((r) => `${r.device_id.length}:${r.trust_state}/${r.trust_state_source}`)).toEqual(expected.map((e) => `${e.id.length}:${e.state}/migration`));
    const events = (await admin.query("SELECT device_id, from_state, to_state, reason_code FROM device_trust_events WHERE tenant_id = 't-ml'")).rows as Array<{ device_id: string; from_state: string | null; to_state: string; reason_code: string }>;
    expect(events).toHaveLength(long.length + 1);
    expect(events.every((e) => e.from_state === null)).toBe(true);
    expect(events.filter((e) => e.reason_code === "backfill_revoked")).toHaveLength(1);
    // og tilbakekalling av en lang enhet (som main) går gjennom og skriver en ny historikkrad
    const target = incompressible(2000, "m-2000");
    await admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [target]);
    expect((await admin.query("SELECT to_state, reason_code FROM device_trust_events WHERE device_id = $1 ORDER BY event_id", [target])).rows).toEqual([{ to_state: "trusted", reason_code: "backfill_active" }, { to_state: "revoked", reason_code: "key_revoked" }]);
  }, 240_000);
});
