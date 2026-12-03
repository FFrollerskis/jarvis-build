import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SESSION_GRANT_TTL_MS, type IdpHealthSource, type IdpHealthState, type PolicyVersionSource } from "@jarvis/contracts";
import { OrgSessionIssueDenied, SessionGrantService, createPool, fingerprintPem, grantIdFromToken, runMigrations, withTenantTransaction, type SessionGrantIssueInput } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC3 K2/K4/K8: `SessionGrantService` med org-binding (flagget `JARVIS_MC_ORG_SESSIONS` gis som konstruktørvalg `orgSessions`).
 *  A. flagg AV = main: NØYAKTIG de samme SQL-setningene (whitespace-normalisert; kildefilen er uendret på AV-grenen), epoke/policy_version lagres aldri og leses aldri, og et grant MED epoke i databasen valideres som før.
 *  B. utstedelse (PÅ): epoken som lagres er den som gjaldt (ett oppslag, radlås), ikke-brukbart medlemskap/organisasjon nektes FØR noe skrives, IdP-degradert regel, policy_version.
 *  C. verify (PÅ): epoke-avvik = grant_membership_changed, org uten sesjonskapabilitet = grant_org_not_active, suspended/offboarding gir fortsatt sesjon, grant uten epoke som før, policy_version kun når satt, fail closed ved feil.
 *  D. samtidighet: medlemskap endres mellom utstedelse og første bruk, utstedelse bak en pågående endring, endring bak en pågående utstedelse, parallelle verify mot en epoke som endres midt i.
 *  E. revisjon: `session.org_grant_issued` uten token/grant_id/PII; avslag revideres med fast kode.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let off: SessionGrantService;
let on: SessionGrantService;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3-gb-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 8 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc3_gb LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc3_gb");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc3_gb", password: "pw2" });
  off = new SessionGrantService(app);
  on = new SessionGrantService(app, { orgSessions: true });
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface World { tenant: string; person: string; device: string; session: string; fingerprint: string }

const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

/** En tenant med et medlem (status/vindu/livssyklus som oppgitt), en enhet med ekte nøkkel og en aktiv sesjon: alt annet enn det som testes er i orden. */
async function world(opts: { status?: string; validFrom?: string; validTo?: string; lifecycle?: string | null } = {}): Promise<World> {
  seq += 1;
  const tenant = `t-mc3-gb-${seq}`;
  const person = `p-mc3-gb-${seq}`;
  const device = `d-mc3-gb-${seq}`;
  const session = `sess-mc3-gb-${seq}`;
  const pem = pemOf(generateKeyPairSync("ed25519"));
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  const status = opts.status ?? "active";
  const reason = status === "suspended" || status === "revoked" ? "'test'" : "NULL";
  await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, status, status_reason, valid_from, valid_to) VALUES ($1, $2, $3, ${reason}, ${opts.validFrom ?? "NULL"}, ${opts.validTo ?? "NULL"})`, [person, tenant, status]);
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`ms-${tenant}`, tenant]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [device, tenant, person, pem]);
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [session, tenant, person, device]);
  if (opts.lifecycle !== null && opts.lifecycle !== undefined) {
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, opts.lifecycle]);
  }
  return { tenant, person, device, session, fingerprint: fingerprintPem(pem) };
}

const input = (w: World, patch: Partial<SessionGrantIssueInput> = {}): SessionGrantIssueInput => ({
  tenant_id: w.tenant, person_id: w.person, device_id: w.device, session_id: w.session, memory_space: "personal", channel: "web", auth_strength: "signed", device_key_fingerprint: w.fingerprint, ...patch
});
const issue = (service: SessionGrantService, w: World, patch: Partial<SessionGrantIssueInput> = {}, nowMs = Date.now()) => withTenantTransaction(app, w.tenant, (client) => service.issueOn(client, input(w, patch), nowMs));
const epochOf = async (w: World): Promise<number> => Number((await admin.query("SELECT membership_epoch FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant])).rows[0].membership_epoch);
/** Setter organisasjonens tilstand direkte (admin-banen: DELETE + INSERT; INSERT-vakten gjelder kun runtime). Brukes for å teste tilstander som ellers krever karens og hendelser. */
const setLifecycle = async (w: World, state: string): Promise<void> => {
  await admin.query("DELETE FROM organizations WHERE tenant_id = $1", [w.tenant]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${w.tenant}`, w.tenant, state]);
};
const gridRow = async (token: string): Promise<{ membership_epoch: string | null; policy_version: number | null }> => (await admin.query("SELECT membership_epoch, policy_version FROM session_grants WHERE grant_id = $1", [grantIdFromToken(token)])).rows[0];
const auditRows = async (w: World, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown> }>> =>
  (await admin.query("SELECT decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [w.tenant, type])).rows;
const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/**
 * En pool som observerer hver SQL-setning på transaksjonsklienten (og tokenoppslaget på poolen), så et differensialtest kan sammenligne med main sine setninger, og som kan la setninger som matcher `failOn` feile (simulert databasefeil).
 * Klientens `query` og `release` gjenopprettes ved `release`, og ALLE argumenter sendes videre (pg bruker en callback-form internt): en pool-klient skal aldri forlates modifisert.
 */
function observedPool(real: pg.Pool, log: string[], failOn?: RegExp): pg.Pool {
  const textOf = (first: unknown): string => norm(typeof first === "string" ? first : (first as { text: string }).text);
  return {
    query: (...args: unknown[]) => { log.push(textOf(args[0])); return (real.query as (...a: unknown[]) => unknown)(...args); },
    connect: async () => {
      const client = await real.connect();
      const originalQuery = client.query;
      const originalRelease = client.release;
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        const text = textOf(args[0]);
        log.push(text);
        if (failOn !== undefined && failOn.test(text)) return Promise.reject(new Error("simulert databasefeil"));
        return (originalQuery as (...a: unknown[]) => unknown).apply(client, args);
      };
      (client as unknown as { release: unknown }).release = (err?: boolean | Error) => {
        (client as unknown as { query: unknown }).query = originalQuery;
        (client as unknown as { release: unknown }).release = originalRelease;
        return originalRelease.call(client, err);
      };
      return client;
    }
  } as unknown as pg.Pool;
}

const MAIN_INSERT = norm(`INSERT INTO session_grants
         (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel,
          auth_strength, device_key_fingerprint, issued_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0), to_timestamp($11 / 1000.0))`);
const MAIN_VERIFY_SELECT = norm(`SELECT g.person_id, g.device_id, g.session_id, g.memory_space, g.channel, g.auth_strength,
                g.device_key_fingerprint, g.revoked_at,
                (EXTRACT(EPOCH FROM g.expires_at) * 1000)::bigint AS expires_at_ms,
                d.public_key_pem, d.device_kind
           FROM session_grants g
           LEFT JOIN devices d ON d.device_id = g.device_id AND d.tenant_id = g.tenant_id
          WHERE g.grant_id = $1`);

const idp = (state: unknown): IdpHealthSource => ({ current: () => state as IdpHealthState });

describe("A: flagg AV er main (ordrett SQL; epoke og policy_version leses og skrives aldri)", () => {
  it("issueOn kjører NØYAKTIG main sin INSERT og skriver NULL i de to nye kolonnene, selv om medlemskapet er suspendert og org arkivert", async () => {
    const w = await world({ status: "suspended", lifecycle: "archived" });
    const log: string[] = [];
    // En ekte transaksjon med tenant-kontekst, men setningene loggføres.
    const issued = await withTenantTransaction(app, w.tenant, async (client) => {
      const logged = { query: (text: string, values?: unknown[]) => { log.push(norm(text)); return client.query(text, values); } } as unknown as pg.PoolClient;
      return off.issueOn(logged, input(w));
    });
    expect(log.filter((sql) => sql.includes("session_grants"))).toEqual([MAIN_INSERT]);
    expect(log.some((sql) => /person_tenants|organizations/.test(sql))).toBe(false);
    expect(await gridRow(issued.grant_token)).toEqual({ membership_epoch: null, policy_version: null });
    expect(Object.keys(issued).sort()).toEqual(["expires_at_ms", "grant_token"]);
    expect(await auditRows(w, "session.org_grant_issued")).toEqual([]);
    expect((await auditRows(w, "session_grant.issued")).length).toBe(1);
  });

  it("verify kjører NØYAKTIG main sine setninger (token-oppslag, BEGIN, kontekst, main sin SELECT, COMMIT) og ingen lesing av medlemskap/organisasjon/epoke", async () => {
    const w = await world();
    const { grant_token } = await issue(off, w);
    const log: string[] = [];
    const verified = await new SessionGrantService(observedPool(app, log)).verify(grant_token);
    expect(verified.ok).toBe(true);
    expect(log).toEqual(["SELECT jarvis_session_grant_tenant($1) AS tenant_id", "BEGIN", "SELECT set_config('jarvis.tenant_id', $1, true)", MAIN_VERIFY_SELECT, "COMMIT"]);
  });

  it("verified grant har NØYAKTIG main sine felt (ingen epoke, policyversjon eller nøkkelavtrykk)", async () => {
    const w = await world();
    const { grant_token } = await issue(off, w);
    const verified = await off.verify(grant_token);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(Object.keys(verified.grant).sort()).toEqual(["auth_strength", "channel", "device_id", "expires_at_ms", "memory_space", "person_id", "session_id", "tenant_id"]);
  });

  it("et grant som BÆRER en epoke i databasen valideres som før med flagget AV (epoken leses ikke): endret medlemskap gir fortsatt ok her", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    expect(Number((await gridRow(grant_token)).membership_epoch)).toBe(1);
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect((await off.verify(grant_token)).ok).toBe(true);
    expect(await on.verify(grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("utelatt, `false` og feiltolkede verdier for orgSessions er AV (kun eksakt `true` slår på)", async () => {
    const w = await world({ status: "suspended" });
    for (const value of [undefined, false, 0, "true", 1, null]) {
      const service = new SessionGrantService(app, { orgSessions: value as never });
      const { grant_token } = await issue(service, w);
      expect(await gridRow(grant_token), String(value)).toEqual({ membership_epoch: null, policy_version: null });
    }
  });
});

describe("B: utstedelse med org-binding (flagg PÅ)", () => {
  it("lagrer epoken som gjaldt (ett oppslag i samme transaksjon) og policy_version NULL (MC-7 fyller den)", async () => {
    const w = await world();
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect(await epochOf(w)).toBe(3);
    const issued = await issue(on, w);
    expect(await gridRow(issued.grant_token)).toEqual({ membership_epoch: "3", policy_version: null });
    expect(issued.expires_at_ms).toBeGreaterThan(Date.now());
  });

  it("utstedelsen leser medlemskapet og organisasjonen i ÉN setning (ett øyeblikksbilde, ingen radlås: runtime har ikke UPDATE på person_tenants), og INSERT-en bærer epoken", async () => {
    const w = await world();
    const log: string[] = [];
    await withTenantTransaction(app, w.tenant, async (client) => {
      const logged = { query: (text: string, values?: unknown[]) => { log.push(norm(text)); return client.query(text, values); } } as unknown as pg.PoolClient;
      await on.issueOn(logged, input(w));
    });
    const reads = log.filter((sql) => /person_tenants/.test(sql));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/organizations/);
    expect(reads[0]).not.toMatch(/FOR (SHARE|UPDATE|KEY SHARE|NO KEY UPDATE)/);
    expect(log.filter((sql) => /INSERT INTO session_grants/.test(sql)).every((sql) => /membership_epoch/.test(sql) && /policy_version/.test(sql))).toBe(true);
  });

  it.each([["invited"], ["suspended"], ["revoked"]])("medlemskap med status %s nektes FØR noe skrives (ingen grant, ingen audit-rad for utstedelse)", async (status) => {
    const w = await world({ status });
    const error = await issue(on, w).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect((error as OrgSessionIssueDenied).reason).toBe("unknown_membership");
    expect((error as OrgSessionIssueDenied).detail).toBe(`membership_${status}`);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [w.tenant])).rows[0].n).toBe(0);
    expect(await auditRows(w, "session_grant.issued")).toEqual([]);
    expect(await auditRows(w, "session.org_grant_issued")).toEqual([]);
  });

  it("medlemskap utenfor vinduet (ikke startet / utløpt) nektes; innenfor vinduet utstedes", async () => {
    const future = await world({ validFrom: "now() + interval '1 day'" });
    expect(((await issue(on, future).catch((err: unknown) => err)) as OrgSessionIssueDenied).detail).toBe("membership_not_started");
    const past = await world({ validFrom: "now() - interval '2 days'", validTo: "now() - interval '1 day'" });
    expect(((await issue(on, past).catch((err: unknown) => err)) as OrgSessionIssueDenied).detail).toBe("membership_expired");
    const inside = await world({ validFrom: "now() - interval '1 day'", validTo: "now() + interval '1 day'" });
    expect((await issue(on, inside)).grant_token).toMatch(/^grt_/);
  });

  it.each([["archived"], ["delete_pending"], ["deleted"]])("organisasjon i %s tar ikke imot sesjoner: nektes FØR noe skrives", async (lifecycle) => {
    const w = await world({ lifecycle });
    const error = (await issue(on, w).catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect(error.reason).toBe("unknown_membership");
    expect(error.detail).toBe(`org_${lifecycle}`);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [w.tenant])).rows[0].n).toBe(0);
  });

  it.each([["active"], ["suspended"], ["offboarding"]])("organisasjon i %s tar imot sesjoner (suspended/offboarding: kun lesing, skriveporten er MC-2s og uendret)", async (lifecycle) => {
    const w = await world({ lifecycle });
    expect((await issue(on, w)).grant_token).toMatch(/^grt_/);
  });

  it("medlemskap som ikke finnes nektes (ingen rad) - en person kan ikke få grant i en tenant hun ikke er medlem av", async () => {
    const w = await world();
    await admin.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    const error = (await issue(on, w).catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect(error.detail).toBe("membership_missing");
  });

  it("en tenant uten organisasjonsprofil (personlig) er upåvirket av livssyklusen", async () => {
    const w = await world({ lifecycle: null });
    expect((await issue(on, w)).grant_token).toMatch(/^grt_/);
  });

  it("utløpet er standard levetid (15 min), og et avledet grant kan aldri leve lenger enn kilden (expires_cap_ms)", async () => {
    const w = await world();
    const now = Date.now();
    const plain = await issue(on, w, {}, now);
    expect(plain.expires_at_ms).toBe(now + SESSION_GRANT_TTL_MS);
    const capped = await issue(on, w, { expires_cap_ms: now + 60_000 }, now);
    expect(capped.expires_at_ms).toBe(now + 60_000);
    const longer = await issue(on, w, { expires_cap_ms: now + 10 * SESSION_GRANT_TTL_MS }, now);
    expect(longer.expires_at_ms).toBe(now + SESSION_GRANT_TTL_MS);
    const dead = (await issue(on, w, { expires_cap_ms: now - 1 }, now).catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect(dead).toBeInstanceOf(OrgSessionIssueDenied);
    expect(dead.detail).toBe("source_grant_expired");
  });

  it("expires_cap_ms er ignorert med flagget AV (main har ikke feltet)", async () => {
    const w = await world();
    const now = Date.now();
    const result = await issue(off, w, { expires_cap_ms: now + 1_000 }, now);
    expect(result.expires_at_ms).toBe(now + SESSION_GRANT_TTL_MS);
  });
});

describe("B2: IdP-degradert regel ved utstedelse (HF3 §14.2)", () => {
  it("frisk IdP (og ingen kilde): alle styrker utstedes", async () => {
    const w = await world();
    for (const strength of ["passive", "active", "signed"] as const) expect((await issue(on, w, { auth_strength: strength })).grant_token, strength).toMatch(/^grt_/);
    const healthy = new SessionGrantService(app, { orgSessions: true, idpHealth: idp("healthy") });
    expect((await issue(healthy, w)).grant_token).toMatch(/^grt_/);
  });

  it.each([["degraded_short"], ["degraded_long"], ["ukjent"], [undefined], [null]])("IdP %j: ny `signed`-sesjon nektes (idp_degraded), `active`/`passive` utstedes", async (state) => {
    const w = await world();
    const service = new SessionGrantService(app, { orgSessions: true, idpHealth: idp(state) });
    const error = (await issue(service, w, { auth_strength: "signed" }).catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect(error.reason).toBe("idp_degraded");
    expect(error.detail).toBe("idp_degraded_new_high_risk_session");
    expect((await issue(service, w, { auth_strength: "active" })).grant_token).toMatch(/^grt_/);
    expect((await issue(service, w, { auth_strength: "passive" })).grant_token).toMatch(/^grt_/);
  });

  it("en IdP-kilde som kaster eller ikke svarer regnes som degraded_long (fail closed)", async () => {
    const w = await world();
    const throwing = new SessionGrantService(app, { orgSessions: true, idpHealth: { current: () => { throw new Error("nede"); } } });
    expect(((await issue(throwing, w).catch((err: unknown) => err)) as OrgSessionIssueDenied).reason).toBe("idp_degraded");
    const rejecting = new SessionGrantService(app, { orgSessions: true, idpHealth: { current: () => Promise.reject(new Error("nede")) } });
    expect(((await issue(rejecting, w).catch((err: unknown) => err)) as OrgSessionIssueDenied).reason).toBe("idp_degraded");
  });

  it("flagg AV: IdP-kilden leses aldri (en degradert kilde endrer ingenting)", async () => {
    const w = await world();
    let reads = 0;
    const service = new SessionGrantService(app, { idpHealth: { current: () => { reads += 1; return "degraded_long"; } } });
    expect((await issue(service, w)).grant_token).toMatch(/^grt_/);
    expect(reads).toBe(0);
  });
});

describe("B3: policy_version (MC-7 fyller den; MC-3 lagrer og sammenligner kun når satt)", () => {
  it("uten kilde lagres NULL; med en kilde lagres versjonen kilden oppgir for tenanten", async () => {
    const w = await world();
    expect((await gridRow((await issue(on, w)).grant_token)).policy_version).toBeNull();
    const source: PolicyVersionSource = { current: async (tenant) => (tenant === w.tenant ? 7 : null) };
    const service = new SessionGrantService(app, { orgSessions: true, policyVersion: source });
    expect((await gridRow((await issue(service, w)).grant_token)).policy_version).toBe(7);
    const none = new SessionGrantService(app, { orgSessions: true, policyVersion: { current: async () => null } });
    expect((await gridRow((await issue(none, w)).grant_token)).policy_version).toBeNull();
  });

  it("en kilde som kaster nekter utstedelsen (fail closed: vi vet ikke hvilken policy grantet gjelder under)", async () => {
    const w = await world();
    const service = new SessionGrantService(app, { orgSessions: true, policyVersion: { current: async () => { throw new Error("nede"); } } });
    const error = (await issue(service, w).catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect(error.detail).toBe("policy_version_unavailable");
  });
});

describe("C: verify med org-binding (flagg PÅ)", () => {
  it("uendret medlemskap: ok, og det verifiserte grantet bærer epoken og nøkkelavtrykket (kun med flagget PÅ)", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    const verified = await on.verify(grant_token);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.grant.membership_epoch).toBe(1);
    expect(verified.grant.device_key_fingerprint).toBe(w.fingerprint);
    expect("policy_version" in verified.grant).toBe(false);
  });

  it.each([
    ["status endret", "UPDATE person_tenants SET status = 'suspended', status_reason = 'test'"],
    ["roller endret", "UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor']"],
    ["grenser endret", "UPDATE person_tenants SET limits = '{\"approval_limit_minor\": 100, \"approval_currency\": \"NOK\"}'::jsonb"],
    ["vindu endret", "UPDATE person_tenants SET valid_to = now() + interval '30 days'"]
  ])("%s => epoken økes og grantet gir grant_membership_changed (intern grunn), revidert med fast detalj", async (_name, sql) => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    await admin.query(`${sql} WHERE person_id = $1 AND tenant_id = $2`, [w.person, w.tenant]);
    expect(await epochOf(w)).toBe(2);
    expect(await on.verify(grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
    const rows = await auditRows(w, "session_grant.denied");
    expect(rows.at(-1)).toMatchObject({ decision: "DENY", reason: "grant_membership_changed" });
  });

  it("en UPDATE uten reell endring øker ikke epoken, og grantet gjelder fortsatt", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    await admin.query("UPDATE person_tenants SET status = status WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect(await epochOf(w)).toBe(1);
    expect((await on.verify(grant_token)).ok).toBe(true);
  });

  it("raden slettet (admin): grant_membership_changed", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    await admin.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect(await on.verify(grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("vinduet utløper uten at noen rad endres (epoken er den samme): grant_membership_changed", async () => {
    const w = await world({ validTo: "now() + interval '3 seconds'" });
    const { grant_token } = await issue(on, w);
    expect((await on.verify(grant_token)).ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 3_400));
    expect(await epochOf(w)).toBe(1);
    expect(await on.verify(grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it.each([["archived"], ["delete_pending"], ["deleted"]])("organisasjonen går til %s etter utstedelsen: grant_org_not_active", async (lifecycle) => {
    const w = await world({ lifecycle: "active" });
    const { grant_token } = await issue(on, w);
    expect((await on.verify(grant_token)).ok).toBe(true);
    await setLifecycle(w, lifecycle);
    expect(await on.verify(grant_token)).toEqual({ ok: false, reason: "grant_org_not_active" });
    const row = (await auditRows(w, "session_grant.denied")).at(-1);
    expect(row).toMatchObject({ decision: "DENY", reason: "grant_org_not_active", payload: { detail: "org_not_session_capable" } });
  });

  it("suspended og offboarding gir fortsatt sesjon (kun lesing; MC-2-skriveporten gjelder uendret)", async () => {
    const w = await world({ lifecycle: "active" });
    const { grant_token } = await issue(on, w);
    for (const state of ["suspended", "offboarding", "active"]) {
      await setLifecycle(w, state);
      expect((await on.verify(grant_token)).ok, state).toBe(true);
    }
  });

  it("et grant UTEN epoke (utstedt før eller med flagget AV) valideres som før med flagget PÅ, også om medlemskapet siden er endret", async () => {
    const w = await world();
    const { grant_token } = await issue(off, w);
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    const verified = await on.verify(grant_token);
    expect(verified.ok).toBe(true);
    if (verified.ok) expect("membership_epoch" in verified.grant).toBe(false);
  });

  it("revidert grunn og tidligere kontroller er uendret: utløpt og tilbakekalt gir de gamle grunnene FØR epoken vurderes", async () => {
    const w = await world();
    const expired = await issue(on, w, {}, Date.now() - SESSION_GRANT_TTL_MS - 5_000);
    expect(await on.verify(expired.grant_token)).toEqual({ ok: false, reason: "grant_expired" });
    const revoked = await issue(on, w);
    await admin.query("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [grantIdFromToken(revoked.grant_token)]);
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect(await on.verify(revoked.grant_token)).toEqual({ ok: false, reason: "grant_revoked" });
  });

  it("policy_version satt i grantet: lik versjon ok; annen, ingen policy, kilde som kaster eller ingen kilde = grant_policy_version_changed (fail closed)", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    await admin.query("UPDATE session_grants SET policy_version = 4 WHERE grant_id = $1", [grantIdFromToken(grant_token)]);
    const make = (current: PolicyVersionSource["current"] | undefined) => new SessionGrantService(app, { orgSessions: true, ...(current === undefined ? {} : { policyVersion: { current } }) });
    expect((await make(async () => 4).verify(grant_token)).ok).toBe(true);
    const verified = await make(async () => 4).verify(grant_token);
    if (verified.ok) expect(verified.grant.policy_version).toBe(4);
    const denied = { ok: false, reason: "grant_policy_version_changed" };
    expect(await make(async () => 5).verify(grant_token)).toEqual(denied);
    expect(await make(async () => null).verify(grant_token)).toEqual(denied);
    expect(await make(async () => { throw new Error("nede"); }).verify(grant_token)).toEqual(denied);
    expect(await make(undefined).verify(grant_token)).toEqual(denied);
  });

  it("et grant uten policy_version er upåvirket av en policy-kilde (kilden leses ikke engang)", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    let reads = 0;
    const service = new SessionGrantService(app, { orgSessions: true, policyVersion: { current: async () => { reads += 1; return 9; } } });
    expect((await service.verify(grant_token)).ok).toBe(true);
    expect(reads).toBe(0);
  });

  it("FAIL CLOSED ved feil: kaster oppslaget (databasefeil), gir verify aldri ok", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    const result = await new SessionGrantService(observedPool(app, [], /person_tenants/), { orgSessions: true }).verify(grant_token).then((v) => v, (err: unknown) => err);
    expect(result instanceof Error).toBe(true);
    // og poolen er uskadd etterpå (ingen klient forlatt modifisert)
    expect((await on.verify(grant_token)).ok).toBe(true);
  });

  it("ukjente, tomme og malformede token er uendret (grant_malformed / grant_not_found)", async () => {
    expect(await on.verify("")).toEqual({ ok: false, reason: "grant_malformed" });
    expect(await on.verify(42)).toEqual({ ok: false, reason: "grant_malformed" });
    expect(await on.verify("grt_finnes_ikke")).toEqual({ ok: false, reason: "grant_not_found" });
  });
});

describe("D: samtidighet", () => {
  it("medlemskapet endres MELLOM utstedelse og første bruk: første verify nekter", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect(await on.verify(grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("en suspensjon som er COMMITTET før utstedelsen leser medlemskapet nektes (ingen grant); en som ennå ikke er committet gir et grant bundet til den COMMITTEDE epoken, som verify nekter i det suspensjonen committer", async () => {
    const committed = await world();
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [committed.person, committed.tenant]);
    expect(((await issue(on, committed).catch((err: unknown) => err)) as OrgSessionIssueDenied).detail).toBe("membership_suspended");

    const w = await world();
    const tx = await admin.connect();
    let token = "";
    try {
      await tx.query("BEGIN");
      await tx.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      // Ingen radlås: utstedelsen blokkerer ikke bak en pågående endring, men leser det som er committet (epoke 1, aktivt).
      token = (await issue(on, w)).grant_token;
      expect(Number((await gridRow(token)).membership_epoch)).toBe(1);
      expect((await on.verify(token)).ok).toBe(true);
      await tx.query("COMMIT");
    } finally {
      tx.release();
    }
    // I det øyeblikket suspensjonen er committet er grantet dødt: en utstedelse kan ALDRI overleve en endring som kom etter lesingen.
    expect(await on.verify(token)).toEqual({ ok: false, reason: "grant_membership_changed" });
    expect(await epochOf(w)).toBe(2);
  });

  it("en endring som committer MELLOM utstedelsens lesing og dens commit gir et grant bundet til den GAMLE epoken (aldri den nye): verify nekter det rett etter commit", async () => {
    const w = await world();
    const client = await app.connect();
    let token = "";
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [w.tenant]);
      token = (await on.issueOn(client, input(w))).grant_token;
      await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      expect(await epochOf(w)).toBe(2);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(Number((await gridRow(token)).membership_epoch)).toBe(1);
    expect(await on.verify(token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("parallelle verify mot en epoke som endres midt i: før commit ser alle ok, etter commit nekter ALLE (ingen ok etter endringen)", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    const tx = await admin.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      const before = await Promise.all(Array.from({ length: 6 }, () => on.verify(grant_token)));
      expect(before.every((r) => r.ok)).toBe(true); // endringen er ikke committet: databasen sier fortsatt epoke 1
      await tx.query("COMMIT");
    } finally {
      tx.release();
    }
    const after = await Promise.all(Array.from({ length: 12 }, () => on.verify(grant_token)));
    expect(after.every((r) => !r.ok && r.reason === "grant_membership_changed")).toBe(true);
  });

  it("to samtidige utstedelser for samme medlem får samme epoke og begge virker; en endring etterpå dreper begge", async () => {
    const w = await world();
    const [a, b] = await Promise.all([issue(on, w), issue(on, w)]);
    expect((await gridRow(a.grant_token)).membership_epoch).toBe("1");
    expect((await gridRow(b.grant_token)).membership_epoch).toBe("1");
    expect((await on.verify(a.grant_token)).ok && (await on.verify(b.grant_token)).ok).toBe(true);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect((await on.verify(a.grant_token)).ok || (await on.verify(b.grant_token)).ok).toBe(false);
  });
});

describe("E: revisjon (K10)", () => {
  it("session.org_grant_issued har faste felt og aldri token, grant_id, nøkkelavtrykk eller klartekst-ID-er utover det revisjonsraden allerede har", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w, { channel: "desktop" });
    const [row] = await auditRows(w, "session.org_grant_issued");
    expect(row).toBeDefined();
    expect(row?.decision).toBe("ALLOW");
    expect(Object.keys(row?.payload ?? {}).sort()).toEqual(["channel", "expires_at_ms", "idp_state", "membership_epoch", "memory_space", "origin", "policy_version"]);
    expect(row?.payload).toMatchObject({ channel: "desktop", memory_space: "personal", membership_epoch: 1, policy_version: null, idp_state: "healthy", origin: "device_proof" });
    const text = JSON.stringify(row);
    expect(text).not.toContain(grant_token);
    expect(text).not.toContain(grantIdFromToken(grant_token));
    expect(text).not.toContain(w.fingerprint);
    expect(text).not.toContain(w.person);
    // den eksisterende raden er uendret i form (ingen nye nøkler)
    const [legacy] = await auditRows(w, "session_grant.issued");
    expect(Object.keys(legacy?.payload ?? {}).sort()).toEqual(["channel", "expires_at_ms", "memory_space"]);
  });

  it("verify-avslaget for en org-grunn bærer en fast detalj og ingen token", async () => {
    const w = await world();
    const { grant_token } = await issue(on, w);
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    await on.verify(grant_token);
    const row = (await auditRows(w, "session_grant.denied")).at(-1);
    expect(row).toMatchObject({ decision: "DENY", reason: "grant_membership_changed", payload: { detail: "membership_suspended" } });
    expect(JSON.stringify(row)).not.toContain(grant_token);
  });
});
