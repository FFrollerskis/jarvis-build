import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { RecordingVaultSignalSink } from "./support/vault-v2-fakes.ts";
import { SecretRefRegistry, withTenantTransaction } from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b fiksrunde 2 (testhullene T1, T3, T4 fra delta-reviewen; hver ble funnet av en egen mutant som overlevde):
 *  - T1: `requireRotationFor` har et miljofilter (nodbremsen for ETT miljo): et ref i et ANNET miljo enn filteret skal ikke endres (mutant D43: filteret ignorert).
 *  - T3: databasevakten avviser en fullfort rotasjon med en baseline mer enn 5 minutter frem (`secret_ref_rotation_in_future`); grensen er festet pa 5 min 1 s (avvist) og 4 min 59 s (godtatt), ikke bare +1 t (mutant D34: 5 -> 55 minutter).
 *  - T4: den nedre grensen 1970-01-01 00:00:00+00 er EKSAKT: nullpunktet godtas og ett mikrosekund for avvises, for `last_used_at` (mutant D23: `<` -> `<=`) og for `last_rotated_at` ved registrering, fullfort rotasjon fra en ukjent baseline og reparasjon.
 * Rod-forst: testene er skrevet mot mutantene (de overlevde 4f85b620, og er drept av disse). Alle id-er er sammensatt; ingen verdier som ligner hemmeligheter.
 */
const DAY = 86_400_000;
const A = "tenant-fix2-guards";
const OWNER = "person:owner-1";
const SYSTEM = "system:vault_cli";
const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";
const EPOCH = "timestamptz '1970-01-01 00:00:00+00'";
const BEFORE_EPOCH = "timestamptz '1969-12-31 23:59:59.999999+00'";
let db: Mc3Db;
let registry: SecretRefRegistry;
let seq = 0;

const rowInput = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  seq += 1;
  return {
    tenant_id: A, environment: "prod", purpose: "payments", connector_id: null, credential_ref: `GUARD_REF_${seq}`, vault_locator: `orgs/${A}/prod/GUARD_KEY_${seq}`, risk_class: "D", allowed_job_classes: ["interactive", "background_job"],
    last_rotated_at: new Date(Date.now() - 20 * DAY).toISOString(), ...over
  };
};
const mk = async (over: Record<string, unknown> = {}): Promise<{ id: string }> => ({ id: (await registry.register(rowInput(over), OWNER)).secret_ref_id });
const idOf = (n: number): string => `sref_${"a".repeat(23)}${ALPHA[(n >> 10) & 31]}${ALPHA[(n >> 5) & 31]}${ALPHA[n & 31]}`;

const sqlState = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "NO_ERROR";
  } catch (e) {
    return `${(e as { code?: string }).code ?? "?"}:${(e as Error).message}`;
  }
};
const asRuntime = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(db.app, A, fn);
/** En admin-transaksjon (tenant-kontekst satt) som alltid enten committes eller rulles tilbake; returnerer ACCEPT eller `kode:melding`. */
async function adminTxn(steps: (c: pg.PoolClient) => Promise<void>): Promise<string> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [A]);
    await steps(client);
    await client.query("COMMIT");
    return "ACCEPT";
  } catch (e) {
    await client.query("ROLLBACK");
    return `${(e as { code?: string }).code ?? "?"}:${(e as Error).message}`;
  } finally {
    client.release();
  }
}
/** Utenom vaktene (superbruker + `replica`): slik oppstar en forgiftet rad. */
async function poison(id: string, set: string): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`UPDATE secret_refs SET ${set} WHERE secret_ref_id = $1`, [id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
/** Fullforer en rotasjon i SQL (status rotating -> active med en ny baseline) med hendelsen i samme transaksjon (den utsatte vakten krever den). */
const complete = (id: string, rotatedExpr: string): Promise<string> =>
  adminTxn(async (c) => {
    await c.query(`UPDATE secret_refs SET status = 'active', last_rotated_at = ${rotatedExpr} WHERE secret_ref_id = $1`, [id]);
    await c.query(
      "INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1, $2, $3, 'rotation_completed', 'rotating', 'active', 'rotation_done', $4)", [`ev-fix2-${id.slice(-6)}-${seq++}`, A, id, SYSTEM]
    );
  });
/** Reparasjon av en forgiftet baseline: en vanlig UPDATE av last_rotated_at som admin (ingen statusendring, ingen hendelse). */
const repair = (id: string, rotatedExpr: string): Promise<string> => adminTxn(async (c) => void (await c.query(`UPDATE secret_refs SET last_rotated_at = ${rotatedExpr} WHERE secret_ref_id = $1`, [id])));
/** Registrering i ren SQL (innsettingsvakten) med hendelsen i samme transaksjon. */
let inserted = 0;
const insertRef = (rotatedExpr: string): Promise<string> => {
  inserted += 1;
  const id = idOf(inserted);
  return adminTxn(async (c) => {
    await c.query(
      `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
       VALUES ($1, $2, 'prod', 'payments', $3, $4, 'D', 30, ARRAY['interactive'], $5, ${rotatedExpr})`, [id, A, `GUARD_INS_${inserted}`, `orgs/${A}/prod/GUARD_INS_${inserted}`, SYSTEM]
    );
    await c.query(
      "INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1, $2, $3, 'registered', NULL, 'active', 'registered', $4)", [`ev-ins-${inserted}`, A, id, SYSTEM]
    );
  });
};

beforeAll(async () => {
  db = await startMc3Db("mc5b-fix2-guards");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Guards', 'business')", [A]);
  registry = new SecretRefRegistry(db.admin, { signals: new RecordingVaultSignalSink() });
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("T1: requireRotationFor har et miljofilter (nodbremsen for ett miljo rorer ikke de andre)", () => {
  it("environment=prod endrer kun prod-refs, environment=staging kun staging-refs, ukjent miljo ingen; uten filter alle", async () => {
    const t = "tenant-fix2-env";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Env', 'business')", [t]);
    const reg = new SecretRefRegistry(db.admin);
    const make = async (environment: string, name: string): Promise<string> => (await reg.register({ ...rowInput({ tenant_id: t }), environment, credential_ref: name, vault_locator: `orgs/${t}/${environment}/${name}` }, OWNER)).secret_ref_id;
    const prod = await make("prod", "ENV_PROD");
    const staging = await make("staging", "ENV_STAGING");
    const dev = await make("dev", "ENV_DEV");
    const status = async (id: string): Promise<string | undefined> => (await reg.get(t, id))?.status;
    expect(await reg.requireRotationFor({ tenant_id: t, trigger: "leak", environment: "recovery" }, SYSTEM)).toEqual({ matched: 0, changed: 0, skipped: 0, failed: 0 });
    expect([await status(prod), await status(staging), await status(dev)]).toEqual(["active", "active", "active"]);
    expect(await reg.requireRotationFor({ tenant_id: t, trigger: "leak", environment: "prod" }, SYSTEM)).toEqual({ matched: 1, changed: 1, skipped: 0, failed: 0 });
    expect([await status(prod), await status(staging), await status(dev)]).toEqual(["rotation_required", "active", "active"]);
    expect(await reg.requireRotationFor({ tenant_id: t, trigger: "leak", environment: "staging" }, SYSTEM)).toEqual({ matched: 1, changed: 1, skipped: 0, failed: 0 });
    expect([await status(prod), await status(staging), await status(dev)]).toEqual(["rotation_required", "rotation_required", "active"]);
    // uten filter: resten (dev); de som allerede er rotation_required er ikke lenger levende kandidater
    expect(await reg.requireRotationFor({ tenant_id: t, trigger: "leak" }, SYSTEM)).toEqual({ matched: 1, changed: 1, skipped: 0, failed: 0 });
    expect(await status(dev)).toBe("rotation_required");
  });

  it("miljofilteret kombineres med connector og statisk ref (alle filtre gjelder samtidig)", async () => {
    const t = "tenant-fix2-env2";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Env2', 'business')", [t]);
    const reg = new SecretRefRegistry(db.admin);
    const make = async (environment: string, name: string, connector: string | null): Promise<string> =>
      (await reg.register({ ...rowInput({ tenant_id: t }), environment, connector_id: connector, credential_ref: name, vault_locator: `orgs/${t}/${environment}/${name}` }, OWNER)).secret_ref_id;
    const prodSame = await make("prod", "COMBO_PROD", "conn_combo");
    const stagingSame = await make("staging", "COMBO_STAGING", "conn_combo");
    const prodOther = await make("prod", "COMBO_OTHER", "conn_other");
    const res = await reg.requireRotationFor({ tenant_id: t, trigger: "offboarding", environment: "prod", connector_id: "conn_combo" }, SYSTEM);
    expect(res).toEqual({ matched: 1, changed: 1, skipped: 0, failed: 0 });
    expect((await reg.get(t, prodSame))?.status).toBe("rotation_required");
    expect((await reg.get(t, stagingSame))?.status).toBe("active");
    expect((await reg.get(t, prodOther))?.status).toBe("active");
  });
});

describe("T3: en fullfort rotasjon med en baseline mer enn 5 minutter frem avvises av databasevakten (grensen er 5 minutter, ikke 55)", () => {
  it("+1 time, +5 min 1 s avvises (secret_ref_rotation_in_future), +4 min 59 s godtas (klokkeskjev); refet blir stående rotating etter et avslag", async () => {
    const { id } = await mk();
    await registry.startRotation(A, id, SYSTEM);
    expect(await complete(id, "clock_timestamp() + interval '1 hour'")).toMatch(/^23514:secret_ref_rotation_in_future/);
    expect(await complete(id, "clock_timestamp() + interval '10 minutes'")).toMatch(/^23514:secret_ref_rotation_in_future/);
    expect(await complete(id, "clock_timestamp() + interval '5 minutes 1 second'")).toMatch(/^23514:secret_ref_rotation_in_future/);
    expect((await registry.get(A, id))?.status).toBe("rotating");
    expect(await complete(id, "clock_timestamp() + interval '4 minutes 59 seconds'")).toBe("ACCEPT");
    expect((await registry.get(A, id))?.status).toBe("active");
  });

  it("samme 5-minuttersgrense ved registrering og ved reparasjon av en forgiftet baseline (+5 min 1 s avvist, +4 min 59 s godtatt)", async () => {
    expect(await insertRef("clock_timestamp() + interval '5 minutes 1 second'")).toMatch(/^23514:secret_ref_rotation_invalid/);
    expect(await insertRef("clock_timestamp() + interval '4 minutes 59 seconds'")).toBe("ACCEPT");
    const { id } = await mk();
    await poison(id, "last_rotated_at = 'infinity'");
    expect(await repair(id, "clock_timestamp() + interval '5 minutes 1 second'")).toMatch(/^23514:secret_ref_rotation_invalid/);
    expect(await repair(id, "clock_timestamp() + interval '4 minutes 59 seconds'")).toBe("ACCEPT");
  });
});

describe("T4: den nedre grensen 1970-01-01 00:00:00+00 er eksakt (nullpunktet godtas, ett mikrosekund for avvises)", () => {
  it("last_used_at (runtime-rollen): nullpunktet godtas, 1969-12-31 23:59:59.999999 avvises (secret_ref_use_invalid)", async () => {
    const before = await mk();
    const exact = await mk();
    expect(await sqlState(asRuntime((c) => c.query(`UPDATE secret_refs SET last_used_at = ${BEFORE_EPOCH} WHERE secret_ref_id = $1`, [before.id])))).toMatch(/^23514:secret_ref_use_invalid/);
    expect(await sqlState(asRuntime((c) => c.query(`UPDATE secret_refs SET last_used_at = ${EPOCH} WHERE secret_ref_id = $1`, [exact.id])))).toBe("NO_ERROR");
    expect((await db.admin.query("SELECT last_used_at FROM secret_refs WHERE secret_ref_id = $1", [before.id])).rows[0].last_used_at).toBeNull();
    expect(((await db.admin.query("SELECT last_used_at FROM secret_refs WHERE secret_ref_id = $1", [exact.id])).rows[0].last_used_at as Date).getTime()).toBe(0);
  });

  it("last_rotated_at ved registrering (innsettingsvakten): nullpunktet godtas, ett mikrosekund for avvises", async () => {
    expect(await insertRef(BEFORE_EPOCH)).toMatch(/^23514:secret_ref_rotation_invalid/);
    expect(await insertRef(EPOCH)).toBe("ACCEPT");
  });

  it("last_rotated_at ved fullfort rotasjon fra en UKJENT baseline (NULL): nullpunktet godtas, ett mikrosekund for avvises", async () => {
    const { id } = await mk({ last_rotated_at: null });
    await registry.startRotation(A, id, SYSTEM);
    expect(await complete(id, BEFORE_EPOCH)).toMatch(/^23514:secret_ref_rotation_invalid/);
    expect(await complete(id, EPOCH)).toBe("ACCEPT");
    expect(((await db.admin.query("SELECT last_rotated_at FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].last_rotated_at as Date).getTime()).toBe(0);
  });

  it("last_rotated_at ved reparasjon av en forgiftet baseline: nullpunktet godtas, ett mikrosekund for avvises, og NULL (ukjent) godtas alltid", async () => {
    const a = await mk();
    await poison(a.id, "last_rotated_at = '-infinity'");
    expect(await repair(a.id, BEFORE_EPOCH)).toMatch(/^23514:secret_ref_rotation_invalid/);
    expect(await repair(a.id, EPOCH)).toBe("ACCEPT");
    const b = await mk();
    await poison(b.id, "last_rotated_at = 'infinity'");
    expect(await repair(b.id, "NULL")).toBe("ACCEPT");
  });
});
