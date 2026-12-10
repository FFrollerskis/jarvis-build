import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DeviceTrustCliUsageError, parseDeviceTrustCliArgs, runDeviceTrustCli } from "../src/device-trust-cli.ts";

/**
 * WP-MC4a K6: eier-CLI-en for device trust (`status`, `set-state`, `revoke-all`) mot EKTE Postgres med en ADMIN-pool (som `migrate`-tjenesten på NAS): bruksfeil FØR databasen, dry-run som ikke skriver, typet bekreftelse, fast årsak for
 * eier-endringer, revoke-all-tall lik dry-run, og at ingen nøkkel eller token noen gang skrives ut.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const OWNER = "p-cli-owner";
const OTHER = "p-cli-other";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4a-cli-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  for (const p of [OWNER, OTHER]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
}, 240_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

let n = 0;
interface World { t1: string; t2: string; pem1: string; d: { d1: string; d2: string; keyless: string; q1: string; p2: string } }
async function world(): Promise<World> {
  n += 1;
  const [t1, t2] = [`t-cli-${n}-1`, `t-cli-${n}-2`] as const;
  const k1 = pemOf(generateKeyPairSync("ed25519"));
  const k2 = pemOf(generateKeyPairSync("ed25519"));
  const k3 = pemOf(generateKeyPairSync("ed25519"));
  for (const t of [t1, t2]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  for (const [p, t] of [[OWNER, t1], [OTHER, t1], [OWNER, t2]] as const) {
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [p, t]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', 'seed')", [`s-${t}-${p}`, t, p]);
  }
  const d = { d1: `dcli-${n}-1`, d2: `dcli-${n}-2`, keyless: `dcli-${n}-k`, q1: `dcli-${n}-q`, p2: `dcli-${n}-p2` };
  const devs: Array<[string, string, string, string | null]> = [[d.d1, t1, OWNER, k1], [d.d2, t1, OWNER, k2], [d.keyless, t1, OWNER, null], [d.q1, t1, OTHER, k3], [d.p2, t2, OWNER, k1]];
  for (const [id, t, p, pem] of devs) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'web_browser', 'trusted_provisioning')", [id, t, p, pem]);
    if (pem !== null) await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'signed', 'fp', now() + interval '1 hour')", [`g-${id}`, t, p, id, `s-${t}-${p}`]);
  }
  await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '2.4.1', 'client_reported', now() - interval '1 hour', now() + interval '1 day')", [t1, d.d1]);
  return { t1, t2, pem1: k1, d };
}

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runDeviceTrustCli(argv, { owner: { owner_person_id: OWNER, owner_tenant_id: "t-eier" }, pool: admin, io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const state = async (id: string): Promise<Record<string, unknown>> => (await admin.query("SELECT trust_state, trust_state_source, trust_reason_code, trust_changed_by, revoked_at IS NOT NULL AS revoked FROM devices WHERE device_id = $1", [id])).rows[0] as Record<string, unknown>;
const grantsLive = async (tenant: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1 AND revoked_at IS NULL", [tenant])).rows[0].n as number;

describe("A: bruksfeil før databasen", () => {
  const bad: Array<[string[], RegExp]> = [
    [[], /kommando mangler/], [["slett"], /ukjent kommando/], [["status"], /--tenant er påkrevd/], [["status", "--tenant"], /mangler verdi/], [["status", "--tenant", "t", "--tenant", "u"], /flere ganger/],
    // Fiks-runde 1 (A-M2): tenant/person/enhet er OPPSLAG (som innrullingen godtar dem: ikke-tom); kun den tomme verdien er en bruksfeil.
    [["status", "--tenant", "t", "--x", "1"], /ukjent flagg/], [["status", "tenant"], /uventet argument/], [["status", "--tenant", ""], /--tenant må være en ikke-tom id/], [["status", "--tenant", "t", "--person", ""], /--person må være en ikke-tom id/],
    [["set-state", "--tenant", "t", "--device", "", "--to", "limited"], /--device må være en ikke-tom id/],
    [["set-state", "--tenant", "t", "--device", "d"], /--to er påkrevd/], [["set-state", "--tenant", "t", "--device", "d", "--to", "revoked"], /--to må være limited eller trusted/],
    [["set-state", "--tenant", "t", "--device", "d", "--to", "TRUSTED"], /--to må være/],
    [["revoke-all", "--tenant", "t", "--reason", "x"], /--scope er påkrevd/], [["revoke-all", "--tenant", "t", "--scope", "alle", "--reason", "x"], /--scope må være/],
    [["revoke-all", "--tenant", "t", "--scope", "person", "--reason", "x"], /--person er påkrevd/], [["revoke-all", "--tenant", "t", "--scope", "tenant", "--person", "p", "--reason", "x"], /kan ikke brukes sammen/],
    [["revoke-all", "--tenant", "t", "--scope", "person", "--person", "p"], /--reason er påkrevd/]
  ];
  it("hver feil gir exit 2 og en forklarende melding, og databasen røres ikke", async () => {
    for (const [argv, re] of bad) {
      expect(() => parseDeviceTrustCliArgs(argv), JSON.stringify(argv)).toThrow(DeviceTrustCliUsageError);
      const r = await cli(argv);
      expect(r.code, JSON.stringify(argv)).toBe(2);
      expect(r.err, JSON.stringify(argv)).toMatch(re);
    }
  });

  it("fiks-runde 1 (A-M2): id-er med mellomrom, æøå og over 128 tegn er gyldige oppslag i alle tre flaggene", () => {
    for (const id of ["a b", "x;y", "æøå", "x".repeat(300)]) {
      expect(parseDeviceTrustCliArgs(["set-state", "--tenant", id, "--device", id, "--to", "limited"]).flags).toEqual({ tenant: id, device: id, to: "limited" });
      expect(parseDeviceTrustCliArgs(["status", "--tenant", id, "--person", id]).flags).toEqual({ tenant: id, person: id });
    }
  });

  it("gyldige argumenter parses uendret", () => {
    expect(parseDeviceTrustCliArgs(["revoke-all", "--tenant", "t-x", "--scope", "person_all_orgs", "--person", "p-x", "--reason", "grunn med mellomrom", "--confirm", "t-x"])).toEqual({
      command: "revoke-all", flags: { tenant: "t-x", scope: "person_all_orgs", person: "p-x", reason: "grunn med mellomrom", confirm: "t-x" }
    });
  });
});

describe("B: status", () => {
  it("lister enhetene med tillit, kilde, årsak og posture - aldri nøkkelmateriale - og kan avgrenses til én person", async () => {
    const w = await world();
    await admin.query("UPDATE devices SET public_key_pem = public_key_pem WHERE device_id = $1", [w.d.d1]);
    const all = await cli(["status", "--tenant", w.t1]);
    expect(all.code).toBe(0);
    for (const id of [w.d.d1, w.d.d2, w.d.keyless, w.d.q1]) expect(all.out).toContain(id);
    expect(all.out).not.toContain(w.d.p2);
    expect(all.out).toContain("tillit=trusted (default/initial_enrollment");
    expect(all.out).toContain("app_version=2.4.1 (client_reported");
    expect(all.out).toContain("nøkkel=nei");
    expect(all.out).not.toContain(w.pem1.slice(27, 60));
    expect(all.out).not.toMatch(/BEGIN PUBLIC KEY|grt_/);
    const onlyOther = await cli(["status", "--tenant", w.t1, "--person", OTHER]);
    expect(onlyOther.out).toContain(w.d.q1);
    expect(onlyOther.out).not.toContain(w.d.d1);
    const none = await cli(["status", "--tenant", "t-finnes-ikke"]);
    expect(none.code).toBe(0);
    expect(none.out).toContain("(0)");
  });
});

describe("C: set-state (eier nedgraderer/gjenoppretter)", () => {
  it("dry-run skriver ingenting; feil bekreftelse = exit 2; riktig bekreftelse endrer med fast årsak og eier som aktør, og skriver historikk og revisjon", async () => {
    const w = await world();
    const dry = await cli(["set-state", "--tenant", w.t1, "--device", w.d.d1, "--to", "limited"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect(dry.out).toContain("trusted (default/initial_enrollment) -> limited");
    expect((await state(w.d.d1))["trust_state"]).toBe("trusted");
    const wrong = await cli(["set-state", "--tenant", w.t1, "--device", w.d.d1, "--to", "limited", "--confirm", "t-annen"]);
    expect(wrong.code).toBe(2);
    expect((await state(w.d.d1))["trust_state"]).toBe("trusted");
    const done = await cli(["set-state", "--tenant", w.t1, "--device", w.d.d1, "--to", "limited", "--confirm", w.t1]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Utført: trusted -> limited");
    expect(await state(w.d.d1)).toMatchObject({ trust_state: "limited", trust_state_source: "owner", trust_reason_code: "owner_downgraded", trust_changed_by: `person:${OWNER}` });
    expect((await admin.query("SELECT reason, payload FROM audit_events WHERE tenant_id = $1 AND device_id = $2 AND type = 'device.trust_changed'", [w.t1, w.d.d1])).rows).toEqual([{ reason: "owner_downgraded", payload: expect.objectContaining({ from: "trusted", to: "limited", source: "owner" }) }]);
    const events = (await admin.query("SELECT actor_ref, correlation FROM device_trust_events WHERE device_id = $1", [w.d.d1])).rows[0] as { actor_ref: string; correlation: string };
    expect(events.actor_ref).toBe(`person:${OWNER}`);
    expect(events.correlation).toMatch(/^cli_[0-9a-f]{12}$/);
    const back = await cli(["set-state", "--tenant", w.t1, "--device", w.d.d1, "--to", "trusted", "--confirm", w.t1]);
    expect(back.code).toBe(0);
    expect(await state(w.d.d1)).toMatchObject({ trust_state: "trusted", trust_reason_code: "owner_restored" });
    // samme tilstand: ingen endring
    const same = await cli(["set-state", "--tenant", w.t1, "--device", w.d.d1, "--to", "trusted", "--confirm", w.t1]);
    expect(same.code).toBe(0);
    expect(same.out).toContain("ingen endring");
  });

  it("en tilbakekalt enhet kan ikke gjenopprettes (exit 3), en ukjent enhet og en enhet i en ANNEN tenant finnes ikke (exit 3), og ingenting endres", async () => {
    const w = await world();
    await admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [w.d.d2]);
    const revoked = await cli(["set-state", "--tenant", w.t1, "--device", w.d.d2, "--to", "trusted", "--confirm", w.t1]);
    expect(revoked.code).toBe(3);
    expect(revoked.err).toContain("tilbakekalt");
    expect((await state(w.d.d2))["trust_state"]).toBe("revoked");
    expect((await cli(["set-state", "--tenant", w.t1, "--device", "d-finnes-ikke", "--to", "limited", "--confirm", w.t1])).code).toBe(3);
    const cross = await cli(["set-state", "--tenant", w.t1, "--device", w.d.p2, "--to", "limited", "--confirm", w.t1]);
    expect(cross.code).toBe(3);
    expect((await state(w.d.p2))["trust_state"]).toBe("trusted");
  });
});

describe("D: revoke-all", () => {
  it("dry-run: nøyaktig de tallene som utføres, og ingenting er endret (ingen revoked, ingen grants borte, ingen revisjonsrad)", async () => {
    const w = await world();
    const live = await grantsLive(w.t1);
    const dry = await cli(["revoke-all", "--tenant", w.t1, "--scope", "person", "--person", OWNER, "--reason", "test"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect(dry.out).toContain("nøkler tilbakekalt=2 (allerede tilbakekalt=0, uten nøkkel=1), grants=2");
    expect(await grantsLive(w.t1)).toBe(live);
    expect((await state(w.d.d1))["revoked"]).toBe(false);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type IN ('owner_controls.devices_revoked_all', 'device.trust_changed')", [w.t1])).rows[0].n).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE tenant_id = $1 AND to_state = 'revoked'", [w.t1])).rows[0].n).toBe(0);
  });

  it("feil bekreftelse = exit 2 uten endring; riktig bekreftelse utfører med samme tall som dry-run; en ny kjøring gir nuller", async () => {
    const w = await world();
    const args = ["revoke-all", "--tenant", w.t1, "--scope", "person", "--person", OWNER, "--reason", "mistenkt kompromittering"];
    const wrong = await cli([...args, "--confirm", "feil"]);
    expect(wrong.code).toBe(2);
    expect((await state(w.d.d1))["revoked"]).toBe(false);
    const done = await cli([...args, "--confirm", w.t1]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Utført (korrelasjon revoke_all_");
    expect(done.out).toContain("nøkler tilbakekalt=2 (allerede tilbakekalt=0, uten nøkkel=1), grants=2");
    expect(await state(w.d.d1)).toMatchObject({ trust_state: "revoked", trust_reason_code: "revoke_all", trust_changed_by: `person:${OWNER}`, revoked: true });
    expect((await state(w.d.q1))["revoked"]).toBe(false);
    expect(await grantsLive(w.t1)).toBe(1);
    const again = await cli([...args, "--confirm", w.t1]);
    expect(again.out).toContain("nøkler tilbakekalt=0 (allerede tilbakekalt=2, uten nøkkel=1), grants=0");
  });

  it("person_all_orgs: kun eierens egen person (en annen avvises, exit 3), og org-tenanten med samme nøkkel tas; en ukjent person gir exit 3", async () => {
    const w = await world();
    const other = await cli(["revoke-all", "--tenant", w.t1, "--scope", "person_all_orgs", "--person", OTHER, "--reason", "x", "--confirm", w.t1]);
    expect(other.code).toBe(3);
    expect(other.err).toContain("all_orgs_only_for_own_person");
    expect((await state(w.d.q1))["revoked"]).toBe(false);
    const own = await cli(["revoke-all", "--tenant", w.t1, "--scope", "person_all_orgs", "--person", OWNER, "--reason", "overalt", "--confirm", w.t1]);
    expect(own.code).toBe(0);
    expect(own.out).toContain(`${w.t2}: nøkler tilbakekalt=1`);
    expect((await state(w.d.p2))["revoked"]).toBe(true);
    const unknown = await cli(["revoke-all", "--tenant", w.t1, "--scope", "person", "--person", "p-finnes-ikke", "--reason", "x", "--confirm", w.t1]);
    expect(unknown.code).toBe(3);
    expect(unknown.err).toContain("finnes verken som medlem");
  });

  it("omfang tenant tar alle personer i tenanten og ingen i andre tenants", async () => {
    const w = await world();
    const done = await cli(["revoke-all", "--tenant", w.t1, "--scope", "tenant", "--reason", "hele tenanten", "--confirm", w.t1]);
    expect(done.code).toBe(0);
    for (const id of [w.d.d1, w.d.d2, w.d.q1]) expect((await state(id))["revoked"], id).toBe(true);
    expect((await state(w.d.p2))["revoked"]).toBe(false);
  });
});

describe("E: statisk vakt", () => {
  it("CLI-en leser aldri miljøet (hverken flagget eller noe annet) og skriver aldri ut nøkkel eller token", () => {
    const code = readFileSync(resolve(REPO, "apps/api/src/device-trust-cli.ts"), "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/**")).join("\n");
    expect(code).not.toMatch(/process\.env|env\[/);
    expect(code).not.toContain("JARVIS_MC_DEVICE_TRUST");
    // Nøkkelkolonnen leses kun som et boolsk «finnes» (aldri verdien).
    expect((code.match(/public_key_pem/g) ?? []).length).toBe((code.match(/public_key_pem IS NOT NULL/g) ?? []).length);
    expect((code.match(/public_key_pem/g) ?? []).length).toBeGreaterThan(0);
    expect(code).not.toMatch(/console\./);
  });
});
