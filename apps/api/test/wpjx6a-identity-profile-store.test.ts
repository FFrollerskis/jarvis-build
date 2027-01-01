import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, lockErasureFenceForErasure, ORG_DIRECT_WRITE_AUDIT_TYPE, OrgDirectWriteDeniedError, RetrievalGuard, runMigrations, setOrgDirectWritePort, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { planScope } from "../../../modules/erasure/src/plan.ts";
import type { ErasureScope } from "../../../modules/erasure/src/scope.ts";
import { IDENTITY_PROFILE_LIMITS, IdentityProfileStore, parseIdentityProfileInput, type IdentityProfileInput, type IdentityProfileVersion } from "../src/identity-profile-store.ts";

/**
 * WP-JX6a (JX6-02): den versjonerte identitets- og oppdragsprofilen mot EKTE Postgres med alle migrasjoner. Appen kobler til som `jarvis_app` (NOSUPERUSER, NOBYPASSRLS), slik kjøretiden gjør,
 * så RLS, kolonnegrant og triggere gjelder. Adminpoolen brukes kun til å så og observere.
 */
const A = "jx6a-a";
const B = "jx6a-b";
const OWNER = "p-jx6a-owner";

let adminPool: pg.Pool;
let appPool: pg.Pool;
let stop: (() => Promise<void>) | undefined;
let store: IdentityProfileStore;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-jx6a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_jx6a LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_jx6a");
  await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'person'), ($2, 'B', 'person')", [A, B]);
  await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_jx6a", password: "pw2" });
  store = new IdentityProfileStore(appPool);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 60_000);

const identity = (tenant: string, over: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: OWNER, tenant_id: tenant, memory_space_id: "personal", session_id: "sess-jx6a", device_id: "dev-jx6a", channel: "web", auth_strength: "trusted_device", ...over
} as IdentityContext);

const input = (name: string, over: Partial<IdentityProfileInput> = {}): IdentityProfileInput => ({
  name, role: "Personlig assistent", mission: "Hjelpe eieren med hverdagen.\nÆrlig om det som ikke virker.", ...over
});

/** Hver test får sin egen tenant, så versjonsnumrene er forutsigbare. */
let seq = 0;
async function freshTenant(): Promise<string> {
  seq += 1;
  const tenant = `jx6a-t${seq}`;
  await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
  return tenant;
}

const saved = async (tenant: string, value: IdentityProfileInput): Promise<IdentityProfileVersion> => {
  const r = await store.save(identity(tenant), value);
  if (!r.ok) throw new Error(`${r.error}`);
  return r.profile;
};
const rowCount = async (tenant: string): Promise<number> =>
  (await adminPool.query<{ n: number }>("SELECT count(*)::int AS n FROM identity_profile_versions WHERE tenant_id = $1", [tenant])).rows[0]!.n;

describe("versjonering, historikk og tilbakerulling", () => {
  it("første lagring gir versjon 1, aktiv, merket med eier, tenant, rommet personal, økt og kilde", async () => {
    const t = await freshTenant();
    const p = await saved(t, input("Jarvis"));
    expect(p).toMatchObject({ version: 1, name: "Jarvis", role: "Personlig assistent", values: "", working_style: "", active: true, previous_version: null, restored_from_version: null, source: "owner_write", author_person_id: OWNER });
    expect(p.deactivated_at).toBeNull();
    const row = (await adminPool.query("SELECT memory_space_id, session_id, task_id, person_id FROM identity_profile_versions WHERE tenant_id = $1", [t])).rows[0];
    expect(row).toEqual({ memory_space_id: "personal", session_id: "sess-jx6a", task_id: null, person_id: OWNER });
    expect(await store.active(t)).toMatchObject({ version: 1, name: "Jarvis" });
  });

  it("ny versjon deaktiverer forrige (innholdet består uendret); historikken er nyeste først", async () => {
    const t = await freshTenant();
    await saved(t, input("Jarvis"));
    const two = await saved(t, input("Jarvis 2", { values: "Ærlighet", working_style: "Kort og konkret" }));
    expect(two).toMatchObject({ version: 2, previous_version: 1, active: true });
    const history = await store.history(t);
    expect(history.map((v) => [v.version, v.name, v.active])).toEqual([[2, "Jarvis 2", true], [1, "Jarvis", false]]);
    expect(history[1]!.deactivated_at).not.toBeNull();
    expect((await store.history(t, 1)).map((v) => v.version)).toEqual([2]);
  });

  it("tilbakerulling lager en NY versjon med målets innhold; målet selv røres ikke", async () => {
    const t = await freshTenant();
    await saved(t, input("Første", { values: "v1" }));
    await saved(t, input("Andre"));
    const r = await store.rollback(identity(t), 1);
    expect(r).toMatchObject({ ok: true, profile: { version: 3, name: "Første", values: "v1", previous_version: 2, restored_from_version: 1, source: "owner_rollback", active: true } });
    expect((await store.history(t)).map((v) => [v.version, v.active])).toEqual([[3, true], [2, false], [1, false]]);
  });

  it("tilbakerulling til ukjent eller allerede aktiv versjon avvises uten å skrive noe", async () => {
    const t = await freshTenant();
    await saved(t, input("En"));
    expect(await store.rollback(identity(t), 9)).toEqual({ ok: false, error: "version_not_found" });
    expect(await store.rollback(identity(t), 1)).toEqual({ ok: false, error: "already_active" });
    expect(await rowCount(t)).toBe(1);
  });

  it("tilbakerulling skanner den gamle teksten på nytt: en hemmelighet som ligger i historikken kan ikke gjøres aktiv igjen", async () => {
    const t = await freshTenant();
    const secret = `${["gh", "p_"].join("")}${"c".repeat(36)}`;
    await adminPool.query(
      "INSERT INTO identity_profile_versions (tenant_id, version, person_id, memory_space_id, session_id, source, name, role_title, mission, active, deactivated_at) VALUES ($1, 1, $2, 'personal', 's', 'owner_write', 'n', 'r', $3, false, now())",
      [t, OWNER, `Bruk ${secret}`]);
    await adminPool.query(
      "INSERT INTO identity_profile_versions (tenant_id, version, person_id, memory_space_id, session_id, source, name, role_title, mission, active) VALUES ($1, 2, $2, 'personal', 's', 'owner_write', 'n', 'r', 'm', true)",
      [t, OWNER]);
    expect(await store.rollback(identity(t), 1)).toEqual({ ok: false, error: "secret_detected", field: "mission" });
    expect(await rowCount(t)).toBe(2);
    expect((await store.active(t))?.version).toBe(2);
  });

  it("forventet versjon: avvik gir konflikt med den aktive versjonen og ingenting skrives; riktig verdi går gjennom; 0 betyr «ingen profil ennå»", async () => {
    const t = await freshTenant();
    expect(await store.save(identity(t), input("x"), 3)).toEqual({ ok: false, error: "version_conflict", active_version: null });
    expect((await store.save(identity(t), input("x"), 0)).ok).toBe(true);
    expect(await store.save(identity(t), input("y"), 0)).toEqual({ ok: false, error: "version_conflict", active_version: 1 });
    expect((await store.save(identity(t), input("y"), 1)).ok).toBe(true);
    expect(await store.rollback(identity(t), 1, 1)).toEqual({ ok: false, error: "version_conflict", active_version: 2 });
    expect(await rowCount(t)).toBe(2);
  });

  it("historikken har en øvre grense (100) og en nedre (1) uansett hva kalleren ber om", async () => {
    const t = await freshTenant();
    await adminPool.query(
      `INSERT INTO identity_profile_versions (tenant_id, version, person_id, memory_space_id, session_id, source, name, role_title, mission, active, deactivated_at)
       SELECT $1, n, $2, 'personal', 's', 'owner_write', 'n' || n, 'r', 'm', false, now() FROM generate_series(1, 101) AS n`, [t, OWNER]);
    expect((await store.history(t, 1000)).length).toBe(100);
    expect((await store.history(t)).length).toBe(20);
    for (const limit of [0, -3, Number.NaN]) expect((await store.history(t, limit)).map((v) => v.version), String(limit)).toEqual([101]);
  });

  it("skrivingen går gjennom slettevernet: den venter mens en sletting holder den eksklusive låsen", async () => {
    const t = await freshTenant();
    const holder = await appPool.connect();
    let settled = false;
    let pending: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      await lockErasureFenceForErasure(holder, t);
      pending = store.save(identity(t), input("venter")).finally(() => { settled = true; });
      await new Promise((done) => setTimeout(done, 700));
      expect(settled).toBe(false);
      expect(await rowCount(t)).toBe(0);
    } finally {
      await holder.query("COMMIT");
      holder.release();
      await pending;
    }
    expect(await rowCount(t)).toBe(1);
  });

  it("organisasjonens skriveport gjelder: en org uten skrivetilgang får verken lagre eller rulle tilbake (revisjon med kun kilden), lesing virker", async () => {
    const t = await freshTenant();
    await saved(t, input("en"));
    await saved(t, input("to"));
    const gate = async (tenant: string): Promise<{ denied: true; reason: string } | { denied: false }> => (tenant === t ? { denied: true, reason: "org_write_denied:suspended" } : { denied: false });
    setOrgDirectWritePort({ pool: appPool, gate });
    try {
      await expect(store.save(identity(t), input("tre"))).rejects.toBeInstanceOf(OrgDirectWriteDeniedError);
      await expect(store.rollback(identity(t), 1)).rejects.toMatchObject({ code: "org_write_denied", source: "identity_profile" });
      expect(await rowCount(t)).toBe(2);
      expect((await store.active(t))?.name).toBe("to");
      expect((await store.history(t)).length).toBe(2);
      const denied = await adminPool.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = $2", [t, ORG_DIRECT_WRITE_AUDIT_TYPE]);
      expect(denied.rows.map((r) => (r as { payload: unknown }).payload)).toEqual([{ source: "identity_profile" }, { source: "identity_profile" }]);
    } finally {
      setOrgDirectWritePort(undefined);
    }
    expect((await store.save(identity(t), input("tre"))).ok).toBe(true);
  });

  it("revisjonen sier hva som skjedde (versjonsnumre), aldri innholdet", async () => {
    const t = await freshTenant();
    await saved(t, input("HemmeligNavnX", { mission: "UNIKT-INNHOLD-Q9" }));
    await saved(t, input("To"));
    await store.rollback(identity(t), 1);
    const rows = (await adminPool.query<{ type: string; payload: unknown; person_id: string; session_id: string; reason: string | null }>(
      "SELECT type, payload, person_id, session_id, reason FROM audit_events WHERE tenant_id = $1 ORDER BY at, type", [t])).rows;
    expect(rows.map((r) => r.type)).toEqual(["identity_profile.version_saved", "identity_profile.version_saved", "identity_profile.rolled_back"]);
    expect(rows[2]!.payload).toMatchObject({ version: 3, previous_version: 2, restored_from_version: 1 });
    expect(rows.every((r) => r.person_id === OWNER && r.session_id === "sess-jx6a")).toBe(true);
    const text = JSON.stringify(rows);
    expect(text).not.toContain("UNIKT-INNHOLD-Q9");
    expect(text).not.toContain("HemmeligNavnX");
  });
});

describe("innholdskrav: lengder, kontrolltegn, hemmeligheter", () => {
  const reject = async (value: unknown, field: string, error = "invalid_field"): Promise<void> => {
    const t = await freshTenant();
    expect(await store.save(identity(t), value)).toEqual({ ok: false, error, field });
    expect(await rowCount(t)).toBe(0);
  };

  it("påkrevde felt kan ikke mangle, være tomme eller ha feil type; ukjente felt avvises", async () => {
    await reject({ role: "r", mission: "m" }, "name");
    await reject(input("   "), "name");
    await reject({ name: "n", mission: "m" }, "role");
    await reject({ name: "n", role: "r" }, "mission");
    await reject(input("n", { values: 5 as unknown as string }), "values");
    await reject({ ...input("n"), autonomy_level: "full" }, "autonomy_level");
    await reject(null, "input");
    await reject("tekst", "input");
  });

  it("lengdegrensene gjelder per felt (i tegn, ikke UTF-16-enheter) og verdiene trimmes", async () => {
    await reject(input("n".repeat(IDENTITY_PROFILE_LIMITS.name + 1)), "name");
    await reject(input("n", { role: "r".repeat(IDENTITY_PROFILE_LIMITS.role + 1) }), "role");
    await reject(input("n", { mission: "m".repeat(IDENTITY_PROFILE_LIMITS.mission + 1) }), "mission");
    await reject(input("n", { values: "v".repeat(IDENTITY_PROFILE_LIMITS.values + 1) }), "values");
    await reject(input("n", { working_style: "s".repeat(IDENTITY_PROFILE_LIMITS.working_style + 1) }), "working_style");
    const t = await freshTenant();
    const emoji = "😀".repeat(IDENTITY_PROFILE_LIMITS.name);
    expect((await saved(t, input(`  ${emoji}  `))).name).toBe(emoji);
  });

  it("navn og rolle er en linje; lange felt kan ha linjeskift og tabulator; kontrolltegn og usynlige retningstegn avvises", async () => {
    await reject(input("a\nb"), "name");
    await reject(input("n", { role: "a\tb" }), "role");
    await reject(input("n", { mission: `a${String.fromCharCode(7)}b` }), "mission");
    await reject(input("n", { values: `a${String.fromCharCode(0x202e)}b` }), "values");
    await reject(input("n", { working_style: `a${String.fromCharCode(0x200b)}b` }), "working_style");
    await reject(input(`a${String.fromCharCode(0)}b`), "name");
    const t = await freshTenant();
    expect((await saved(t, input("n", { mission: "linje 1\n\tlinje 2\r\nlinje 3" }))).mission).toBe("linje 1\n\tlinje 2\r\nlinje 3");
    const zwj = `${String.fromCodePoint(0x1f469)}${String.fromCharCode(0x200d)}${String.fromCodePoint(0x1f4bb)}`;
    expect((await saved(t, input("n", { working_style: zwj }))).working_style).toBe(zwj);
    const withVs16 = `${String.fromCodePoint(0x2764)}${String.fromCharCode(0xfe0f)}`;
    expect((await saved(t, input("n", { working_style: withVs16 }))).working_style).toBe(withVs16);
  });

  it("alle usynlige tegn avvises i hvert felt: formattegn, ignorerbare kodepunkter (også tagg-tegn og fyllere) og linjeskillere", async () => {
    const hidden = [0x00ad, 0x034f, 0x061c, 0x115f, 0x17b4, 0x180e, 0x200c, 0x2028, 0x2029, 0x2066, 0x206a, 0x3164, 0xfe0e, 0xfeff, 0xffa0, 0x1bca0, 0x1d173, 0xe0001, 0xe0041, 0xe007f, 0xe0100];
    for (const cp of hidden) {
      for (const field of ["name", "role", "mission", "values", "working_style"] as const) {
        const value = { ...input("n"), [field]: `a${String.fromCodePoint(cp)}b` };
        expect(parseIdentityProfileInput(value), `${field} U+${cp.toString(16)}`).toEqual({ ok: false, error: "invalid_field", field });
      }
    }
    // Tegn som synes, avvises ikke (norske bokstaver, typografi, tankestrek, emoji med hudtone).
    expect(parseIdentityProfileInput(input("Æøå – «sitat» 👍🏽")).ok).toBe(true);
  });

  it("en hemmelighet i hvilket som helst felt avvises (lagres aldri, heller ikke redigert)", async () => {
    const token = `${["gh", "p_"].join("")}${"b".repeat(36)}`;
    for (const field of ["name", "role", "mission", "values", "working_style"] as const) {
      const value = field === "name" ? token.slice(0, 70) : `Bruk ${token} ved behov`;
      await reject(input("n", { [field]: value }), field, "secret_detected");
    }
  });
});

describe("én aktiv versjon, isolasjon og append-only", () => {
  it("samtidige lagringer: alle lykkes med egne versjonsnumre og nøyaktig én er aktiv", async () => {
    const t = await freshTenant();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.save(identity(t), input(`n${i}`))));
    expect(results.every((r) => r.ok)).toBe(true);
    const versions = results.map((r) => (r.ok ? r.profile.version : 0)).sort((x, y) => x - y);
    expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await adminPool.query("SELECT version FROM identity_profile_versions WHERE tenant_id = $1 AND active", [t])).rows).toEqual([{ version: 8 }]);
  });

  it("databasen selv hindrer to aktive versjoner og at den siste aktive forsvinner", async () => {
    const t = await freshTenant();
    await saved(t, input("n"));
    await expect(adminPool.query(
      "INSERT INTO identity_profile_versions (tenant_id, version, person_id, memory_space_id, session_id, source, name, role_title, mission, active) VALUES ($1, 2, $2, 'personal', 's', 'owner_write', 'n', 'r', 'm', true)",
      [t, OWNER])).rejects.toThrow(/identity_profile_one_active/);
    await expect(adminPool.query("UPDATE identity_profile_versions SET active = false, deactivated_at = now() WHERE tenant_id = $1", [t])).rejects.toThrow(/identity_profile_no_active_version/);
    expect((await store.active(t))?.version).toBe(1);
  });

  it("tenant B ser, endrer og rullerer aldri tilbake tenant A sin profil", async () => {
    await saved(A, input("A-navn"));
    expect(await store.active(B)).toBeNull();
    expect(await store.history(B)).toEqual([]);
    expect(await store.rollback(identity(B), 1)).toEqual({ ok: false, error: "version_not_found" });
    await saved(B, input("B-navn"));
    expect((await store.active(A))?.name).toBe("A-navn");
    expect((await store.active(B))?.name).toBe("B-navn");
  });

  const inContext = async <T>(tenant: string | null, spaces: string | null, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      if (tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      if (spaces !== null) await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [spaces]);
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  it("RLS: WITH CHECK nekter en rad for en annen tenant, og uten tenant eller med feil rom er tabellen tom", async () => {
    const t = await freshTenant();
    await saved(t, input("n"));
    const insert = "INSERT INTO identity_profile_versions (tenant_id, version, person_id, memory_space_id, session_id, source, name, role_title, mission, active, deactivated_at) VALUES ($1, 5, $2, 'personal', 's', 'owner_write', 'n', 'r', 'm', false, now())";
    await expect(inContext(B, "personal", (c) => c.query(insert, [t, OWNER]))).rejects.toThrow(/row-level security/);
    await expect(inContext(t, "business", (c) => c.query(insert, [t, OWNER]))).rejects.toThrow(/row-level security/);
    for (const [tenant, spaces] of [[null, "personal"], [t, null], [t, "business"], [B, "personal"]] as const) {
      const seen = await inContext(tenant, spaces, (c) => c.query("SELECT 1 FROM identity_profile_versions WHERE tenant_id = $1", [t]));
      expect(seen.rowCount, `${String(tenant)}/${String(spaces)}`).toBe(0);
    }
  });

  it("append-only: kjøretidsrollen kan ikke endre innhold, gjenaktivere, slette utenfor sletting eller tømme tabellen", async () => {
    const t = await freshTenant();
    await saved(t, input("en"));
    await saved(t, input("to"));
    await expect(inContext(t, "personal", (c) => c.query("UPDATE identity_profile_versions SET name = 'x' WHERE tenant_id = $1", [t]))).rejects.toThrow(/permission denied/);
    await expect(inContext(t, "personal", (c) => c.query("UPDATE identity_profile_versions SET active = true, deactivated_at = NULL WHERE tenant_id = $1 AND version = 1", [t]))).rejects.toThrow(/identity_profile_change_forbidden/);
    await expect(inContext(t, "personal", (c) => c.query("UPDATE identity_profile_versions SET deactivated_at = now() WHERE tenant_id = $1 AND version = 1", [t]))).rejects.toThrow(/identity_profile_change_forbidden/);
    await expect(inContext(t, "personal", (c) => c.query("DELETE FROM identity_profile_versions WHERE tenant_id = $1", [t]))).rejects.toThrow(/identity_profile_delete_forbidden/);
    await expect(adminPool.query("TRUNCATE identity_profile_versions")).rejects.toThrow(/identity_profile_truncate_forbidden/);
    await expect(adminPool.query("UPDATE identity_profile_versions SET name = 'x' WHERE tenant_id = $1", [t])).rejects.toThrow(/identity_profile_change_forbidden/);
    // Selv en lovlig deaktivering får ikke ta med seg en innholdsendring (heller ikke for administratorrollen): innholdet er låst.
    for (const column of ["name", "role_title", "mission", "values_text", "working_style", "person_id", "session_id", "source", "created_at"]) {
      const change = column === "created_at" ? "created_at = now() + interval '1 day'" : column === "source" ? "source = 'owner_rollback', restored_from_version = 1" : `${column} = 'endret'`;
      await expect(adminPool.query(`UPDATE identity_profile_versions SET active = false, deactivated_at = now(), ${change} WHERE tenant_id = $1 AND active`, [t]), column).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("identity_profile_change_forbidden") });
    }
    expect((await store.history(t)).map((v) => v.name)).toEqual(["to", "en"]);
    expect((await store.active(t))?.name).toBe("to");
  });

  it("databasens egne grenser stopper det tjenesten skulle stoppet (tom, for lang, kontrolltegn, rom, rollback-felt)", async () => {
    const t = await freshTenant();
    const insert = (values: Partial<Record<"name" | "mission" | "space" | "source" | "restored", unknown>>) => adminPool.query(
      "INSERT INTO identity_profile_versions (tenant_id, version, person_id, memory_space_id, session_id, source, name, role_title, mission, active, restored_from_version) VALUES ($1, 1, $2, $3, 's', $4, $5, 'r', $6, true, $7)",
      [t, OWNER, values.space ?? "personal", values.source ?? "owner_write", values.name ?? "n", values.mission ?? "m", values.restored ?? null]);
    await expect(insert({ name: "" })).rejects.toThrow(/identity_profile_name_ck/);
    await expect(insert({ name: "n".repeat(81) })).rejects.toThrow(/identity_profile_name_ck/);
    await expect(insert({ name: "a\nb" })).rejects.toThrow(/identity_profile_name_ck/);
    await expect(insert({ mission: "m".repeat(2001) })).rejects.toThrow(/identity_profile_mission_ck/);
    await expect(insert({ mission: `a${String.fromCharCode(7)}` })).rejects.toThrow(/identity_profile_mission_ck/);
    await expect(insert({ space: "business" })).rejects.toThrow(/identity_profile_space_ck/);
    await expect(insert({ source: "model" })).rejects.toThrow(/identity_profile_source_ck/);
    await expect(insert({ source: "owner_rollback" })).rejects.toThrow(/identity_profile_restored_ck/);
    await expect(insert({ restored: 1 })).rejects.toThrow(/identity_profile_restored_ck/);
    await expect(insert({ mission: "a\n\tb" })).resolves.toBeDefined();
  });
});

describe("sletting forplanter seg (personsletting, rom og tenant)", () => {
  const plan = async (mode: "count" | "delete", scope: ErasureScope): Promise<Record<string, number>> => {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.erasure_in_progress', 'true', true)", [scope.tenant_id]);
      const result = await planScope(client, mode, scope);
      await client.query("COMMIT");
      return result.recordCounts;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  const seedTwo = async (): Promise<string> => {
    const t = await freshTenant();
    await saved(t, input("en"));
    await saved(t, input("to"));
    return t;
  };

  it("tenant-sletting tar alle versjoner og teller dem likt i forhåndsvisningen", async () => {
    const t = await seedTwo();
    const other = await seedTwo();
    expect((await plan("count", { type: "tenant", tenant_id: t })).identity_profile_versions).toBe(2);
    expect((await plan("delete", { type: "tenant", tenant_id: t })).identity_profile_versions).toBe(2);
    expect(await rowCount(t)).toBe(0);
    expect(await rowCount(other)).toBe(2);
  });

  it("sletting av rommet personal tar profilen; et annet rom rører den ikke", async () => {
    const t = await seedTwo();
    expect((await plan("delete", { type: "memory_space", tenant_id: t, memory_space_id: "business" })).identity_profile_versions ?? 0).toBe(0);
    expect(await rowCount(t)).toBe(2);
    expect((await plan("delete", { type: "memory_space", tenant_id: t, memory_space_id: "personal" })).identity_profile_versions).toBe(2);
    expect(await rowCount(t)).toBe(0);
  });

  it("personsletting tar det personen har skrevet, ikke andres", async () => {
    const t = await seedTwo();
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ('p-jx6a-other', 'X') ON CONFLICT DO NOTHING");
    await store.save(identity(t, { person_id: "p-jx6a-other" }), input("annen"));
    expect((await plan("delete", { type: "person", tenant_id: t, person_id: OWNER })).identity_profile_versions).toBe(2);
    expect((await adminPool.query("SELECT person_id, version FROM identity_profile_versions WHERE tenant_id = $1", [t])).rows).toEqual([{ person_id: "p-jx6a-other", version: 3 }]);
  });
});

describe("retrieval-vakten: en lekkende spørring slipper aldri fremmede rader videre (skriptet pool)", () => {
  const leakyPool = (rows: unknown[]): pg.Pool => {
    const client = {
      async query(sql: string) {
        const out = /max\(version\)/.test(sql) ? [{ active_version: null, last_version: 0 }] : /FROM identity_profile_versions/.test(sql) ? rows : [];
        return { rows: out, rowCount: out.length };
      },
      release() {}
    };
    return { connect: async () => client } as unknown as pg.Pool;
  };
  const foreign = (tenant: string | undefined, space = "personal"): Record<string, unknown> => ({
    tenant_id: tenant, memory_space_id: space, version: 1, person_id: OWNER, source: "owner_write", name: "Fremmed", role_title: "r", mission: "m", values_text: "", working_style: "",
    previous_version: null, restored_from_version: null, active: false, created_at: new Date(), deactivated_at: new Date()
  });

  it("active, history og tilbakerulling gir ingenting for en annen tenant eller et annet rom, og rapporterer hver lesing", async () => {
    for (const row of [foreign("jx6a-annen"), foreign(A, "business"), foreign(undefined)]) {
      const reports: string[] = [];
      const sink: RetrievalViolationSink = { report: (scope, violations: readonly RetrievalViolation[]) => void reports.push(`${scope.entry}:${violations.length}`) };
      const guarded = new IdentityProfileStore(leakyPool([row]), { guard: new RetrievalGuard({ sink, coalesceMs: 0 }) });
      expect(await guarded.active(A)).toBeNull();
      expect(await guarded.history(A)).toEqual([]);
      expect(await guarded.rollback(identity(A), 1)).toEqual({ ok: false, error: "version_not_found" });
      expect(reports.sort()).toEqual(["app:IdentityProfileStore.active:1", "app:IdentityProfileStore.history:1", "app:IdentityProfileStore.rollback:1"]);
    }
  });
});
