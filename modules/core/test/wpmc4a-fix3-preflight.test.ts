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
import { inlineSql, preflightStep, readRunbook, runDocumented, runbookSection, sqlBlocks } from "./support/wpmc4a-runbook-sql.ts";

/**
 * WP-MC4a fiks-runde 3 (delta-review 2: N2-L1 og N2-L2): pre-flight FØR migrasjon 163 og oppskriften for en eldre enhet som stopper den. ALL SQL leses ut av runbooken (§7 steg 1 og §8) og KJØRES mot en database uten 163 (embedded Postgres), så dokumentet og testen kan ikke glippe fra hverandre.
 *  A (N2-L2). Pre-flight er i BYTE: `octet_length(device_id) > 1536` (512 tegn à høyst tre byte). Den flagger aldri en lovlig id (også 512 tegn à tre byte = 1536 byte), flagger alt over i alle former (ASCII, tre byte, fire byte), og både en ASCII-id på ca. 2684 byte og en id på ca. 894 tegn à tre byte (ca. 2682 byte) stopper 163 (rullet helt tilbake).
 *      Tenant-id-lengden flytter grensen: med en tenant-id på 64 tegn stopper en id helt ned mot ca. 2620 byte, mens en id på 2600 byte ikke gjør det (163 går gjennom til slutt med slike id-er i databasen).
 *  B (N2-L1). Oppskriften FØR 163: nødveien i §8 virker IKKE (hendelsesskriveren finnes ikke), en vanlig tilbakekalling hjelper ikke (bakfyllet tar med tilbakekalte enheter), men oppskriften (nøkkelavtrykk i tilbakekallingsregisteret, grants, så enheten) fjerner den, og 163 går deretter gjennom med én historikkrad pr enhet.
 * Alle lange id-er er INKOMPRESSIBLE (SHA-256-blokker i base64url eller tilfeldige tegn à tre byte): en `x`-gjentakelse komprimeres i indekstuppelen og når aldri radgrensen.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const T = "t-pf";
const T_LONG = `t-pflong-${"k".repeat(64)}`.slice(0, 64);
const PERSON = "p-pf";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let step = "";
let PREFLIGHT = "";
let NOTE_SQL = "";
let RECIPE: string[] = [];
let EMERGENCY: string[] = [];

/** Deterministisk, INKOMPRESSIBEL tekst (SHA-256-blokker i base64url). */
function incompressible(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) out += createHash("sha256").update(`${seed}:${i}`).digest("base64url");
  return out.slice(0, length);
}
/** Inkompressible tegn à TRE byte (CJK-blokken): ÉN UTF-16-enhet og tre byte i UTF-8 pr tegn. */
function incompressibleWide(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) {
    const digest = createHash("sha256").update(`${seed}:${i}`).digest();
    for (let j = 0; j + 1 < digest.length && out.length < length; j += 2) out += String.fromCharCode(0x4e00 + ((((digest[j] as number) << 8) | (digest[j + 1] as number)) % 20_000));
  }
  return out;
}
/** Fire byte pr tegn (to UTF-16-enheter): supplementære tegn fra et fast, ugjentatt utvalg. */
function incompressibleAstral(codePoints: number, seed: string): string {
  let out = "";
  for (let i = 0; i < codePoints; i += 1) out += String.fromCodePoint(0x20000 + (createHash("sha256").update(`${seed}:${i}`).digest().readUInt16BE(0) % 40_000));
  return out;
}
const pem = (): string => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function addDevice(tenant: string, id: string, opts: { revoked?: boolean } = {}): Promise<{ pem: string | null }> {
  const keyPem = opts.revoked === true ? null : pem();
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, revoked_at) VALUES ($1, $2, $3, 'web', $4, $5)", [id, tenant, PERSON, keyPem, opts.revoked === true ? new Date() : null]);
  return { pem: keyPem };
}

/** Den LENGSTE id-en `devices`-indeksene tar (skannes ned fra `from`): vinduet rett under radgrensen flytter seg med tenant-id-lengden og tegnformen. */
async function longestAccepted(make: (length: number) => string, tenant: string, from: number, to: number): Promise<{ id: string; pem: string }> {
  for (let length = from; length >= to; length -= 1) {
    const id = make(length);
    const key = pem();
    try {
      await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, tenant, PERSON, key]);
      return { id, pem: key };
    } catch (err) {
      if (!/index row size/.test(msg(err))) throw err;
    }
  }
  throw new Error("ingen lengde ble akseptert");
}

async function preflightRows(): Promise<Array<{ tenant_id: string; device_id: string; tegn: number; byte: number }>> {
  return (await admin.query(PREFLIGHT)).rows as Array<{ tenant_id: string; device_id: string; tegn: number; byte: number }>;
}
const summary = (rows: Array<{ tenant_id: string; byte: number }>): string[] => rows.map((r) => `${r.tenant_id}:${r.byte}`).sort();
async function expectMigration163Fails(): Promise<void> {
  await expect(runMigrations(admin)).rejects.toThrow(/Migrasjon 163_device_trust\.sql feilet: .*index row size/);
  // hele 163 er rullet tilbake: ingen tillitskolonner, ingen nye tabeller, ingen migrasjonsrad
  expect((await admin.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'devices' AND column_name = 'trust_state'")).rows[0].n).toBe(0);
  expect((await admin.query("SELECT to_regclass('device_trust_events') AS a, to_regclass('device_posture_evidence') AS b")).rows[0]).toEqual({ a: null, b: null });
  expect((await admin.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name LIKE '163\\_%'")).rows[0].n).toBe(0);
}

beforeAll(async () => {
  const doc = await readRunbook();
  step = preflightStep(doc);
  PREFLIGHT = inlineSql(step, "SELECT tenant_id, device_id, char_length(device_id) AS tegn");
  const stepBlocks = sqlBlocks(step);
  NOTE_SQL = (stepBlocks.find((b) => b.length === 1 && (b[0] as string).startsWith("SELECT tenant_id, person_id, device_id, kind, encode(")) as string[])[0] as string;
  RECIPE = stepBlocks.find((b) => b[0] === "BEGIN;") as string[];
  EMERGENCY = sqlBlocks(runbookSection(doc, 8)).find((b) => b[0] === "BEGIN;") as string[];
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix3-pre-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  // databasen står på migrasjon 162 (alt før 163), med to tenants (kort og 64 tegn) og én person
  const earlier = await mkdtemp(join(tmpdir(), "jarvis-mig-fix3-"));
  for (const file of (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) < 163)) await copyFile(join(MIGRATIONS, file), join(earlier, file));
  await runMigrations(admin, earlier);
  for (const tenant of [T, T_LONG]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'PF', 'business')", [tenant]);
  }
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'PF')", [PERSON]);
  for (const tenant of [T, T_LONG]) await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [PERSON, tenant]);
}, 300_000);
afterAll(async () => { await admin?.end(); await stop?.(); }, 120_000);

describe("A (N2-L2): pre-flight i BYTE, kjørt ordrett fra runbooken", () => {
  const keep: Array<{ tenant: string; id: string; byte: number }> = [];

  it("SQL-en står i runbooken (§7 steg 1), er read-only og bruker octet_length mot 1536 byte (512 tegn à tre byte); ingen sammenligning i tegn er igjen", () => {
    expect(PREFLIGHT).toMatch(/^SELECT tenant_id, device_id, char_length\(device_id\) AS tegn, octet_length\(device_id\) AS byte FROM devices WHERE octet_length\(device_id\) > 1536 ORDER BY byte DESC;$/);
    expect(PREFLIGHT).not.toMatch(/WHERE char_length/);
    expect(T_LONG).toHaveLength(64);
  });

  it("flagger ALDRI en lovlig id (ny enhets-id: 1 til 512 UTF-16-enheter): kort, 512 ASCII, 512 tegn à tre byte (1536 byte), 256 supplementære tegn (1024 byte) og 511 + 1 (1534 byte)", async () => {
    const legal = ["kort", "Min iPhone æøå", incompressible(512, "legal-ascii"), incompressibleWide(512, "legal-wide"), incompressibleAstral(256, "legal-astral"), `${incompressibleWide(511, "legal-mixed")}a`];
    expect(Buffer.byteLength(legal[3] as string, "utf8")).toBe(1536);
    expect(Buffer.byteLength(legal[4] as string, "utf8")).toBe(1024);
    for (const id of legal) await addDevice(T, id);
    expect(await preflightRows()).toEqual([]);
  });

  it("flagger alt over 1536 byte i ALLE former (ASCII, tre byte, fire byte) og viser tegn og byte riktig; en id på 513 ASCII-tegn (513 byte) er over taket i tegn men ikke flagget (den stopper ikke 163)", async () => {
    const flagged = [
      incompressible(1537, "f-ascii-1537"), incompressibleWide(513, "f-wide-513"), incompressibleAstral(400, "f-astral-400"),
      incompressible(2000, "f-ascii-2000"), incompressible(2600, "f-ascii-2600"), incompressibleWide(850, "f-wide-850")
    ];
    const notFlagged = incompressible(513, "nf-ascii-513");
    for (const id of [...flagged, notFlagged]) await addDevice(T, id);
    const rows = await preflightRows();
    expect(rows.map((r) => r.byte)).toEqual([...flagged].map((id) => Buffer.byteLength(id, "utf8")).sort((a, b) => b - a));
    for (const r of rows) {
      expect(r.tegn, `${r.byte}`).toBe(Array.from(r.device_id).length);
      expect(r.byte, `${r.tegn}`).toBe(Buffer.byteLength(r.device_id, "utf8"));
    }
    expect(rows.some((r) => r.device_id === notFlagged)).toBe(false);
    // de tre minste (1537 ASCII-tegn, 513 tegn à tre byte og 400 supplementære tegn) fjernes igjen; resten stopper IKKE 163 og står til slutt
    for (const id of [flagged[0], flagged[1], flagged[2]]) await admin.query("DELETE FROM devices WHERE device_id = $1", [id]);
    for (const id of [flagged[3], flagged[4], flagged[5]]) keep.push({ tenant: T, id: id as string, byte: Buffer.byteLength(id as string, "utf8") });
    expect(summary(await preflightRows())).toEqual(keep.map((k) => `${k.tenant}:${k.byte}`).sort());
  });

  it("en ASCII-id på ca. 2684 byte OG en id på ca. 894 tegn à tre byte (ca. 2682 byte) er flagget og stopper 163 (rullet helt tilbake): grensen er i byte, ikke i tegn", async () => {
    const ascii = await longestAccepted((n) => incompressible(n, `s-ascii-${n}`), T, 2712, 2500);
    const wide = await longestAccepted((n) => incompressibleWide(n, `s-wide-${n}`), T, 960, 800);
    const asciiBytes = Buffer.byteLength(ascii.id, "utf8");
    const wideBytes = Buffer.byteLength(wide.id, "utf8");
    expect(asciiBytes, "ASCII: ca. 2640 til 2690 byte").toBeGreaterThanOrEqual(2640);
    expect(asciiBytes).toBeLessThanOrEqual(2690);
    expect(wide.id.length, "tre byte pr tegn: ca. 890 tegn, langt under 2600 tegn").toBeLessThan(1000);
    expect(wideBytes, "tre byte pr tegn: ca. 2640 til 2690 byte").toBeGreaterThanOrEqual(2640);
    expect(wideBytes).toBeLessThanOrEqual(2690);
    const listed = (await preflightRows()).filter((r) => r.device_id === ascii.id || r.device_id === wide.id);
    expect(listed.map((r) => r.byte).sort()).toEqual([asciiBytes, wideBytes].sort());
    // hver for seg stopper 163 (feil: index row size ... i den bredere historikkindeksen), og ingenting blir værende
    await admin.query("DELETE FROM devices WHERE device_id = $1", [wide.id]);
    await expectMigration163Fails();
    await admin.query("DELETE FROM devices WHERE device_id = $1", [ascii.id]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [wide.id, T, PERSON, wide.pem]);
    await expectMigration163Fails();
    await admin.query("DELETE FROM devices WHERE device_id = $1", [wide.id]);
    expect(summary(await preflightRows())).toEqual(keep.map((k) => `${k.tenant}:${k.byte}`).sort());
  }, 280_000);

  it("tenant-id-lengden flytter grensen (formelen i runbooken): med en tenant-id på 64 tegn stopper den lengste id-en `devices` tar (ca. 2620 byte) 163, mens en id på 2600 byte (under ca. 2616) ikke gjør det", async () => {
    const stuck = await longestAccepted((n) => incompressible(n, `lt-${n}`), T_LONG, 2660, 2560);
    const stuckBytes = Buffer.byteLength(stuck.id, "utf8");
    expect(stuckBytes, "lengre tenant-id gir en lavere grense enn for en kort tenant-id (ca. 2684)").toBeLessThan(2640);
    expect(stuckBytes).toBeGreaterThanOrEqual(2610);
    expect(stuckBytes + T_LONG.length, "id + tenant er over ca. 2680 byte (grensen i runbooken)").toBeGreaterThan(2680);
    expect(summary((await preflightRows()).filter((r) => r.tenant_id === T_LONG))).toEqual([`${T_LONG}:${stuckBytes}`]);
    await expectMigration163Fails();
    await admin.query("DELETE FROM devices WHERE device_id = $1", [stuck.id]);
    // en id på 2600 byte under samme lange tenant stopper IKKE 163: den står i databasen til slutt (B)
    const ok = incompressible(2600, "lt-ok");
    await addDevice(T_LONG, ok);
    keep.push({ tenant: T_LONG, id: ok, byte: 2600 });
    expect(summary(await preflightRows())).toEqual(keep.map((k) => `${k.tenant}:${k.byte}`).sort());
  }, 280_000);

  describe("B (N2-L1): oppskriften FØR 163, kjørt ordrett fra runbooken", () => {
    it("runbook-blokkene har forventet form: én read-only SELECT for å notere, og én transaksjon (nøkkelavtrykk i tilbakekallingsregisteret, grants FØRST, så enheten)", () => {
      expect(NOTE_SQL).toMatch(/^SELECT tenant_id, person_id, device_id, kind, encode\(sha256\(convert_to\(public_key_pem, 'UTF8'\)\), 'hex'\) AS nokkelavtrykk, revoked_at FROM devices WHERE tenant_id = '<tenant>' AND device_id = '<id>';$/);
      expect(RECIPE.map((s) => s.split(" ").slice(0, 3).join(" "))).toEqual(["BEGIN;", "INSERT INTO revoked_device_keys", "DELETE FROM session_grants", "DELETE FROM devices", "COMMIT;"]);
      expect(RECIPE.filter((s) => s.startsWith("INSERT INTO revoked_device_keys"))).toHaveLength(1);
      expect(EMERGENCY[0]).toBe("BEGIN;");
      expect(EMERGENCY.some((s) => s.startsWith("ALTER TABLE devices DISABLE TRIGGER devices_trust_event_writer"))).toBe(true);
      expect(step, "oppskriften sier at nødveien i §8 ikke virker før 163").toMatch(/Nødveien i §8 virker IKKE her/);
    });

    it("session_grants er den ENESTE tabellen med fremmednøkkel mot devices før 163 (derfor står grantene først i oppskriften); sessions.last_device_id er ingen fremmednøkkel", async () => {
      const fks = (await admin.query("SELECT DISTINCT conrelid::regclass::text AS tbl FROM pg_constraint WHERE contype = 'f' AND confrelid = 'devices'::regclass ORDER BY 1")).rows.map((r) => r.tbl);
      expect(fks).toEqual(["session_grants"]);
    });

    it("FØR 163: nødveien fra §8 (kjørt ordrett) feiler på at hendelsesskriveren ikke finnes, og enheten forblir levende; en vanlig tilbakekalling virker, men 163 feiler FORTSATT (bakfyllet tar med tilbakekalte enheter) og pre-flight lister enheten fortsatt", async () => {
      const dead = await longestAccepted((n) => incompressible(n, `b-dead-${n}`), T, 2712, 2500);
      const client = await admin.connect();
      let error = "ingen feil";
      try {
        for (const raw of EMERGENCY) await runDocumented(client, raw, T, dead.id);
      } catch (err) {
        error = msg(err);
        await client.query("ROLLBACK").catch(() => undefined);
      } finally {
        client.release();
      }
      expect(error).toMatch(/trigger "devices_trust_event_writer" for table "devices" does not exist/);
      expect((await admin.query("SELECT revoked_at IS NULL AS live FROM devices WHERE device_id = $1", [dead.id])).rows[0].live).toBe(true);
      // en vanlig tilbakekalling (som main gjør den) virker uten hendelsesskriver ...
      await admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [dead.id]);
      // ... men hjelper ikke: 163 bakfyller en historikkrad også for tilbakekalte enheter
      expect(summary((await preflightRows()).filter((r) => r.device_id === dead.id))).toEqual([`${T}:${Buffer.byteLength(dead.id, "utf8")}`]);
      await expectMigration163Fails();
      // oppskriften fjerner den (en tilbakekalt enhet har ingen nøkkel: INSERT-setningen skriver ingenting)
      const client2 = await admin.connect();
      try {
        for (const raw of RECIPE) await runDocumented(client2, raw, T, dead.id);
      } finally {
        client2.release();
      }
      expect((await admin.query("SELECT count(*)::int AS n FROM devices WHERE device_id = $1", [dead.id])).rows[0].n).toBe(0);
    }, 280_000);

    it("oppskriften (med og uten ledger-setningen) fjerner enheten og grantene i ÉN transaksjon, noterer nøkkelavtrykket riktig, lar rader uten fremmednøkkel stå, og 163 går deretter gjennom med én historikkrad pr enhet", async () => {
      const withLedger = await longestAccepted((n) => incompressible(n, `b-ledger-${n}`), T, 2712, 2500);
      const withoutLedger = await longestAccepted((n) => incompressibleWide(n, `b-noledger-${n}`), T, 960, 800);
      await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ('s-pf', $1, $2, 'web', $3)", [T, PERSON, withLedger.id]);
      for (const [n, dev] of [["a", withLedger], ["b", withoutLedger]] as const) {
        await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, 's-pf', 'business', 'web', 'signed', $5, now() + interval '1 hour')", [`g-pf-${n}`, T, PERSON, dev.id, sha(dev.pem)]);
      }
      // 1) notér først: tenant, person, enhet, type og nøkkelavtrykk (read-only)
      const note = (await runDocumented(admin, NOTE_SQL, T, withLedger.id)).rows;
      expect(note).toEqual([{ tenant_id: T, person_id: PERSON, device_id: withLedger.id, kind: "web", nokkelavtrykk: sha(withLedger.pem), revoked_at: null }]);
      // 2) en FK-kontroll: å slette enheten uten å rydde grantene feiler (derfor står grantene først)
      await expect(admin.query("DELETE FROM devices WHERE device_id = $1", [withLedger.id])).rejects.toThrow(/foreign key|violates/);
      // 3) hele oppskriften for den ene, og uten ledger-setningen for den andre
      for (const [dev, statements] of [[withLedger, RECIPE], [withoutLedger, RECIPE.filter((s) => !s.startsWith("INSERT INTO revoked_device_keys"))]] as const) {
        const client = await admin.connect();
        try {
          for (const raw of statements) await runDocumented(client, raw, T, dev.id);
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      }
      for (const dev of [withLedger, withoutLedger]) {
        expect((await admin.query("SELECT count(*)::int AS n FROM devices WHERE device_id = $1", [dev.id])).rows[0].n, "enheten er borte").toBe(0);
        expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE device_id = $1", [dev.id])).rows[0].n, "grantene er borte").toBe(0);
      }
      const ledger = (await admin.query("SELECT key_fingerprint, device_id, reason FROM revoked_device_keys WHERE tenant_id = $1 ORDER BY revoked_at", [T])).rows;
      expect(ledger).toEqual([{ key_fingerprint: sha(withLedger.pem), device_id: withLedger.id, reason: "preflight_removed" }]);
      // rader som bare NEVNER id-en (ingen fremmednøkkel) står igjen som historikk
      expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE last_device_id = $1", [withLedger.id])).rows[0].n).toBe(1);
      // 4) pre-flight lister nå kun det som IKKE stopper 163, og 163 går gjennom
      expect(summary(await preflightRows())).toEqual(keep.map((k) => `${k.tenant}:${k.byte}`).sort());
      const applied = await runMigrations(admin);
      expect(applied.some((f) => f.startsWith("163_"))).toBe(true);
      const devices = (await admin.query("SELECT count(*)::int AS n FROM devices")).rows[0].n as number;
      expect(devices).toBeGreaterThan(8);
      expect((await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE from_state IS NULL")).rows[0].n, "én historikkrad pr enhet («historikk starter her»)").toBe(devices);
      // og de lange enhetene som IKKE stoppet 163 kan nedgraderes: bakfyllets enheter er `trusted`
      expect((await admin.query("SELECT count(*)::int AS n FROM devices WHERE trust_state = 'trusted'")).rows[0].n).toBe(devices);
    }, 280_000);
  });
});
