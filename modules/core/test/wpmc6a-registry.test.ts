import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONNECTION_EVENT_TYPES, type ConnectionRow } from "@jarvis/contracts";
import { ConfirmationStore, ConnectionInvalidator, ConnectionRegistry, ConnectionRegistryError, POISONED_EXPIRY_ISO, type ConnectionInvalidReport } from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { RecordingConnectionSignalSink, RecordingInvalidationSink, testCatalog } from "./support/connections-fakes.ts";

/**
 * WP-MC6a (K3, K5): SKRIVESIDEN av registeret (`ConnectionRegistry`) mot EKTE Postgres: registrering (regler, secret_ref, delegert medlem, seeding av provider-verifisering), lenking, verifisering, aktivering, suspendering/gjenopptakelse, tilbakekalling og avvikling med
 * invalidering av det som hviler på tilkoblingen (ventende bekreftelser i SAMME transaksjon, berørte jobber telt, cache-sinker bundet i tid, signal), nødbremsen for hele organisasjonen og tolerant lesing av forgiftede rader. Alt er sammensatt; ingen verdier som ligner hemmeligheter.
 */
let db: Mc3Db;
const A = "tenant-a";
const B = "tenant-b";
const ACTOR = "person:owner-1";
let seq = 0;
const label = (): string => `acct_${++seq}`;
const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";
const srefId = (): string => `sref_${"a".repeat(21)}${ALPHA[Math.floor(++seq / 1024) % 32]}${ALPHA[Math.floor(seq / 32) % 32]}${ALPHA[seq % 32]}${"a".repeat(2)}`;

const signals = new RecordingConnectionSignalSink();
const invalidInReports: ConnectionInvalidReport[] = [];
let registry: ConnectionRegistry;
const now = new Date();

const sqlState = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof ConnectionRegistryError ? `${e.code}${e.problems.length > 0 ? `:${e.problems.join(",")}` : ""}` : `?:${(e as Error).message}`;
  }
};
const code = async (p: Promise<unknown>): Promise<string> => (await sqlState(p)).split(":")[0]!;

async function txn<T>(fn: (c: import("pg").PoolClient) => Promise<T>, replica = false): Promise<T> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    if (replica) await client.query("SET LOCAL session_replication_role = replica");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * En pool som teller (og kan sabotere) tilkoblinger: `failOn` er de nummererte `connect`-kallene (fra 1) som kaster, og `beforeConnect` kjører før hvert kall (for å endre tilstanden mellom to operasjoner). Alt annet går rett til den ekte databasen.
 */
function probePool(failOn: readonly number[] = [], beforeConnect?: (n: number) => Promise<void>): { pool: import("pg").Pool; connects: () => number } {
  let n = 0;
  const pool = new Proxy(db.admin, {
    get(target, prop) {
      if (prop === "connect") {
        return async (...args: unknown[]) => {
          n += 1;
          if (beforeConnect !== undefined) await beforeConnect(n);
          if (failOn.includes(n)) throw new Error("db_down");
          return (target.connect as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
  return { pool: pool as unknown as import("pg").Pool, connects: () => n };
}

let personSeq = 0;
async function member(tenant = A, status = "active"): Promise<string> {
  const person = `p-${++personSeq}`;
  await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, $3, $4)", [person, tenant, status, status === "suspended" || status === "revoked" ? "test" : null]);
  return person;
}

async function secretRef(tenant = A, environment = "prod", connector: string | null = null): Promise<string> {
  const id = srefId();
  await txn(async (cl) => {
    await cl.query(
      `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
       VALUES ($1,$2,$3,'payments',$4,NULL,$5,'B',180,ARRAY['interactive'],'system:test','2026-12-01T00:00:00Z')`, [id, tenant, environment, connector, `orgs/${tenant}/${environment}/K_${id.slice(-5).toUpperCase()}`]
    );
    await cl.query("INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'registered',NULL,'active','registered','system:test')", [`se${++seq}`, tenant, id]);
  });
  return id;
}

type Reg = Record<string, unknown>;
const regInput = (over: Reg = {}): Reg => ({ tenant_id: A, environment: "prod", mode: "organization_owned", connector_id: "slack", account_label: label(), data_class: "BUSINESS_CONFIDENTIAL", ...over });
async function newConn(over: Reg = {}): Promise<ConnectionRow> {
  return registry.register(regInput(over), ACTOR);
}

/** En aktiv tilkobling (registrert, verifisert og aktivert; med secret_ref når modusen krever det). */
async function activeConn(over: Reg = {}): Promise<ConnectionRow> {
  const mode = (over["mode"] as string | undefined) ?? "organization_owned";
  const tenant = (over["tenant_id"] as string | undefined) ?? A;
  const connector = (over["connector_id"] as string | undefined) ?? "slack";
  const ref = mode === "ai_provider" ? null : await secretRef(tenant, (over["environment"] as string | undefined) ?? "prod", connector);
  const row = await newConn({ ...over, ...(ref !== null ? { secret_ref_id: ref } : {}) });
  await registry.recordVerification(tenant, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
  return (await registry.activate(tenant, row.connection_id, ACTOR)).row;
}

const events = async (id: string, tenant = A): Promise<string[]> => (await registry.events(tenant, id)).map((e) => `${e.from_status ?? ""}>${e.to_status}:${e.event_type}:${e.reason_code}`);
const audit = async (tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string }>> =>
  (await db.admin.query("SELECT decision, reason, payload, person_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;

beforeAll(async () => {
  db = await startMc3Db("mc6a-reg");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business'), ($2, 'B', 'business')", [A, B]);
  await db.admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-a', $1, 'A'), ('org-b', $2, 'B')", [A, B]);
  registry = new ConnectionRegistry(db.admin, { catalog: testCatalog(), signals, now: () => now, onInvalid: (r) => void invalidInReports.push(r) });
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A: registrering", () => {
  it("registrerer pending og unverified med ÉN hendelse (registered) og en revisjonsrad uten label, person eller verdi", async () => {
    const row = await newConn({ scopes: ["read", "write"], account_label: "support_inbox" });
    expect(row).toMatchObject({ tenant_id: A, environment: "prod", mode: "organization_owned", connector_id: "slack", account_label: "support_inbox", status: "pending", verification_status: "unverified", secret_ref_id: null, delegated_person_id: null, scopes: ["read", "write"], created_by: ACTOR });
    expect(row.connection_id).toMatch(/^conn_[a-z2-7]{26}$/);
    expect(await events(row.connection_id)).toEqual([">pending:registered:registered"]);
    const rows = (await audit(A, "connection.registered")).filter((r) => r.payload["connection_id"] === row.connection_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.decision).toBe("ALLOW");
    expect(rows[0]!.person_id).toBe("owner-1");
    expect(rows[0]!.payload).toMatchObject({ environment: "prod", mode: "organization_owned", connector_id: "slack", data_class: "BUSINESS_CONFIDENTIAL", scopes: 2, linked: false, delegated: false, provider_verifications_seeded: 0, actor: ACTOR });
    expect(JSON.stringify(rows[0]!.payload)).not.toContain("support_inbox");
  });

  it("alle avslag har faste koder (ingen verdi gjengis): form, verdi-lignende label, ukjent connector, modus/connector-mismatch, aktør og korrelasjon", async () => {
    expect(await sqlState(registry.register(regInput({ environment: "production" }), ACTOR))).toBe("input_invalid:input_invalid");
    expect(await code(registry.register(regInput({ account_label: "a".repeat(35) }), ACTOR))).toBe("value_like");
    expect(await code(registry.register(regInput({ scopes: ["a".repeat(40)] }), ACTOR))).toBe("value_like");
    expect(await code(registry.register(regInput({ connector_id: "unknown_thing" }), ACTOR))).toBe("connector_unknown");
    expect(await code(registry.register(regInput({ connector_id: "stripe" }), ACTOR))).toBe("connector_mode_mismatch");
    expect(await code(registry.register(regInput({ mode: "restricted_finance", connector_id: "slack", data_class: "SECRET_RESTRICTED" }), ACTOR))).toBe("connector_mode_mismatch");
    for (const bad of ["Eier", "person:", "x", "person:" + "a".repeat(40), "system:UPPER"]) expect(await code(registry.register(regInput(), bad)), bad).toBe("actor_invalid");
    expect(await code(registry.register(regInput(), ACTOR, "has space"))).toBe("correlation_invalid");
    expect(await code(registry.register(regInput(), ACTOR, "a".repeat(40)))).toBe("correlation_invalid");
    expect(await code(registry.register(regInput({ tenant_id: "tenant-finnes-ikke" }), ACTOR))).toBe("tenant_not_found");
  });

  it("samme (miljø, connector, label) kolliderer mens den første lever (conflict); en avviklet frigir labelen; andre miljøer er uavhengige", async () => {
    const first = await newConn({ account_label: "shared_a" });
    expect(await code(newConn({ account_label: "shared_a" }))).toBe("conflict");
    expect(await sqlState(newConn({ account_label: "shared_a", environment: "staging" }))).toBe("OK");
    await registry.revoke(A, first.connection_id, "owner_decision", ACTOR);
    expect(await code(newConn({ account_label: "shared_a" }))).toBe("conflict");
    await registry.retire(A, first.connection_id, "owner_decision", ACTOR);
    expect(await sqlState(newConn({ account_label: "shared_a" }))).toBe("OK");
  });

  it("secret_ref ved registrering: samme tenant, levende, samme miljø og connector; ellers egne koder", async () => {
    const ok = await secretRef(A, "prod", "slack");
    expect((await newConn({ secret_ref_id: ok })).secret_ref_id).toBe(ok);
    expect(await code(newConn({ secret_ref_id: await secretRef(B, "prod", "slack") }))).toBe("secret_ref_not_found");
    expect(await code(newConn({ secret_ref_id: srefId() }))).toBe("secret_ref_not_found");
    expect(await code(newConn({ secret_ref_id: await secretRef(A, "staging", "slack") }))).toBe("secret_ref_mismatch");
    expect(await code(newConn({ secret_ref_id: await secretRef(A, "prod", "gmail") }))).toBe("secret_ref_mismatch");
    const revoked = await secretRef(A, "prod", null);
    await txn(async (cl) => {
      await cl.query("UPDATE secret_refs SET status = 'revoked' WHERE secret_ref_id = $1", [revoked]);
      await cl.query("INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'revoked','active','revoked','owner_decision','system:test')", [`se${++seq}`, A, revoked]);
    });
    expect(await code(newConn({ secret_ref_id: revoked }))).toBe("secret_ref_not_live");
  });

  it("delegert tilkobling: personen MÅ være et brukbart medlem; en annen tenants medlem og et suspendert medlem avvises", async () => {
    const ok = await member(A);
    const row = await newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: ok, account_label: "mailbox_ok" });
    expect(row.delegated_person_id).toBe(ok);
    expect(await code(newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: await member(B), account_label: "mailbox_b" }))).toBe("member_unusable");
    expect(await code(newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: await member(A, "suspended"), account_label: "mailbox_s" }))).toBe("member_unusable");
    expect(await code(newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: "p-finnes-ikke", account_label: "mailbox_x" }))).toBe("member_unusable");
    expect(await sqlState(newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", account_label: "mailbox_n" }))).toBe("input_invalid:delegated_person_required");
  });

  it("en ai_provider-/delegert tilkobling med persondata SEEDER provider-verifiseringen (juridisk og teknisk, not_started, idempotent); lav datakasse og andre moduser gjør det ikke", async () => {
    const before = (await db.admin.query("SELECT count(*)::int AS n FROM provider_verifications WHERE tenant_id = $1", [A])).rows[0].n as number;
    await newConn({ mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE", account_label: "llm_main" });
    const rows = (await db.admin.query("SELECT provider, kind, status, blocks FROM provider_verifications WHERE tenant_id = $1 AND provider = 'openai' ORDER BY kind", [A])).rows;
    expect(rows).toEqual([
      { provider: "openai", kind: "legal", status: "not_started", blocks: ["ai_data_egress", "delegated_person_data"] },
      { provider: "openai", kind: "technical", status: "not_started", blocks: ["ai_data_egress", "delegated_person_data"] }
    ]);
    await newConn({ mode: "ai_provider", connector_id: "openai", data_class: "SECRET_RESTRICTED", account_label: "llm_second" });
    expect((await db.admin.query("SELECT count(*)::int AS n FROM provider_verifications WHERE tenant_id = $1", [A])).rows[0].n).toBe(before + 2);
    const seeded = await audit(A, "provider_verification.seeded");
    expect(seeded.filter((r) => r.payload["provider"] === "openai")).toHaveLength(2);
    await newConn({ mode: "ai_provider", connector_id: "openai_images", data_class: "PUBLIC_OR_LOW_SENSITIVITY", account_label: "img_low" });
    await newConn({ connector_id: "slack", account_label: "slack_low" });
    expect((await db.admin.query("SELECT count(*)::int AS n FROM provider_verifications WHERE tenant_id = $1 AND provider IN ('openai_images', 'slack')", [A])).rows[0].n).toBe(0);
    const p = await member(A);
    await newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: p, account_label: "mailbox_seed" });
    expect((await db.admin.query("SELECT count(*)::int AS n FROM provider_verifications WHERE tenant_id = $1 AND provider = 'gmail'", [A])).rows[0].n).toBe(2);
  });

  it("registrering er atomisk: en avvist registrering etterlater ingen rad, hendelse eller revisjon", async () => {
    const l = label();
    await newConn({ account_label: l });
    const rowsBefore = (await db.admin.query("SELECT (SELECT count(*) FROM service_connections)::int AS c, (SELECT count(*) FROM service_connection_events)::int AS e, (SELECT count(*) FROM audit_events WHERE type = 'connection.registered')::int AS a")).rows[0];
    expect(await code(newConn({ account_label: l }))).toBe("conflict");
    expect((await db.admin.query("SELECT (SELECT count(*) FROM service_connections)::int AS c, (SELECT count(*) FROM service_connection_events)::int AS e, (SELECT count(*) FROM audit_events WHERE type = 'connection.registered')::int AS a")).rows[0]).toEqual(rowsBefore);
  });
});

describe("B: lenking og verifisering", () => {
  it("lenking: settes (secret_ref_linked), byttes (secret_ref_replaced), samme ref er en no-op; en avviklet tilkobling kan ikke lenkes; refet kontrolleres", async () => {
    const row = await newConn({ connector_id: "stripe", mode: "restricted_finance", data_class: "SECRET_RESTRICTED", account_label: "stripe_main" });
    const r1 = await secretRef(A, "prod", "stripe");
    const r2 = await secretRef(A, "prod", null);
    expect(await registry.link(A, row.connection_id, r1, ACTOR)).toMatchObject({ changed: true, row: { secret_ref_id: r1 } });
    expect(await registry.link(A, row.connection_id, r1, ACTOR)).toMatchObject({ changed: false });
    expect((await registry.link(A, row.connection_id, r2, ACTOR)).row.secret_ref_id).toBe(r2);
    expect(await events(row.connection_id)).toEqual([">pending:registered:registered", "pending>pending:linked:secret_ref_linked", "pending>pending:linked:secret_ref_replaced"]);
    expect(await code(registry.link(A, row.connection_id, await secretRef(A, "staging", "stripe"), ACTOR))).toBe("secret_ref_mismatch");
    expect(await code(registry.link(A, row.connection_id, await secretRef(B), ACTOR))).toBe("secret_ref_not_found");
    expect(await code(registry.link(A, "conn_" + "z".repeat(26), r1, ACTOR))).toBe("connection_not_found");
    expect(await code(registry.link(A, "not-an-id", r1, ACTOR))).toBe("connection_not_found");
    const gone = await newConn({ account_label: label() });
    await registry.revoke(A, gone.connection_id, "owner_decision", ACTOR);
    await registry.retire(A, gone.connection_id, "owner_decision", ACTOR);
    expect(await code(registry.link(A, gone.connection_id, r1, ACTOR))).toBe("transition_illegal");
  });

  it("verifisering: verified med en frist (høyst ti år), failed, idempotens, ugyldig frist og terminal tilkobling", async () => {
    const row = await newConn();
    const future = new Date(now.getTime() + 30 * 86_400_000);
    const res = await registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: future }, ACTOR);
    expect(res.changed).toBe(true);
    expect(res.row).toMatchObject({ verification_status: "verified", verification_expires_at: future.toISOString() });
    expect(res.row.verified_at).not.toBeNull();
    expect((await registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: future }, ACTOR)).changed).toBe(false);
    expect((await registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(future.getTime() + 86_400_000) }, ACTOR)).changed).toBe(true);
    expect(await code(registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(now.getTime() - 1000) }, ACTOR))).toBe("expiry_invalid");
    expect(await code(registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(now.getTime() + 11 * 366 * 86_400_000) }, ACTOR))).toBe("expiry_invalid");
    expect(await code(registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date("x") }, ACTOR))).toBe("expiry_invalid");
    const failed = await registry.recordVerification(A, row.connection_id, { outcome: "failed" }, ACTOR);
    expect(failed.row).toMatchObject({ verification_status: "failed", verified_at: null, verification_expires_at: null, status: "pending" });
    expect((await registry.recordVerification(A, row.connection_id, { outcome: "failed" }, ACTOR)).changed).toBe(false);
    expect((await events(row.connection_id)).filter((e) => e.includes("verif"))).toEqual(["pending>pending:verified:verified", "pending>pending:verified:verified", "pending>pending:verification_failed:verification_failed"]);
    await registry.revoke(A, row.connection_id, "owner_decision", ACTOR);
    await registry.retire(A, row.connection_id, "owner_decision", ACTOR);
    expect(await code(registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR))).toBe("transition_illegal");
  });

  it("fristen valideres mot tjenestens EGEN klokke (ikke databasens): nøyaktig klokken er ugyldig, ett millisekund frem er gyldig, og taket er 10 x 366 dager frem fra klokken (inklusiv)", async () => {
    const year = 366 * 86_400_000;
    const ahead = new Date(Date.now() + 5 * year);
    const behind = new Date(Date.now() - 5 * year);
    const regAhead = new ConnectionRegistry(db.admin, { catalog: testCatalog(), now: () => ahead });
    const regBehind = new ConnectionRegistry(db.admin, { catalog: testCatalog(), now: () => behind });
    const row = await newConn();
    // klokken ligger FORAN databasen: en frist lik klokken er ugyldig (ms <= nå), selv om databasen alene ville godtatt den
    expect(await code(regAhead.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(ahead.getTime()) }, ACTOR))).toBe("expiry_invalid");
    expect((await registry.get(A, row.connection_id))!.verification_status).toBe("unverified");
    expect(await code(regAhead.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(ahead.getTime() + 1) }, ACTOR))).toBe("OK");
    // klokken ligger BAK databasen: taket er klokken + 10 x 366 dager (inklusiv), og ett millisekund over er ugyldig, selv om databasen alene ville godtatt begge
    expect(await code(regBehind.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(behind.getTime() + 10 * year + 1) }, ACTOR))).toBe("expiry_invalid");
    expect((await registry.get(A, row.connection_id))!.verification_expires_at).toBe(new Date(ahead.getTime() + 1).toISOString());
    expect(await code(regBehind.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(behind.getTime() + 10 * year) }, ACTOR))).toBe("OK");
    expect((await registry.get(A, row.connection_id))!.verification_expires_at).toBe(new Date(behind.getTime() + 10 * year).toISOString());
  });

  it("en TILBAKEKALT tilkobling kan verken lenkes eller verifiseres (databasevakten stopper kun avviklede rader): transition_illegal, og raden og hendelsene er uendret", async () => {
    const row = await activeConn({ account_label: label() });
    const other = await secretRef(A, "prod", "slack");
    await registry.revoke(A, row.connection_id, "owner_decision", ACTOR);
    const before = await events(row.connection_id);
    expect(await code(registry.link(A, row.connection_id, other, ACTOR))).toBe("transition_illegal");
    // også det samme refet som nå (ellers en no-op for en levende rad) er en ulovlig overgang for en tilbakekalt rad
    expect(await code(registry.link(A, row.connection_id, row.secret_ref_id!, ACTOR))).toBe("transition_illegal");
    expect(await code(registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR))).toBe("transition_illegal");
    expect(await code(registry.recordVerification(A, row.connection_id, { outcome: "failed" }, ACTOR))).toBe("transition_illegal");
    expect(await events(row.connection_id)).toEqual(before);
    expect(await registry.get(A, row.connection_id)).toMatchObject({ status: "revoked", secret_ref_id: row.secret_ref_id, verification_status: row.verification_status });
  });

  it("en mislykket verifisering av en AKTIV tilkobling gir i samme transaksjon degraded (måling, aldri en sperre) og et signal", async () => {
    const row = await activeConn({ account_label: label() });
    const before = signals.ofKind("degraded").length;
    const res = await registry.recordVerification(A, row.connection_id, { outcome: "failed" }, ACTOR);
    expect(res.row.status).toBe("degraded");
    expect(await events(row.connection_id)).toEqual([
      ">pending:registered:registered", "pending>pending:verified:verified", "pending>active:activated:verified", "active>active:verification_failed:verification_failed", "active>degraded:degraded:verification_failed"
    ]);
    expect(signals.ofKind("degraded").length).toBe(before + 1);
  });
});

describe("C: aktivering, suspendering og gjenopptakelse", () => {
  it("aktivering krever secret_ref (unntatt ai_provider) og verifisering; eieren kan UTTRYKKELIG aktivere en uverifisert (owner_decision, D-41)", async () => {
    const noRef = await newConn();
    expect(await code(registry.activate(A, noRef.connection_id, ACTOR))).toBe("secret_ref_required");
    const ref = await secretRef(A, "prod", "slack");
    await registry.link(A, noRef.connection_id, ref, ACTOR);
    expect(await code(registry.activate(A, noRef.connection_id, ACTOR))).toBe("not_verified");
    const forced = await registry.activate(A, noRef.connection_id, ACTOR, { allowUnverified: true });
    expect(forced.row).toMatchObject({ status: "active", verification_status: "unverified" });
    expect((await events(noRef.connection_id)).slice(-1)).toEqual(["pending>active:activated:owner_decision"]);
    const ai = await newConn({ mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE", account_label: label() });
    await registry.recordVerification(A, ai.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    expect((await registry.activate(A, ai.connection_id, ACTOR)).row.status).toBe("active");
    expect(await code(registry.activate(A, ai.connection_id, ACTOR))).toBe("transition_illegal");
  });

  it("delegert aktivering krever at medlemmet er brukbart og organisasjonen aktiv NÅ", async () => {
    const p = await member(A);
    const row = await newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: p, account_label: label(), secret_ref_id: await secretRef(A, "prod", "gmail") });
    await registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await db.admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [p, A]);
    expect(await code(registry.activate(A, row.connection_id, ACTOR))).toBe("member_unusable");
    await db.admin.query("UPDATE person_tenants SET status = 'active', status_reason = NULL WHERE person_id = $1 AND tenant_id = $2", [p, A]);
    await setOrgState(A, "suspended");
    expect(await code(registry.activate(A, row.connection_id, ACTOR))).toBe("org_not_active");
    await setOrgState(A, "active");
    expect((await registry.activate(A, row.connection_id, ACTOR)).row.status).toBe("active");
  });

  it("delegert aktivering og gjenopptakelse: medlemskapets VINDU gjelder (utløpt og ikke startet er ikke brukbart), og en ugyldig årsak avvises FØR medlemskapet kontrolleres", async () => {
    const p = await member(A);
    const row = await newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: p, account_label: label(), secret_ref_id: await secretRef(A, "prod", "gmail") });
    await registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    const setWindow = (from: string | null, to: string | null): Promise<unknown> =>
      txn((cl) => cl.query("UPDATE person_tenants SET valid_from = $3, valid_to = $4 WHERE person_id = $1 AND tenant_id = $2", [p, A, from, to]), true);
    await setWindow(null, "2020-01-01T00:00:00Z");
    expect(await code(registry.activate(A, row.connection_id, ACTOR))).toBe("member_unusable");
    await setWindow("2099-01-01T00:00:00Z", null);
    expect(await code(registry.activate(A, row.connection_id, ACTOR))).toBe("member_unusable");
    await setWindow("2020-01-01T00:00:00Z", "2099-01-01T00:00:00Z");
    expect((await registry.activate(A, row.connection_id, ACTOR)).row.status).toBe("active");
    await registry.suspend(A, row.connection_id, "owner_decision", ACTOR);
    await setWindow(null, "2020-01-01T00:00:00Z");
    expect(await code(registry.resume(A, row.connection_id, "owner_decision", ACTOR))).toBe("member_unusable");
    // feilprioritet: en ugyldig årsak er en avvisning FØR medlemskapet leses
    expect(await code(registry.resume(A, row.connection_id, "verified" as never, ACTOR))).toBe("reason_invalid");
    await setWindow(null, null);
    expect((await registry.resume(A, row.connection_id, "owner_decision", ACTOR)).row.status).toBe("active");
  });

  it("suspender: active/pending/degraded -> suspended (org-scopet: kun denne tilkoblingen); allerede suspendert er en no-op uten ny hendelse/signal; gjenoppta går tilbake til det den var", async () => {
    const act = await activeConn();
    const other = await activeConn({ account_label: label(), connector_id: "slack" });
    const sigBefore = signals.ofKind("suspended").length;
    const res = await registry.suspend(A, act.connection_id, "incident_suspected", ACTOR);
    expect(res).toMatchObject({ changed: true, row: { status: "suspended" } });
    expect((await registry.get(A, other.connection_id))!.status).toBe("active");
    expect((await registry.suspend(A, act.connection_id, "incident_suspected", ACTOR)).changed).toBe(false);
    expect(signals.ofKind("suspended").length).toBe(sigBefore + 1);
    expect((await events(act.connection_id)).filter((e) => e.includes("suspended"))).toHaveLength(1);
    const resumed = await registry.resume(A, act.connection_id, "owner_decision", ACTOR);
    expect(resumed.row.status).toBe("active");
    expect((await events(act.connection_id)).slice(-2)).toEqual(["active>suspended:suspended:incident_suspected", "suspended>active:resumed:owner_decision"]);
    const pending = await newConn();
    await registry.suspend(A, pending.connection_id, "owner_decision", ACTOR);
    expect((await registry.resume(A, pending.connection_id, "owner_decision", ACTOR)).row.status).toBe("pending");
    const degraded = await activeConn({ account_label: label() });
    await registry.markDegraded(A, degraded.connection_id, "rotation_overdue", ACTOR);
    await registry.suspend(A, degraded.connection_id, "owner_decision", ACTOR);
    expect((await registry.resume(A, degraded.connection_id, "recovered", ACTOR)).row.status).toBe("active");
  });

  it("gjenopptakelse: kun fra suspended, kun lovlige årsaker; en tilbakekalt kommer aldri tilbake; delegert krever brukbart medlem og aktiv organisasjon", async () => {
    const act = await activeConn();
    expect(await code(registry.resume(A, act.connection_id, "owner_decision", ACTOR))).toBe("transition_illegal");
    await registry.suspend(A, act.connection_id, "owner_decision", ACTOR);
    expect(await code(registry.resume(A, act.connection_id, "verified", ACTOR))).toBe("reason_invalid");
    expect(await code(registry.resume(A, act.connection_id, "leak", ACTOR))).toBe("reason_invalid");
    await registry.revoke(A, act.connection_id, "owner_decision", ACTOR);
    expect(await code(registry.resume(A, act.connection_id, "owner_decision", ACTOR))).toBe("transition_illegal");
    const p = await member(A);
    const del = await newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: p, account_label: label() });
    await registry.suspend(A, del.connection_id, "member_unusable", "system:connection_sweep");
    await db.admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [p, A]);
    expect(await code(registry.resume(A, del.connection_id, "owner_decision", ACTOR))).toBe("member_unusable");
    await db.admin.query("UPDATE person_tenants SET status = 'active', status_reason = NULL WHERE person_id = $1 AND tenant_id = $2", [p, A]);
    await setOrgState(A, "offboarding");
    expect(await code(registry.resume(A, del.connection_id, "owner_decision", ACTOR))).toBe("org_not_active");
    await setOrgState(A, "active");
    expect((await registry.resume(A, del.connection_id, "owner_decision", ACTOR)).row.status).toBe("pending");
  });

  it("årsakene er bundet til handlingen: suspend aksepterer ikke offboarding/verified, revoke ikke superseded, retire ikke leak", async () => {
    const row = await activeConn();
    for (const reason of ["verified", "org_offboarding", "superseded", "recovered", "bogus"] as const) expect(await code(registry.suspend(A, row.connection_id, reason as never, ACTOR)), `suspend ${reason}`).toBe("reason_invalid");
    for (const reason of ["verified", "superseded", "no_longer_needed", "org_suspended"] as const) expect(await code(registry.revoke(A, row.connection_id, reason as never, ACTOR)), `revoke ${reason}`).toBe("reason_invalid");
    for (const reason of ["leak", "member_unusable", "verified"] as const) expect(await code(registry.retire(A, row.connection_id, reason as never, ACTOR)), `retire ${reason}`).toBe("reason_invalid");
    expect((await registry.get(A, row.connection_id))!.status).toBe("active");
  });
});

async function setOrgState(tenant: string, state: string): Promise<void> {
  await txn((cl) => cl.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [tenant, state]), true);
}

let confSeq = 0;
async function confirmation(tenant: string, person: string, tool: string, status = "pending", over: { consumed?: boolean; executed?: boolean } = {}): Promise<string> {
  const id = `conf-${++confSeq}-${tenant}`;
  await db.admin.query(
    `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, status, expires_at, consumed_at, executed_at)
     VALUES ($1,$2,$3,$4,'send','fp','bh',$5,'{}'::jsonb,$6, now() + interval '5 minutes', $7, $8)`,
    [id, tenant, person, tool, `n-${confSeq}-${tenant}`, status, over.consumed === true ? new Date() : null, over.executed === true ? new Date() : null]
  );
  return id;
}
const confStatus = async (id: string): Promise<string> => (await db.admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;

let taskSeq = 0;
async function task(tenant: string, owner: string, tools: unknown, status = "running"): Promise<string> {
  const id = `task-${++taskSeq}`;
  await db.admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1,$2,$3,'g',$4,$5::jsonb)", [id, tenant, owner, status, JSON.stringify({ allowed_tools: tools })]);
  return id;
}

describe("D: tilbakekalling invalidererer det som hviler på tilkoblingen (K5)", () => {
  it("WP-MC7b: et connector-kort under behandling (tatt, ikke utført) utløper også og kan aldri gjenopplives; et utført kort og en annen connectors kort er urørt", async () => {
    const owner = await member(A);
    const row = await activeConn({ connector_id: "google_calendar", account_label: label() });
    const store = new ConfirmationStore(db.app);
    const who = { tenant_id: A, person_id: owner, device_id: "dev-mc7b" };
    const take = async (tool: string, n: number): Promise<string> => {
      const created = await store.requestPending({ tool_id: tool, action: "send", parameters: { n } }, who, ["wpmc7b"]);
      expect(await store.approveAndTake(who, created.confirmation_id)).not.toBeNull();
      return created.confirmation_id;
    };
    const inFlight = await take("calendar", 1);
    const executed = await take("calendar", 2);
    await store.recordResult(who, executed, { ok: true });
    const otherTool = await take("drive", 3);
    const res = await registry.revoke(A, row.connection_id, "leak", ACTOR);
    expect(res.dependents).toMatchObject({ confirmations_expired: 1 });
    expect([await confStatus(inFlight), await confStatus(executed), await confStatus(otherTool)]).toEqual(["expired", "consumed", "consumed"]);
    expect(await store.restoreUnexecuted(who, inFlight)).toBe(false);
  });

  it("WP-MC7b: en delegert tilkobling utløper bare personens egne kort under behandling; en annen persons kort kan fortsatt settes tilbake", async () => {
    const p = await member(A);
    const q = await member(A);
    const row = await newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: p, account_label: label() });
    const store = new ConfirmationStore(db.app);
    const whoOf = (person: string) => ({ tenant_id: A, person_id: person, device_id: "dev-mc7b" });
    const take = async (person: string): Promise<string> => {
      const created = await store.requestPending({ tool_id: "email", action: "send", parameters: { person } }, whoOf(person), ["wpmc7b"]);
      expect(await store.approveAndTake(whoOf(person), created.confirmation_id)).not.toBeNull();
      return created.confirmation_id;
    };
    const mine = await take(p);
    const theirs = await take(q);
    const res = await registry.suspend(A, row.connection_id, "member_unusable", "system:connection_sweep");
    expect(res.dependents).toMatchObject({ confirmations_expired: 1 });
    expect([await confStatus(mine), await confStatus(theirs)]).toEqual(["expired", "consumed"]);
    expect(await store.restoreUnexecuted(whoOf(q), theirs)).toBe(true);
    expect(await store.restoreUnexecuted(whoOf(p), mine)).toBe(false);
  });

  it("revoke: hendelse + revisjon (med tellinger) + signal etter commit; ventende OG godkjente-men-ikke-utførte bekreftelser for connectorens verktøy utløper, alt annet røres ikke", async () => {
    const owner = await member(A);
    const row = await activeConn({ connector_id: "google_calendar", account_label: label() });
    const c1 = await confirmation(A, owner, "calendar", "pending");
    const c2 = await confirmation(A, owner, "google_calendar", "approved");
    const consumed = await confirmation(A, owner, "calendar", "consumed", { consumed: true });
    const executed = await confirmation(A, owner, "calendar", "approved", { executed: true });
    const rejected = await confirmation(A, owner, "calendar", "rejected");
    const otherTool = await confirmation(A, owner, "drive", "pending");
    const otherTenant = await confirmation(B, await member(B), "calendar", "pending");
    const t1 = await task(A, owner, ["calendar"], "running");
    const t2 = await task(A, owner, ["google_calendar.read_events", "email"], "paused");
    const t3 = await task(A, owner, ["drive"], "running");
    const t4 = await task(A, owner, ["calendar"], "completed");
    const t5 = await task(A, owner, "not-an-array", "running");
    const sigBefore = signals.ofKind("revoked").length;
    const res = await registry.revoke(A, row.connection_id, "leak", ACTOR, "corr-1");
    expect(res.changed).toBe(true);
    expect(res.row.status).toBe("revoked");
    expect(res.dependents).toEqual({ confirmations_expired: 2, jobs_affected: 2, tools_mapped: true });
    expect(res.invalidation).toBeNull();
    expect(await confStatus(c1)).toBe("expired");
    expect(await confStatus(c2)).toBe("expired");
    for (const untouched of [consumed, executed, rejected, otherTool, otherTenant]) expect(await confStatus(untouched), untouched).not.toBe("expired");
    // jobbene endres IKKE (de nektes ved neste gatewaykall)
    for (const id of [t1, t2, t3, t4, t5]) expect((await db.admin.query("SELECT status FROM tasks WHERE task_id = $1", [id])).rows[0].status).not.toBe("cancelled");
    expect((await events(row.connection_id)).slice(-1)).toEqual(["active>revoked:revoked:leak"]);
    expect((await registry.events(A, row.connection_id)).slice(-1)[0]!.correlation).toBe("corr-1");
    const aud = (await audit(A, "connection.revoked")).filter((r) => r.payload["connection_id"] === row.connection_id);
    expect(aud).toHaveLength(1);
    expect(aud[0]!.payload).toMatchObject({ from_status: "active", to_status: "revoked", confirmations_expired: 2, jobs_affected: 2, tools_mapped: true, connector_id: "google_calendar", actor: ACTOR });
    expect(aud[0]!.reason).toBe("leak");
    expect(signals.ofKind("revoked").length).toBe(sigBefore + 1);
    expect(signals.ofKind("revoked").slice(-1)[0]).toMatchObject({ tenant_id: A, code: "leak", connection_id: row.connection_id, connector_id: "google_calendar", environment: "prod", mode: "organization_owned" });
  });

  it("en delegert tilkobling utløper KUN personens egne bekreftelser og teller kun personens egne jobber", async () => {
    const p = await member(A);
    const q = await member(A);
    const row = await newConn({ mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: p, account_label: label() });
    const mine = await confirmation(A, p, "email", "pending");
    const theirs = await confirmation(A, q, "email", "pending");
    await task(A, p, ["email"], "running");
    await task(A, q, ["email"], "running");
    const res = await registry.suspend(A, row.connection_id, "member_unusable", "system:connection_sweep");
    expect(res.dependents).toEqual({ confirmations_expired: 1, jobs_affected: 1, tools_mapped: true });
    expect(await confStatus(mine)).toBe("expired");
    expect(await confStatus(theirs)).toBe("pending");
  });

  it("suspend utløper også ventende bekreftelser (en gjenopptakelse gjenoppretter dem ikke); en connector uten kjente verktøy gir tools_mapped false og 0/0", async () => {
    const owner = await member(A);
    const row = await activeConn({ connector_id: "slack", account_label: label() });
    const c = await confirmation(A, owner, "slack", "pending");
    expect((await registry.suspend(A, row.connection_id, "owner_decision", ACTOR)).dependents).toMatchObject({ confirmations_expired: 1, tools_mapped: true });
    expect(await confStatus(c)).toBe("expired");
    await registry.resume(A, row.connection_id, "owner_decision", ACTOR);
    expect(await confStatus(c)).toBe("expired");
    const ai = await newConn({ mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE", account_label: label() });
    expect((await registry.revoke(A, ai.connection_id, "owner_decision", ACTOR)).dependents).toEqual({ confirmations_expired: 0, jobs_affected: 0, tools_mapped: false });
  });

  it("revoke er idempotent: andre kall er en no-op uten ny hendelse, revisjon eller signal; retire etter revoke virker; retire fra retired er en no-op; en avviklet kan ikke tilbakekalles", async () => {
    const row = await activeConn();
    await registry.revoke(A, row.connection_id, "owner_decision", ACTOR);
    const sig = signals.signals.length;
    const evBefore = (await events(row.connection_id)).length;
    const audBefore = (await audit(A, "connection.revoked")).length;
    const again = await registry.revoke(A, row.connection_id, "leak", ACTOR);
    expect(again).toMatchObject({ changed: false, dependents: null, invalidation: null });
    expect((await events(row.connection_id)).length).toBe(evBefore);
    expect((await audit(A, "connection.revoked")).length).toBe(audBefore);
    expect(signals.signals.length).toBe(sig);
    expect((await registry.retire(A, row.connection_id, "superseded", ACTOR)).row.status).toBe("retired");
    expect((await registry.retire(A, row.connection_id, "superseded", ACTOR)).changed).toBe(false);
    expect(await code(registry.revoke(A, row.connection_id, "owner_decision", ACTOR))).toBe("transition_illegal");
    expect(await code(registry.suspend(A, row.connection_id, "owner_decision", ACTOR))).toBe("transition_illegal");
  });

  it("avvikling (revoked -> retired) er også en BEGRENSENDE endring: avhengige beregnes og cache-sinkene kjøres på nytt med retired; en no-op-avvikling kjører ingenting", async () => {
    const sink = new RecordingInvalidationSink("identity_cache");
    const reg = new ConnectionRegistry(db.admin, { catalog: testCatalog(), signals, now: () => now, invalidator: new ConnectionInvalidator([sink]) });
    const row = await activeConn({ account_label: label() });
    const revoked = await reg.revoke(A, row.connection_id, "owner_decision", ACTOR);
    expect(revoked.invalidation).toEqual({ sinks: [{ sink: "identity_cache", outcome: "ok" }], complete: true });
    const retired = await reg.retire(A, row.connection_id, "superseded", ACTOR);
    expect(retired).toMatchObject({ changed: true, row: { status: "retired" }, dependents: { tools_mapped: true } });
    expect(retired.invalidation).toEqual({ sinks: [{ sink: "identity_cache", outcome: "ok" }], complete: true });
    expect(sink.targets.map((t) => t.to_status)).toEqual(["revoked", "retired"]);
    const aud = (await audit(A, "connection.retired")).filter((r) => r.payload["connection_id"] === row.connection_id);
    expect(aud).toHaveLength(1);
    expect(aud[0]!.payload).toMatchObject({ from_status: "revoked", to_status: "retired", tools_mapped: true });
    const again = await reg.retire(A, row.connection_id, "superseded", ACTOR);
    expect(again).toMatchObject({ changed: false, dependents: null, invalidation: null });
    expect(sink.targets).toHaveLength(2);
  });

  it("samtidige tilbakekallinger: ÉN endrer, den andre er en no-op (raden låses FOR UPDATE), og det finnes nøyaktig ÉN revoked-hendelse", async () => {
    const row = await activeConn();
    const results = await Promise.all([registry.revoke(A, row.connection_id, "owner_decision", ACTOR), registry.revoke(A, row.connection_id, "owner_decision", ACTOR), registry.revoke(A, row.connection_id, "owner_decision", ACTOR)]);
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    expect((await events(row.connection_id)).filter((e) => e.includes(">revoked:revoked"))).toHaveLength(1);
  });

  it("cache-sinker: kjøres etter commit (i denne prosessen), hver bundet i tid; en sink som feiler eller henger gjør tilbakekallingen SYNLIG som delvis (revisjon + signal), aldri et stille ok", async () => {
    const ok = new RecordingInvalidationSink("identity_cache");
    const bad = new RecordingInvalidationSink("oauth_token_cache", { fail: true });
    const slow = new RecordingInvalidationSink("connector_health_cache", { hang: true });
    const withSinks = new ConnectionRegistry(db.admin, { catalog: testCatalog(), signals, invalidator: new ConnectionInvalidator([ok, bad, slow], { sinkTimeoutMs: 50 }) });
    const row = await activeConn();
    const partialSignals = signals.ofKind("invalidation_partial").length;
    const res = await withSinks.revoke(A, row.connection_id, "leak", ACTOR);
    expect(res.invalidation).toEqual({ sinks: [{ sink: "identity_cache", outcome: "ok" }, { sink: "oauth_token_cache", outcome: "failed" }, { sink: "connector_health_cache", outcome: "timeout" }], complete: false });
    expect(ok.targets[0]).toMatchObject({ tenant_id: A, connection_id: row.connection_id, connector_id: "slack", environment: "prod", mode: "organization_owned", to_status: "revoked", reason: "leak", tool_ids: ["slack"] });
    // kun pekere og faste koder (`secret_ref_id` er en ugjennomsiktig PEKER, aldri en verdi)
    expect(JSON.stringify(ok.targets[0]).replace(/"secret_ref_id":(null|"[^"]*")/, "")).not.toMatch(/secret|token|password|bearer|credential/i);
    const partial = (await audit(A, "connection.invalidation_partial")).filter((r) => r.payload["connection_id"] === row.connection_id);
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({ decision: "DENY", reason: "sink_failed" });
    expect(partial[0]!.payload["sinks"]).toEqual([{ sink: "identity_cache", outcome: "ok" }, { sink: "oauth_token_cache", outcome: "failed" }, { sink: "connector_health_cache", outcome: "timeout" }]);
    expect(signals.ofKind("invalidation_partial").length).toBe(partialSignals + 1);
    // alle sinker ok = fullført (invalidation_done), ingen sinker = null
    const good = new ConnectionRegistry(db.admin, { catalog: testCatalog(), invalidator: new ConnectionInvalidator([new RecordingInvalidationSink("identity_cache")]) });
    const row2 = await activeConn();
    expect((await good.suspend(A, row2.connection_id, "owner_decision", ACTOR)).invalidation).toEqual({ sinks: [{ sink: "identity_cache", outcome: "ok" }], complete: true });
    expect((await audit(A, "connection.invalidation_done")).filter((r) => r.payload["connection_id"] === row2.connection_id)).toHaveLength(1);
    expect((await new ConnectionRegistry(db.admin, { catalog: testCatalog(), invalidator: new ConnectionInvalidator([]) }).suspend(A, (await activeConn()).connection_id, "owner_decision", ACTOR)).invalidation).toBeNull();
  });

  it("et signal som kaster eller en sink uten svar endrer aldri resultatet (statusen er committet)", async () => {
    const throwing = new RecordingConnectionSignalSink({ throwOnEmit: true });
    const reg = new ConnectionRegistry(db.admin, { catalog: testCatalog(), signals: throwing });
    const row = await activeConn();
    expect((await reg.revoke(A, row.connection_id, "owner_decision", ACTOR)).row.status).toBe("revoked");
    expect((await registry.get(A, row.connection_id))!.status).toBe("revoked");
  });
});

describe("E: måling (degraded/recovered/verification_expired)", () => {
  it("markDegraded: kun fra active, kun målingsårsaker, no-op når allerede degraded; markRecovered tilbake; en ugyldig årsak avvises", async () => {
    const row = await activeConn();
    expect(await code(registry.markDegraded(A, row.connection_id, "owner_decision", "system:connection_sweep"))).toBe("reason_invalid");
    expect((await registry.markDegraded(A, row.connection_id, "rotation_overdue", "system:connection_sweep")).row.status).toBe("degraded");
    expect((await registry.markDegraded(A, row.connection_id, "rotation_required", "system:connection_sweep")).changed).toBe(false);
    expect((await registry.markRecovered(A, row.connection_id, "system:connection_sweep")).row.status).toBe("active");
    expect((await registry.markRecovered(A, row.connection_id, "system:connection_sweep")).changed).toBe(false);
    const pending = await newConn();
    expect(await code(registry.markDegraded(A, pending.connection_id, "rotation_overdue", "system:connection_sweep"))).toBe("transition_illegal");
    expect(await code(registry.markRecovered(A, pending.connection_id, "system:connection_sweep"))).toBe("transition_illegal");
  });

  it("markVerificationExpired: kun fra verified; expired er en no-op; en uverifisert kan ikke utløpe", async () => {
    const row = await newConn();
    expect(await code(registry.markVerificationExpired(A, row.connection_id, "system:connection_sweep"))).toBe("transition_illegal");
    await registry.recordVerification(A, row.connection_id, { outcome: "verified", expires_at: new Date(now.getTime() + 86_400_000) }, ACTOR);
    const res = await registry.markVerificationExpired(A, row.connection_id, "system:connection_sweep");
    expect(res.row.verification_status).toBe("expired");
    expect(res.row.verified_at).not.toBeNull();
    expect((await registry.markVerificationExpired(A, row.connection_id, "system:connection_sweep")).changed).toBe(false);
    expect((await events(row.connection_id)).slice(-1)).toEqual(["pending>pending:verification_expired:verification_expired"]);
  });
});

describe("F: nødbrems for hele organisasjonen og livssyklusfaktum", () => {
  it("applyToOrg: suspend/revoke alle levende (filter på miljø/connector/modus), ÉN som feiler stopper ikke resten, og rader som ikke lot seg tolke er IKKE nådd (unreadable)", async () => {
    const T = "tenant-bulk";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Bulk', 'business')", [T]);
    const a = await registry.register(regInput({ tenant_id: T, account_label: "b_one" }), ACTOR);
    const b = await registry.register(regInput({ tenant_id: T, account_label: "b_two", connector_id: "gmail", mode: "ai_provider", data_class: "PUBLIC_OR_LOW_SENSITIVITY" }), ACTOR);
    const c = await registry.register(regInput({ tenant_id: T, account_label: "b_three", environment: "staging" }), ACTOR);
    const d = await registry.register(regInput({ tenant_id: T, account_label: "b_four" }), ACTOR);
    await registry.revoke(T, d.connection_id, "owner_decision", ACTOR);
    const dry = await registry.applyToOrg({ tenant_id: T, action: "suspend", reason: "tenant_change", connector_id: "slack", environment: "prod" }, ACTOR);
    expect(dry).toEqual({ matched: 1, changed: 1, skipped: 0, failed: 0, unreadable: 0 });
    expect((await registry.get(T, a.connection_id))!.status).toBe("suspended");
    expect((await registry.get(T, c.connection_id))!.status).toBe("pending");
    const all = await registry.applyToOrg({ tenant_id: T, action: "revoke", reason: "tenant_change" }, ACTOR);
    expect(all).toEqual({ matched: 3, changed: 3, skipped: 0, failed: 0, unreadable: 0 });
    for (const row of [a, b, c, d]) expect((await registry.get(T, row.connection_id))!.status).toBe("revoked");
    expect((await registry.applyToOrg({ tenant_id: T, action: "revoke", reason: "tenant_change" }, ACTOR)).matched).toBe(0);
    // en rad som ikke lar seg tolke: ikke nådd, og de lesbare nås
    const e = await registry.register(regInput({ tenant_id: T, account_label: "b_five" }), ACTOR);
    await txn((cl) => cl.query("UPDATE service_connections SET created_at = 'infinity' WHERE connection_id = $1", [e.connection_id]), true);
    const f = await registry.register(regInput({ tenant_id: T, account_label: "b_six" }), ACTOR);
    const bad = await registry.applyToOrg({ tenant_id: T, action: "revoke", reason: "leak" }, ACTOR);
    expect(bad).toEqual({ matched: 1, changed: 1, skipped: 0, failed: 0, unreadable: 1 });
    expect((await registry.get(T, f.connection_id))!.status).toBe("revoked");
    expect(await code(registry.applyToOrg({ tenant_id: T, action: "revoke", reason: "verified" }, ACTOR))).toBe("OK");
  });

  it("applyToOrg: en uventet feil på ÉN tilkobling er failed (aldri skipped) og stopper aldri resten; en rad som ble endret underveis er skipped; en allerede suspendert rad er ikke en del av treffet", async () => {
    const T = "tenant-bulk2";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Bulk2', 'business')", [T]);
    const rows: ConnectionRow[] = [];
    for (const l of ["c_one", "c_two", "c_three", "c_four"]) rows.push(await registry.register(regInput({ tenant_id: T, account_label: l }), ACTOR));
    const parked = await registry.register(regInput({ tenant_id: T, account_label: "c_parked" }), ACTOR);
    await registry.suspend(T, parked.connection_id, "owner_decision", ACTOR);
    const parkedEvents = (await registry.events(T, parked.connection_id)).length;
    // kall 1 = listen; kall 2..5 = én endring per rad i opprettet-rekkefølge: rad 1 feiler (databasen er nede), rad 3 er tilbakekalt av noen andre rett før den endres
    const probe = probePool([2], async (n) => {
      if (n === 4) await registry.revoke(T, rows[2]!.connection_id, "owner_decision", ACTOR);
    });
    const flaky = new ConnectionRegistry(probe.pool, { catalog: testCatalog(), now: () => now });
    const out = await flaky.applyToOrg({ tenant_id: T, action: "suspend", reason: "tenant_change" }, ACTOR);
    expect(out).toEqual({ matched: 4, changed: 2, skipped: 1, failed: 1, unreadable: 0 });
    expect(probe.connects()).toBe(5);
    expect((await registry.get(T, rows[0]!.connection_id))!.status).toBe("pending");
    expect((await registry.get(T, rows[1]!.connection_id))!.status).toBe("suspended");
    expect((await registry.get(T, rows[2]!.connection_id))!.status).toBe("revoked");
    expect((await registry.get(T, rows[3]!.connection_id))!.status).toBe("suspended");
    expect((await registry.events(T, parked.connection_id)).length).toBe(parkedEvents);
  });

  it("et ugyldig connection_id når aldri databasen: connection_not_found uten en eneste tilkobling, for alle operasjoner", async () => {
    const probe = probePool();
    const reg = new ConnectionRegistry(probe.pool, { catalog: testCatalog(), now: () => now });
    for (const id of ["not-an-id", "", `conn_${"A".repeat(26)}`, "conn_short", `conn_${"z".repeat(27)}`]) {
      const calls = [
        reg.link(A, id, srefId(), ACTOR), reg.recordVerification(A, id, { outcome: "failed" }, ACTOR), reg.markVerificationExpired(A, id, ACTOR), reg.activate(A, id, ACTOR), reg.markDegraded(A, id, "verification_failed", ACTOR),
        reg.markRecovered(A, id, ACTOR), reg.suspend(A, id, "owner_decision", ACTOR), reg.resume(A, id, "owner_decision", ACTOR), reg.revoke(A, id, "owner_decision", ACTOR), reg.retire(A, id, "owner_decision", ACTOR)
      ];
      for (const call of calls) expect(await code(call), id).toBe("connection_not_found");
    }
    expect(probe.connects()).toBe(0);
  });

  it("connectionsRevoked (faktumet `connections_revoked`): sant kun når ingen tilkobling er i bruk eller suspendert og alle rader er lesbare", async () => {
    const T = "tenant-fact";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Fact', 'business')", [T]);
    expect(await registry.connectionsRevoked(T)).toEqual({ revoked: true, live: 0, unreadable: 0 });
    const a = await registry.register(regInput({ tenant_id: T, account_label: "f_one" }), ACTOR);
    expect(await registry.connectionsRevoked(T)).toEqual({ revoked: false, live: 1, unreadable: 0 });
    await registry.suspend(T, a.connection_id, "owner_decision", ACTOR);
    expect((await registry.connectionsRevoked(T)).revoked).toBe(false);
    await registry.revoke(T, a.connection_id, "owner_decision", ACTOR);
    expect(await registry.connectionsRevoked(T)).toEqual({ revoked: true, live: 0, unreadable: 0 });
    await registry.retire(T, a.connection_id, "owner_decision", ACTOR);
    expect((await registry.connectionsRevoked(T)).revoked).toBe(true);
    const b = await registry.register(regInput({ tenant_id: T, account_label: "f_two" }), ACTOR);
    await registry.revoke(T, b.connection_id, "owner_decision", ACTOR);
    await txn((cl) => cl.query("UPDATE service_connections SET created_at = 'infinity' WHERE connection_id = $1", [b.connection_id]), true);
    expect(await registry.connectionsRevoked(T)).toEqual({ revoked: false, live: 0, unreadable: 1 });
  });
});

describe("G: lesing er tolerant, og tenanter er isolert", () => {
  it("en forgiftet frist leses som utløpt (fail closed) og meldes; en rad som ikke lar seg tolke hoppes over av list og meldes; get gir row_invalid for den", async () => {
    const T = "tenant-poison";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Poison', 'business')", [T]);
    const ok = await registry.register(regInput({ tenant_id: T, account_label: "p_ok" }), ACTOR);
    const expired = await registry.register(regInput({ tenant_id: T, account_label: "p_exp" }), ACTOR);
    await registry.recordVerification(T, expired.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await txn((cl) => cl.query("UPDATE service_connections SET verification_expires_at = 'infinity' WHERE connection_id = $1", [expired.connection_id]), true);
    const broken = await registry.register(regInput({ tenant_id: T, account_label: "p_bad" }), ACTOR);
    await txn((cl) => cl.query("UPDATE service_connections SET status_changed_at = '-infinity' WHERE connection_id = $1", [broken.connection_id]), true);
    invalidInReports.length = 0;
    const rows = await registry.list(T);
    expect(rows.map((r) => r.connection_id).sort()).toEqual([ok.connection_id, expired.connection_id].sort());
    expect(rows.find((r) => r.connection_id === expired.connection_id)!.verification_expires_at).toBe(POISONED_EXPIRY_ISO);
    expect(invalidInReports).toEqual(expect.arrayContaining([
      { connection_id: expired.connection_id, kind: "time_invalid", columns: ["verification_expires_at"] }, { connection_id: broken.connection_id, kind: "row_invalid", columns: [] }
    ]));
    expect(JSON.stringify(invalidInReports)).not.toMatch(/p_bad|p_exp/);
    expect(await code(registry.get(T, broken.connection_id))).toBe("?");
    expect(await code(registry.revoke(T, broken.connection_id, "owner_decision", ACTOR))).toBe("row_invalid");
    // listfilter
    expect((await registry.list(T, { statuses: ["suspended"] })).length).toBe(0);
    expect((await registry.list(T, { connector_id: "slack", environment: "prod", mode: "organization_owned" })).length).toBe(2);
    expect((await registry.list(T, { mode: "ai_provider" })).length).toBe(0);
  });

  it("tenanter er isolert: en annen tenants id gir connection_not_found for alle operasjoner, og listen viser kun egne rader", async () => {
    const row = await activeConn();
    for (const op of [
      () => registry.link(B, row.connection_id, "sref_" + "a".repeat(26), ACTOR), () => registry.recordVerification(B, row.connection_id, { outcome: "failed" }, ACTOR), () => registry.activate(B, row.connection_id, ACTOR),
      () => registry.suspend(B, row.connection_id, "owner_decision", ACTOR), () => registry.revoke(B, row.connection_id, "owner_decision", ACTOR), () => registry.retire(B, row.connection_id, "owner_decision", ACTOR),
      () => registry.markDegraded(B, row.connection_id, "rotation_overdue", ACTOR)
    ]) expect(await code(op())).toBe("connection_not_found");
    expect(await registry.get(B, row.connection_id)).toBeNull();
    expect((await registry.list(B)).every((r) => r.tenant_id === B)).toBe(true);
    expect((await registry.get(A, row.connection_id))!.status).toBe("active");
  });

  it("hendelseshistorikken er komplett og lukket: hver hendelsestype som finnes er en av kontraktens typer", async () => {
    const rows = (await db.admin.query("SELECT DISTINCT event_type FROM service_connection_events")).rows.map((r) => r.event_type as string);
    for (const type of rows) expect((CONNECTION_EVENT_TYPES as readonly string[]).includes(type), type).toBe(true);
    expect(rows).toEqual(expect.arrayContaining(["registered", "activated", "suspended", "resumed", "revoked", "retired", "linked", "verified", "verification_failed", "degraded", "recovered", "verification_expired"]));
  });
});
