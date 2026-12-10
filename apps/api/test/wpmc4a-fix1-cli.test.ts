import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { runDeviceTrustCli } from "../src/device-trust-cli.ts";

/**
 * WP-MC4a fiks-runde 1 (testhull B: C11; B-L1, B-L3, B-I7, A-M1 i CLI-en): eier-CLI-en mot EKTE Postgres med en ADMIN-pool.
 *  - C11: en feilet tenant i `person_all_orgs` gir exit 3 (også i en dry-run), og meldingen står der.
 *  - B-L1: en avkortet tenantkatalog gir en ADVARSEL og exit 3 (både plan og utførelse).
 *  - B-L3: `revoke-all --scope tenant` mot en tenant som ikke finnes gir exit 3 uten revisjonsrad.
 *  - B-I7: en databasefeil skrives ut REDIGERT (skann først, kutt etterpå): aldri et halvt token.
 *  - A-M1: `set-state --to limited` mot en allerede begrenset enhet REGISTRERES (planen sier det, utførelsen skriver historikk).
 */
const OWNER = "p-fix1cli-owner";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
let n = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix1cli-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
}, 240_000);
afterAll(async () => { await admin?.end(); await stop?.(); }, 120_000);

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runDeviceTrustCli(argv, { owner: { owner_person_id: OWNER, owner_tenant_id: "t-eier" }, pool: admin, io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** To organisasjoner der eierens nøkkel er innrullert (same-key-oppdagelse for `person_all_orgs`). */
async function twoOrgs(): Promise<{ t1: string; t2: string; d1: string; d2: string }> {
  n += 1;
  const [t1, t2] = [`t-fix1cli-${n}-a`, `t-fix1cli-${n}-b`] as const;
  const pem = pemOf(generateKeyPairSync("ed25519"));
  for (const t of [t1, t2]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [OWNER, t]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`d-${t}`, t, OWNER, pem]);
  }
  return { t1, t2, d1: `d-${t1}`, d2: `d-${t2}` };
}
const revoked = async (device: string): Promise<boolean> => (await admin.query("SELECT revoked_at IS NOT NULL AS r FROM devices WHERE device_id = $1", [device])).rows[0].r as boolean;

describe("C11 / B-I7: en feilet tenant gir exit 3, og databasefeil skrives ut redigert", () => {
  it("C11: person_all_orgs der den ANDRE tenanten feiler: utførelsen gir exit 3 og melding, identitets-tenanten er ferdig; en dry-run gir også exit 3 (planen er ufullstendig); en ny kjøring uten feil gir exit 0", async () => {
    const w = await twoOrgs();
    await admin.query(`CREATE OR REPLACE FUNCTION zz_fix1cli_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${w.t2}' THEN RAISE EXCEPTION 'zz_fix1cli_failure'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER zz_fix1cli_fail_trg BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = 'owner_controls.devices_revoked_all') EXECUTE FUNCTION zz_fix1cli_fail()");
    try {
      const base = ["revoke-all", "--tenant", w.t1, "--scope", "person_all_orgs", "--person", OWNER, "--reason", "overalt"];
      const dry = await cli(base);
      expect(dry.code).toBe(3);
      expect(dry.out).toContain(`FEILET i 1 tenant(s): ${w.t2}`);
      expect(dry.out).toContain("DRY-RUN: ingenting er skrevet");
      expect(await revoked(w.d1)).toBe(false);
      const done = await cli([...base, "--confirm", w.t1]);
      expect(done.code).toBe(3);
      expect(done.out).toContain(`FEILET i 1 tenant(s): ${w.t2}`);
      expect(await revoked(w.d1)).toBe(true);
      expect(await revoked(w.d2)).toBe(false);
    } finally {
      await admin.query("DROP TRIGGER zz_fix1cli_fail_trg ON audit_events");
    }
    const retry = await cli(["revoke-all", "--tenant", w.t1, "--scope", "person_all_orgs", "--person", OWNER, "--reason", "på nytt", "--confirm", w.t1]);
    expect(retry.code).toBe(0);
    expect(await revoked(w.d2)).toBe(true);
    expect(retry.out).not.toContain("FEILET");
  });

  it("B-I7: en databasefeil med et token-lignende innhold skrives ut REDIGERT, også når tokenet krysser 300-tegnsgrensen (skann først, kutt etterpå); meldingen er fortsatt en avvisning (exit 3)", async () => {
    const w = await twoOrgs();
    const token = `${["gh", "p_"].join("")}${["AbCdEfGhIj", "KlMnOpQrSt", "UvWxYz0123", "456789ab"].join("")}`;
    // tokenet står etter et mellomrom (en gjenkjennelig grense) og krysser 300-tegnsgrensen: kuttes teksten FØR skanning, blir et halvt token igjen
    const message = `${"x".repeat(284)} ${token} slutt`;
    await admin.query(`CREATE OR REPLACE FUNCTION zz_fix1cli_leak() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${w.t1}' THEN RAISE EXCEPTION '%', '${message}'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER zz_fix1cli_leak_trg BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = 'owner_controls.devices_revoked_all') EXECUTE FUNCTION zz_fix1cli_leak()");
    try {
      const r = await cli(["revoke-all", "--tenant", w.t1, "--scope", "person", "--person", OWNER, "--reason", "x", "--confirm", w.t1]);
      expect(r.code).toBe(3);
      expect(r.err).toContain("avvist:");
      expect(r.err).not.toContain(token);
      expect(r.err).not.toContain(token.slice(0, 12));
      expect(r.err).toMatch(/REDACTED/i);
      expect(await revoked(w.d1)).toBe(false);
    } finally {
      await admin.query("DROP TRIGGER zz_fix1cli_leak_trg ON audit_events");
    }
  });
});

describe("B-L3: ukjent tenant", () => {
  it("revoke-all --scope tenant mot en tenant som ikke finnes gir exit 3 (plan og utførelse) og ingen revisjonsrad; en eksisterende tom tenant gir exit 0", async () => {
    const ghost = "t-fix1cli-finnes-ikke";
    const plan = await cli(["revoke-all", "--tenant", ghost, "--scope", "tenant", "--reason", "x"]);
    expect(plan).toMatchObject({ code: 3 });
    expect(plan.err).toContain("tenanten finnes ikke");
    const done = await cli(["revoke-all", "--tenant", ghost, "--scope", "tenant", "--reason", "x", "--confirm", ghost]);
    expect(done).toMatchObject({ code: 3 });
    expect(done.err).toContain("tenanten finnes ikke");
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [ghost])).rows[0].n).toBe(0);
    n += 1;
    const empty = `t-fix1cli-tom-${n}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [empty]);
    expect((await cli(["revoke-all", "--tenant", empty, "--scope", "tenant", "--reason", "tom", "--confirm", empty])).code).toBe(0);
  });
});

describe("A-M1: set-state mot en allerede begrenset enhet registreres", () => {
  it("planen sier at hendelsen registreres, utførelsen skriver limited>limited i historikken og meldingen «Registrert»; en gjenoppretting av en trusted enhet er fortsatt «ingen endring»", async () => {
    const w = await twoOrgs();
    const down = await cli(["set-state", "--tenant", w.t1, "--device", w.d1, "--to", "limited", "--confirm", w.t1]);
    expect(down.code).toBe(0);
    expect(down.out).toContain("Utført: trusted -> limited");
    const planAgain = await cli(["set-state", "--tenant", w.t1, "--device", w.d1, "--to", "limited"]);
    expect(planAgain.code).toBe(0);
    expect(planAgain.out).toContain("registreres som ny begrensende årsak");
    expect(planAgain.out).toContain("DRY-RUN");
    const again = await cli(["set-state", "--tenant", w.t1, "--device", w.d1, "--to", "limited", "--confirm", w.t1]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("Registrert: enheten var allerede limited");
    const events = (await admin.query("SELECT from_state, to_state, source, reason_code FROM device_trust_events WHERE device_id = $1 ORDER BY event_id", [w.d1])).rows;
    expect(events).toEqual([
      { from_state: "trusted", to_state: "limited", source: "owner", reason_code: "owner_downgraded" },
      { from_state: "limited", to_state: "limited", source: "owner", reason_code: "owner_downgraded" }
    ]);
    const noop = await cli(["set-state", "--tenant", w.t2, "--device", w.d2, "--to", "trusted", "--confirm", w.t2]);
    expect(noop.code).toBe(0);
    expect(noop.out).toContain("ingen endring");
    expect((await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE device_id = $1", [w.d2])).rows[0].n).toBe(0);
  });
});

describe("B-L1: avkortet katalog (kjøres sist: 1005 fyll-tenants endrer katalogen)", () => {
  it("exit 3 og en tydelig ADVARSEL i både plan og utførelse når katalogen når taket; uten avkorting ingen advarsel", async () => {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT '0fill-' || lpad(g::text, 5, '0'), 'fill', 'business' FROM generate_series(1, 1005) g");
    n += 1;
    const [t1, t2] = [`zt-fix1cli-${n}-a`, `zt-fix1cli-${n}-b`] as const;
    const pem = pemOf(generateKeyPairSync("ed25519"));
    for (const t of [t1, t2]) {
      await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [OWNER, t]);
      await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`d-${t}`, t, OWNER, pem]);
    }
    const base = ["revoke-all", "--tenant", t1, "--scope", "person_all_orgs", "--person", OWNER, "--reason", "overalt"];
    const plan = await cli(base);
    expect(plan.code).toBe(3);
    expect(plan.out).toContain("ADVARSEL: tenantkatalogen nådde taket");
    expect(plan.out).toContain("DRY-RUN: ingenting er skrevet");
    const done = await cli([...base, "--confirm", t1]);
    expect(done.code).toBe(3);
    expect(done.out).toContain("ADVARSEL: tenantkatalogen nådde taket");
    expect(await revoked(`d-${t1}`)).toBe(true);
    expect(await revoked(`d-${t2}`)).toBe(false);
    // omfang uten katalog: ingen advarsel, exit 0
    const person = await cli(["revoke-all", "--tenant", t2, "--scope", "person", "--person", OWNER, "--reason", "per tenant", "--confirm", t2]);
    expect(person.code).toBe(0);
    expect(person.out).not.toContain("ADVARSEL");
  }, 120_000);
});
