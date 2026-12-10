import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { FakeOrgVaultReader, InMemoryMachineIdentityProvider, MemoryVaultAuditSink, RecordingVaultSignalSink } from "./support/vault-v2-fakes.ts";
import {
  OrgSecretResolver, PgCredentialAgeSource, PgSecretRefReader, SecretRefRegistry, withTenantTransaction, type SecretRefInvalidReport
} from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b fiksrunde 1 (A-M1, A-L2): en forgiftet tid (`infinity`, `-infinity`, aar 290000, mer enn 5 minutter frem) i `last_used_at`/`last_rotated_at` skal (1) avvises av databasevaktene (23514), (2) aldri felle lagene over hvis den likevel finnes
 * (en rad satt utenom vaktene), (3) kunne repareres av admin, og (4) `ENABLE ALWAYS` pa de fire no-mutate-triggerne gjelder ogsa under `session_replication_role = replica`. Rod-forst: testene feiler mot 4581553a (vaktene tillot `infinity` i `last_used_at`; en forgiftet
 * rad felte hele `list`/nodbremsen). Alle id-er er sammensatt; ingen verdier som ligner hemmeligheter.
 */
const DAY = 86_400_000;
const A = "tenant-poison";
const OWNER = "person:owner-1";
const SYSTEM = "system:vault_cli";
let db: Mc3Db;
let seq = 0;
const reports: SecretRefInvalidReport[] = [];
let registry: SecretRefRegistry;
let reader: PgSecretRefReader;

const rowInput = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  seq += 1;
  return {
    tenant_id: A, environment: "prod", purpose: "payments", connector_id: null, credential_ref: `POISON_REF_${seq}`, vault_locator: `orgs/${A}/prod/POISON_KEY_${seq}`, risk_class: "D", allowed_job_classes: ["interactive", "background_job"],
    last_rotated_at: new Date(Date.now() - 3 * DAY).toISOString(), ...over
  };
};
const mk = async (over: Record<string, unknown> = {}): Promise<{ id: string; name: string }> => {
  const input = rowInput(over);
  const row = await registry.register(input, OWNER);
  return { id: row.secret_ref_id, name: input["credential_ref"] as string };
};

/** Setter en kolonne utenom vaktene (superbruker + `replica`: vanlige triggere hoppes over): slik oppstar en forgiftet rad (restore, manuell endring, en tidligere feil). */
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

const sqlState = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "NO_ERROR";
  } catch (e) {
    return `${(e as { code?: string }).code ?? "?"}:${(e as Error).message}`;
  }
};
const asRuntime = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(db.app, A, fn);

beforeAll(async () => {
  db = await startMc3Db("mc5b-fix1-poison");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Poison', 'business')", [A]);
  registry = new SecretRefRegistry(db.admin, { signals: new RecordingVaultSignalSink(), onInvalid: (r) => reports.push(r) });
  reader = new PgSecretRefReader(db.app, { onInvalid: (r) => reports.push(r) });
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A-M1 databasevaktene: last_used_at og last_rotated_at er endelige og begrenset (23514)", () => {
  it.each([
    ["infinity", "'infinity'"], ["-infinity", "'-infinity'"], ["aar 290000", "'290000-01-01 00:00:00+00'"], ["10 minutter frem", "clock_timestamp() + interval '10 minutes'"], ["foer 1970", "'1969-12-31 00:00:00+00'"]
  ])("runtime-rollen kan ikke sette last_used_at til %s", async (_name, expr) => {
    const { id } = await mk();
    const result = await sqlState(asRuntime((c) => c.query(`UPDATE secret_refs SET last_used_at = ${expr} WHERE secret_ref_id = $1`, [id])));
    expect(result).toMatch(/^23514:secret_ref_use_invalid/);
    expect((await db.admin.query("SELECT last_used_at FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].last_used_at).toBeNull();
  });

  it("grensen er 5 minutter: 4 minutter frem er ok (klokkeskjev), 5 minutter og 30 sekunder er det ikke, og et vanlig bruksskriv fungerer fortsatt (touchUse)", async () => {
    const { id } = await mk();
    expect(await sqlState(asRuntime((c) => c.query("UPDATE secret_refs SET last_used_at = clock_timestamp() + interval '5 minutes 30 seconds' WHERE secret_ref_id = $1", [id])))).toMatch(/^23514:secret_ref_use_invalid/);
    expect(await sqlState(asRuntime((c) => c.query("UPDATE secret_refs SET last_used_at = clock_timestamp() + interval '4 minutes' WHERE secret_ref_id = $1", [id])))).toBe("NO_ERROR");
    const fresh = await mk();
    expect(await reader.touchUse(A, fresh.id, 0)).toBe(true);
    expect((await db.admin.query("SELECT last_used_at FROM secret_refs WHERE secret_ref_id = $1", [fresh.id])).rows[0].last_used_at).toBeInstanceOf(Date);
  });

  it.each([
    ["infinity", "'infinity'"], ["-infinity", "'-infinity'"], ["foer 1970", "'1969-12-31 00:00:00+00'"], ["10 minutter frem", "clock_timestamp() + interval '10 minutes'"], ["aar 290000", "'290000-01-01 00:00:00+00'"]
  ])("en registrering med last_rotated_at = %s avvises (secret_ref_rotation_invalid)", async (_name, expr) => {
    const input = rowInput();
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      const result = await sqlState(client.query(
        `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
         VALUES ('sref_${"a".repeat(25)}b', $1, 'prod', 'payments', 'POISON_INS', 'orgs/${A}/prod/POISON_INS', 'D', 30, ARRAY['interactive'], 'system:vault_cli', ${expr})`, [input["tenant_id"]]
      ));
      expect(result).toMatch(/^23514:secret_ref_rotation_invalid/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("en ferdig rotasjon med en uendelig eller for tidlig baseline avvises; en vanlig ny baseline virker", async () => {
    const { id } = await mk({ last_rotated_at: new Date(Date.now() - 40 * DAY).toISOString() });
    await registry.markRotationRequired(A, id, "leak", SYSTEM);
    for (const bad of ["infinity", "-infinity", "1969-12-31T00:00:00Z"]) {
      const code = await sqlState((async () => {
        const client = await db.admin.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [A]);
          await client.query("UPDATE secret_refs SET status = 'active', last_rotated_at = $1::timestamptz WHERE secret_ref_id = $2", [bad, id]);
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      })());
      expect(code, bad).toMatch(/^23514:secret_ref_rotation_(invalid|goes_backwards)/);
    }
    expect((await registry.completeRotation(A, id, new Date(), SYSTEM)).row.status).toBe("active");
  });

  it("status_changed_at er databasens: kan ikke settes alene, og et statusskifte overstyrer en oppgitt verdi", async () => {
    const { id } = await mk();
    const alone = await sqlState((async () => {
      const client = await db.admin.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE secret_refs SET status_changed_at = '2000-01-01T00:00:00Z' WHERE secret_ref_id = $1", [id]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    })());
    expect(alone).toMatch(/^23514:secret_ref_status_time_is_db_owned/);
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE secret_refs SET status = 'revoked', status_changed_at = '2000-01-01T00:00:00Z' WHERE secret_ref_id = $1", [id]);
      await client.query(
        "INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1, $2, $3, 'revoked', 'active', 'revoked', 'leak', 'system:vault_cli')", [`ev-poison-${seq}`, A, id]
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const after = (await db.admin.query("SELECT status_changed_at FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].status_changed_at as Date;
    expect(Math.abs(after.getTime() - Date.now())).toBeLessThan(60_000);
  });
});

describe("A-M1 en forgiftet rad felte ikke hele tenanten (registeret, lesing, EV-17, resolver)", () => {
  it("lesing: en uendelig/for fjern tid er `null` (ukjent) og meldes; raden er fortsatt med (aldri et kast)", async () => {
    const used = await mk();
    const rotated = await mk();
    await poison(used.id, "last_used_at = 'infinity'");
    await poison(rotated.id, "last_rotated_at = '-infinity'");
    reports.length = 0;
    const u = await reader.findById(A, used.id);
    expect(u?.last_used_at).toBeNull();
    expect(reports).toContainEqual({ secret_ref_id: used.id, kind: "time_invalid", columns: ["last_used_at"] });
    const r = await reader.findByCredentialRef(A, "prod", rotated.name);
    expect(r?.last_rotated_at).toBeNull();
    expect(reports).toContainEqual({ secret_ref_id: rotated.id, kind: "time_invalid", columns: ["last_rotated_at"] });
    // aar 290000 (gyldig i Postgres, uleselig for klienten): samme behandling
    const far = await mk();
    await poison(far.id, "last_used_at = '290000-01-01 00:00:00+00'");
    expect((await reader.findById(A, far.id))?.last_used_at).toBeNull();
    // en rad UTEN meldingsmottaker gir fortsatt ingen feil
    expect((await new PgSecretRefReader(db.app).findById(A, far.id))?.secret_ref_id).toBe(far.id);
  });

  it("list/assessments/sweepOverdue/nodbremsen (requireRotationFor --all) isolerer en ugyldig rad i stedet for aa feile for hele tenanten", async () => {
    const t = "tenant-poison-isolate";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Isolate', 'business')", [t]);
    const reg = new SecretRefRegistry(db.admin, { onInvalid: (r) => reports.push(r) });
    const make = async (name: string): Promise<string> => (await reg.register({ ...rowInput({ tenant_id: t }), credential_ref: name, vault_locator: `orgs/${t}/prod/${name}` }, OWNER)).secret_ref_id;
    const good1 = await make("ISO_GOOD_1");
    const good2 = await make("ISO_GOOD_2");
    const badTime = await make("ISO_BAD_TIME");
    const badRow = await make("ISO_BAD_ROW");
    await poison(badTime, "last_used_at = 'infinity', last_rotated_at = '-infinity'");
    await poison(badRow, "created_at = 'infinity'"); // en NOT NULL-kolonne som ikke kan tolkes: raden kan ikke brukes, men isoleres
    reports.length = 0;
    const listed = await reg.list(t);
    expect(listed.map((r) => r.secret_ref_id).sort()).toEqual([good1, good2, badTime].sort());
    expect(listed.find((r) => r.secret_ref_id === badTime)).toMatchObject({ last_used_at: null, last_rotated_at: null });
    expect(reports).toContainEqual({ secret_ref_id: badRow, kind: "row_invalid", columns: [] });
    expect(reports).toContainEqual({ secret_ref_id: badTime, kind: "time_invalid", columns: ["last_rotated_at", "last_used_at"] });
    // vurderingene: baselinen er ukjent, sa raden er `stale` (verste antakelse, aldri `ok`)
    const assessed = new Map((await reg.assessments(t)).map((a) => [a.ref.secret_ref_id, a.rotation.status]));
    expect(assessed.get(badTime)).toBe("stale");
    expect(assessed.get(good1)).toBe("ok");
    expect(assessed.has(badRow)).toBe(false);
    // sveipet melder den ukjente raden og feiler ikke
    const swept = await reg.sweepOverdue(t);
    expect(swept.assessed).toBe(3);
    expect(swept.reported).toBe(1);
    // nodbremsen: HELE tenanten faar rotation_required selv om en rad er forgiftet; den uleselige raden hoppes over uten aa stoppe resten
    const brake = await reg.requireRotationFor({ tenant_id: t, trigger: "leak" }, SYSTEM);
    expect(brake).toEqual({ matched: 3, changed: 3, skipped: 0, failed: 0 });
    for (const id of [good1, good2, badTime]) expect((await reg.get(t, id))?.status).toBe("rotation_required");
  });

  it("EV-17-kilden (PgCredentialAgeSource) maaler en rad med ugyldig tid som `stale` (ukjent alder) og melder den; en annen rad paavirkes ikke", async () => {
    const t = "tenant-poison-ev17";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Ev17', 'business')", [t]);
    const reg = new SecretRefRegistry(db.admin);
    const fresh = await reg.register({ ...rowInput({ tenant_id: t }), connector_id: null, credential_ref: "EV17_FRESH", vault_locator: `orgs/${t}/prod/EV17_FRESH` }, OWNER);
    const bad = await reg.register({ ...rowInput({ tenant_id: t }), connector_id: null, credential_ref: "EV17_BAD", vault_locator: `orgs/${t}/prod/EV17_BAD` }, OWNER);
    await poison(bad.secret_ref_id, "last_rotated_at = 'infinity'");
    const seen: SecretRefInvalidReport[] = [];
    const source = new PgCredentialAgeSource(db.app, { environment: "prod", onInvalid: (r) => seen.push(r) });
    const out = await source.measure({
      tenant_id: t, now: new Date(), subjects: [
        { ref: "ok-conn", connector_id: "ok-conn", credential_refs: ["EV17_FRESH"] }, { ref: "bad-conn", connector_id: "bad-conn", credential_refs: ["EV17_BAD"] }
      ]
    });
    expect(out.get("ok-conn")?.status).toBe("ok");
    expect(out.get("bad-conn")?.status).toBe("stale");
    expect(out.get("bad-conn")?.age_days).toBeNull();
    expect(seen).toContainEqual({ secret_ref_id: bad.secret_ref_id, kind: "time_invalid", columns: ["last_rotated_at"] });
    expect(fresh.secret_ref_id).not.toBe(bad.secret_ref_id);
  });

  it("resolveren (enforce, ekte registerlesing): et ref med forgiftet last_used_at loeses fortsatt, og -infinity repareres av neste bruksskriv; infinity blir staaende (aldri et kast)", async () => {
    const t = "tenant-poison-resolver";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Resolver', 'business')", [t]);
    const reg = new SecretRefRegistry(db.admin);
    const mkRef = async (name: string): Promise<string> => (await reg.register({ ...rowInput({ tenant_id: t, allowed_job_classes: ["interactive"] }), credential_ref: name, vault_locator: `orgs/${t}/prod/${name}` }, OWNER)).secret_ref_id;
    const negative = await mkRef("RES_NEG");
    const positive = await mkRef("RES_POS");
    await poison(negative, "last_used_at = '-infinity'");
    await poison(positive, "last_used_at = 'infinity'");
    const vault = new FakeOrgVaultReader("prod");
    const fixture = ["fx", String(Date.now())].join("-");
    vault.set(`orgs/${t}/prod/RES_NEG`, fixture);
    vault.set(`orgs/${t}/prod/RES_POS`, fixture);
    const resolver = new OrgSecretResolver({
      mode: "enforce", environment: "prod", defaultJobClass: "interactive", registry: new PgSecretRefReader(db.app), audit: new MemoryVaultAuditSink(), signals: new RecordingVaultSignalSink(), identity: new InMemoryMachineIdentityProvider(), vault, useIntervalMs: 0
    });
    const request = (name: string) => ({ credentialRef: name, identity: { tenant_id: t, person_id: "person-1" } });
    expect((await resolver.resolve(request("RES_NEG"))).kind).toBe("value");
    expect((await resolver.resolve(request("RES_POS"))).kind).toBe("value");
    // node-pg gir `Infinity` (et tall, ikke en Date) for en uendelig tid
    const after = (id: string) => db.admin.query("SELECT last_used_at FROM secret_refs WHERE secret_ref_id = $1", [id]).then((r) => r.rows[0].last_used_at as unknown);
    expect(await after(negative)).toBeInstanceOf(Date); // reparert av bruksskrivet
    expect(await after(positive)).toBe(Number.POSITIVE_INFINITY); // en uendelig tid slaar ikke `<=` an: staar (admin reparerer), uten feil
  });

  it("meldingsmottakeren: gyldige rader gir ingen melding, og en mottaker som kaster velter aldri lesingen", async () => {
    const good = await mk();
    const seen: SecretRefInvalidReport[] = [];
    const quiet = new PgSecretRefReader(db.app, { onInvalid: (r) => seen.push(r) });
    expect((await quiet.findById(A, good.id))?.secret_ref_id).toBe(good.id);
    expect(seen).toEqual([]); // ingen melding for en gyldig rad (aldri en tom `time_invalid`)
    const bad = await mk();
    await poison(bad.id, "last_used_at = 'infinity'");
    const throwing = new PgSecretRefReader(db.app, { onInvalid: () => { throw new Error("mottaker nede"); } });
    expect((await throwing.findById(A, bad.id))?.last_used_at).toBeNull();
    const throwingRegistry = new SecretRefRegistry(db.admin, { onInvalid: () => { throw new Error("mottaker nede"); } });
    expect((await throwingRegistry.get(A, bad.id))?.last_used_at).toBeNull();
    expect((await throwingRegistry.list(A)).some((r) => r.secret_ref_id === bad.id)).toBe(true);
  });

  it("en ferdig rotasjon paa et ref med UKJENT baseline avvises med rotated_at_invalid for en dato foer 1970 (databasevakten, ikke bare klientkontrollen)", async () => {
    const { id } = await mk({ last_rotated_at: null });
    await registry.markRotationRequired(A, id, "leak", SYSTEM);
    const err = await registry.completeRotation(A, id, new Date("1969-12-31T00:00:00Z"), SYSTEM).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("rotated_at_invalid");
    expect((await registry.get(A, id))?.status).toBe("rotation_required");
    expect((await registry.completeRotation(A, id, new Date(), SYSTEM)).row.status).toBe("active");
  });

  it("en tilbakekalling (revoke) av en forgiftet rad virker", async () => {
    const { id } = await mk();
    await poison(id, "last_used_at = 'infinity', last_rotated_at = 'infinity'");
    expect((await registry.revoke(A, id, "leak", SYSTEM)).row.status).toBe("revoked");
  });
});

describe("A-M1 reparasjon (admin): en forgiftet tid kan rettes til NULL eller en gyldig tid, aldri til en ny ugyldig verdi", () => {
  const admin = (set: string, id: string): Promise<unknown> => db.admin.query(`UPDATE secret_refs SET ${set} WHERE secret_ref_id = $1`, [id]);
  it("last_used_at: til NULL eller en gyldig tid er ok; til en annen ugyldig verdi avvises", async () => {
    const a = await mk();
    await poison(a.id, "last_used_at = 'infinity'");
    expect(await sqlState(admin("last_used_at = '-infinity'", a.id))).toMatch(/^23514:secret_ref_use_invalid/);
    expect(await sqlState(admin("last_used_at = NULL", a.id))).toBe("NO_ERROR");
    const b = await mk();
    await poison(b.id, "last_used_at = '290000-01-01 00:00:00+00'");
    expect(await sqlState(admin("last_used_at = clock_timestamp()", b.id))).toBe("NO_ERROR");
    expect((await db.admin.query("SELECT last_used_at FROM secret_refs WHERE secret_ref_id = $1", [b.id])).rows[0].last_used_at).toBeInstanceOf(Date);
  });
  it("last_rotated_at: reparasjon til NULL eller en gyldig tid er ok (ogsaa for et tilbakekalt ref); til en ny ugyldig verdi avvises", async () => {
    const a = await mk();
    await poison(a.id, "last_rotated_at = 'infinity'");
    expect(await sqlState(admin("last_rotated_at = '-infinity'", a.id))).toMatch(/^23514:secret_ref_rotation_invalid/);
    expect(await sqlState(admin("last_rotated_at = clock_timestamp() - interval '2 days'", a.id))).toBe("NO_ERROR");
    const dead = await mk();
    await poison(dead.id, "last_rotated_at = '-infinity'");
    await registry.revoke(A, dead.id, "leak", SYSTEM);
    expect(await sqlState(admin("last_rotated_at = NULL", dead.id))).toBe("NO_ERROR");
  });
  it("en GYLDIG bruksmarkering kan aldri slettes eller settes tilbake (monoton), og en gyldig baseline kan ikke endres utenom en fullfoert rotasjon", async () => {
    const { id } = await mk();
    await asRuntime((c) => c.query("UPDATE secret_refs SET last_used_at = clock_timestamp() WHERE secret_ref_id = $1", [id]));
    expect(await sqlState(admin("last_used_at = NULL", id))).toMatch(/^23514:secret_ref_use_goes_backwards/);
    expect(await sqlState(admin("last_used_at = clock_timestamp() - interval '1 day'", id))).toMatch(/^23514:secret_ref_use_goes_backwards/);
    expect(await sqlState(admin("last_rotated_at = clock_timestamp() - interval '1 day'", id))).toMatch(/^23514:secret_ref_rotation_baseline_only_on_completion/);
  });
});

describe("testhull S03, S04 og S39 (databasens CHECK-grenser og update-vaktens ikke-admin-gren)", () => {
  const insertRaw = async (over: { purpose?: string; credentialRef?: string | null }): Promise<string> => {
    seq += 1;
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      const result = await sqlState(client.query(
        `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
         VALUES ($1, $2, 'prod', $3, $4, $5, 'D', 30, ARRAY['interactive'], 'system:vault_cli', now())`,
        [`sref_${"b".repeat(24)}${"abcdefghijklmnopqrstuvwxyz"[seq % 26]}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(seq / 26) % 26]}`, A, over.purpose ?? "payments", over.credentialRef ?? null, `orgs/${A}/prod/RAW_${seq}`]
      ));
      return result;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };

  it("S03: purpose er 2-40 tegn (a-z0-9_, starter med bokstav): 40 er ok, 41 og 1 avvises av CHECK", async () => {
    expect(await insertRaw({ purpose: `a${"b".repeat(39)}` })).toBe("NO_ERROR"); // 40 tegn (hendelseskravet er utsatt til commit, og transaksjonen rulles tilbake)
    expect(await insertRaw({ purpose: "ab" })).toBe("NO_ERROR");
    for (const bad of [`a${"b".repeat(40)}`, "a", "A_b", "1ab"]) expect(await insertRaw({ purpose: bad }), bad).toMatch(/^23514:.*violates check constraint/);
  });

  it("S04: credential_ref er 3-81 tegn (A-Z0-9_, starter med bokstav): 81 er ok, 82 og 2 avvises av CHECK", async () => {
    expect(await insertRaw({ credentialRef: `A${"B".repeat(80)}` })).toBe("NO_ERROR");
    expect(await insertRaw({ credentialRef: "ABC" })).toBe("NO_ERROR");
    for (const bad of [`A${"B".repeat(81)}`, "AB", "aBC", "1BC"]) expect(await insertRaw({ credentialRef: bad }), bad).toMatch(/^23514:.*violates check constraint/);
  });

  it("S39: en rolle som har fatt UPDATE(status) (og baseline/status-tid) men ikke er admin, avvises av vakten (42501), ikke bare av tabellrettighetene", async () => {
    const role = "jarvis_fix1_status_updater";
    await db.admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw3' NOSUPERUSER NOBYPASSRLS`);
    await db.admin.query(`GRANT jarvis_app TO ${role}`);
    await db.admin.query(`GRANT UPDATE (status, status_changed_at, last_rotated_at) ON secret_refs TO ${role}`);
    const { id } = await mk();
    const port = (await db.admin.query("SELECT current_setting('port') AS port")).rows[0].port as string;
    const pool = new pg.Pool({ host: "127.0.0.1", port: Number(port), database: "jarvis_test", user: role, password: "pw3" });
    pool.on("error", () => undefined);
    try {
      for (const set of ["status = 'revoked'", "status_changed_at = now()", "last_rotated_at = now()"]) {
        const result = await sqlState(withTenantTransaction(pool, A, (c) => c.query(`UPDATE secret_refs SET ${set} WHERE secret_ref_id = $1`, [id])));
        expect(result, set).toMatch(/^42501:secret_ref_change_requires_admin/);
      }
      expect((await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].status).toBe("active");
    } finally {
      await pool.end();
    }
  });
});

describe("A-L2 ENABLE ALWAYS: no-mutate-triggerne gjelder ogsaa under session_replication_role = replica", () => {
  const underReplica = async (sql: string, params: unknown[] = []): Promise<string> => {
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      return await sqlState(client.query(sql, params));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };

  it("katalogen: de fire triggerne er `A` (ALWAYS), update-/insert-vaktene er vanlige (`O`)", async () => {
    const res = await db.admin.query("SELECT tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('secret_refs'::regclass, 'secret_ref_events'::regclass)");
    const state = new Map((res.rows as Array<{ tgname: string; tgenabled: string }>).map((r) => [r.tgname, r.tgenabled]));
    for (const always of ["secret_ref_events_append_only", "secret_ref_events_no_truncate", "secret_refs_no_delete", "secret_refs_no_truncate"]) expect(state.get(always), always).toBe("A");
    for (const ordinary of ["secret_refs_update_guard", "secret_refs_insert_guard", "secret_ref_events_insert_guard"]) expect(state.get(ordinary), ordinary).toBe("O");
  });

  it("S53: alle triggerfunksjonene i migrasjon 174 er INVOKER (aldri SECURITY DEFINER) og har fast search_path (pg_catalog foerst, pg_temp sist)", async () => {
    const res = await db.admin.query(
      "SELECT proname, prosecdef, proconfig FROM pg_proc WHERE proname LIKE 'jarvis\\_secret\\_ref%' ORDER BY proname"
    );
    const names = (res.rows as Array<{ proname: string }>).map((r) => r.proname);
    expect(names).toEqual([
      "jarvis_secret_ref_events_append_only", "jarvis_secret_ref_events_insert_guard", "jarvis_secret_refs_insert_guard", "jarvis_secret_refs_no_delete", "jarvis_secret_refs_requires_event", "jarvis_secret_refs_update_guard"
    ]);
    for (const row of res.rows as Array<{ proname: string; prosecdef: boolean; proconfig: string[] | null }>) {
      expect(row.prosecdef, row.proname).toBe(false);
      expect(row.proconfig, row.proname).toEqual(["search_path=pg_catalog, public, pg_temp"]);
    }
  });

  it("UPDATE, DELETE og TRUNCATE av hendelser, og DELETE og TRUNCATE av refs, avvises selv med replica-rollen", async () => {
    const { id } = await mk();
    expect(await underReplica("UPDATE secret_ref_events SET reason_code = 'leak' WHERE secret_ref_id = $1", [id])).toMatch(/^23514:append_only_table/);
    expect(await underReplica("DELETE FROM secret_ref_events WHERE secret_ref_id = $1", [id])).toMatch(/^23514:append_only_table/);
    expect(await underReplica("TRUNCATE secret_ref_events")).toMatch(/^23514:append_only_table/);
    expect(await underReplica("DELETE FROM secret_refs WHERE secret_ref_id = $1", [id])).toMatch(/^23514:secret_refs_are_never_deleted/);
    expect(await underReplica("TRUNCATE secret_refs CASCADE")).toMatch(/^23514:secret_refs_are_never_deleted/);
    expect((await db.admin.query("SELECT count(*)::int AS n FROM secret_ref_events WHERE secret_ref_id = $1", [id])).rows[0].n).toBe(1);
  });

  it("restore er uberort: INSERT (backup.restore bruker kun INSERT) virker under replica-rollen, de vanlige vaktene hoppes over", async () => {
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const result = await sqlState(client.query(
        `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
         VALUES ('sref_${"a".repeat(24)}cd', $1, 'prod', 'payments', 'RESTORE_REF', 'orgs/${A}/prod/RESTORE_REF', 'D', 30, ARRAY['interactive'], 'system:vault_cli', now())`, [A]
      ));
      expect(result).toBe("NO_ERROR");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
