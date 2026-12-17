import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceEnrollmentService, DeviceService, IdentityService, MessageStore, OrgSessionService, SessionGrantService, SessionService, VoiceSessionAuthority,
  createPool, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ownerStepUpDenial } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";

/**
 * WP-MC3 fiks-runde 1: HTTP-egenskaper ved `POST /session/switch-org` og `GET /me/memberships` som ingen eldre test låste. EKTE `createApiServer()` + EKTE Postgres (runtime-rolle, RLS).
 *  A. `Cache-Control: no-store` + `Pragma: no-cache` på ALLE svar rutene selv sender (200, 401, 403): et grant eller en organisasjonsliste skal aldri bufres.
 *  B. Bearer-lengde (512 tegn er grensen) og Bearer-former som aldri godtas.
 *  C. tampering: ingen kombinasjon av identitets-/tenantfelt i kropp, URL eller header kan nå tjenesten eller bytte tenant (tjenesten kalles ALDRI; en spion teller).
 *  D. svaret fra medlemskapslisten har nøyaktig de tillatte feltene og lekker ingenting.
 */
const PERSON = "person-fix1h";
const STRANGER = "person-fix1h-stranger";
const T_A = "tenant-fix1h-a";
const T_B = "tenant-fix1h-b";
const T_X = "tenant-fix1h-x"; // ekstern
const T_REV = "tenant-fix1h-revoked";
const T_ARCH = "tenant-fix1h-archived";
const T_F = "tenant-fix1h-foreign";
const T_SUSP = "tenant-fix1h-suspended-member";
const T_SENS = "tenant-fix1h-sens";
const devs: Record<string, string> = {};

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let keyPair: ReturnType<typeof generateKeyPairSync>;
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

interface Harness {
  baseUrl: string;
  server: ReturnType<typeof createApiServer>;
  calls: unknown[];
}

async function startHarness(opts: { spy?: boolean } = {}): Promise<Harness> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  const gateway = new ModelGateway({ pool: appPool, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(appPool);
  const worker = new InProcessWorker(queue);
  const identity = new IdentityService(appPool, { membershipV2: true });
  const sessions = new SessionService(appPool);
  const devices = new DeviceService(appPool);
  const grants = new SessionGrantService(appPool, { orgSessions: true });
  const authorityDeps = { pool: appPool, devices, sessions, identity, grants };
  const real = new OrgSessionService({ pool: appPool, devices, sessions, identity, grants, stepUpSatisfied: (id) => ownerStepUpDenial(id) === undefined });
  const calls: unknown[] = [];
  const service = opts.spy === true
    ? ({ switchOrg: async (req: unknown) => { calls.push(req); return real.switchOrg(req as never); }, listMemberships: async (id: unknown) => { calls.push({ list: id }); return real.listMemberships(id as never); } } as unknown as OrgSessionService)
    : real;
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants,
    enrollment: new DeviceEnrollmentService({ pool: appPool, devices, grants }),
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    executive: { gateway: { execute: async () => ({ ok: true, data: {} }) } as never },
    policy, worker,
    tasks: new TaskService(appPool, queue, policy),
    conversation: new ConversationEngine({ messages: new MessageStore(appPool), context: new ContextBuilder(appPool), gateway, tasks: new TaskService(appPool, queue, policy), worker, trace }),
    orgSessions: { service }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls };
}

let h: Harness;
let spy: Harness;

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3fix1h-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_fix1h LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_fix1h");
  keyPair = generateKeyPairSync("ed25519");
  const publicPem = pem(keyPair);
  await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Person'), ($2, 'Fremmed')", [PERSON, STRANGER]);
  for (const t of [T_A, T_B, T_X, T_REV, T_ARCH, T_F, T_SUSP, T_SENS]) {
    await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, 'business')", [t, `Navn ${t}`]);
    await adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${t}`, t]);
  }
  const members: Array<[string, string, string | null]> = [[T_A, "active", null], [T_B, "active", null], [T_X, "active", null], [T_REV, "revoked", "test"], [T_ARCH, "active", null], [T_SUSP, "suspended", "test"], [T_SENS, "active", null]];
  for (const [t, status, reason] of members) {
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, $3, $4)", [PERSON, t, status, reason]);
    devs[t] = `dev-${t}`;
    await adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [devs[t], t, PERSON, publicPem]);
  }
  await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [STRANGER, T_F]);
  await adminPool.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-a', $1, 'A', 'owner_controlled'), ('o-b', $2, 'B', 'owner_controlled'), ('o-x', $3, 'X', 'external')", [T_A, T_B, T_X]);
  await adminPool.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ('o-arch', $1, 'ARCH', 'owner_controlled', 'archived')", [T_ARCH]);
  // En organisasjon med felt som ALDRI skal nå klienten (verdiene er oppdiktede markører, bygget for testen; tieren er en verdi i det lukkede vokabularet fra WP-MC4b, så kanarien er `elevated` + nøkkelnavnet).
  await adminPool.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, legal_name, registration_id, jurisdiction, security_tier) VALUES ('o-sens', $1, 'SENS', 'owner_controlled', 'Markor Juridisk Navn', 'MARKOR-REG-1', 'NO', 'elevated')", [T_SENS]);
  await adminPool.query("UPDATE person_tenants SET limits = '{\"max_spend\": 987654, \"note\": \"LIMITSMARKOR\"}'::jsonb WHERE person_id = $1 AND tenant_id = $2", [PERSON, T_SENS]);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_fix1h", password: "pw2" });
  h = await startHarness();
  spy = await startHarness({ spy: true });
}, 300_000);

afterAll(async () => {
  for (const x of [h, spy]) if (x) await new Promise<void>((resolve) => x.server.close(() => resolve()));
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

interface Reply { status: number; text: string; body: Record<string, unknown>; headers: Record<string, string> }
async function raw(base: string, method: string, path: string, opts: { body?: unknown; rawBody?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(opts.body !== undefined || opts.rawBody !== undefined ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) },
    ...(opts.rawBody !== undefined ? { body: opts.rawBody } : opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {})
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* ikke json */ }
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, text, body, headers };
}
const call = (x: Harness, method: string, path: string, opts: Parameters<typeof raw>[3] = {}): Promise<Reply> => raw(x.baseUrl, method, path, opts);

async function authorize(x: Harness, tenant: string): Promise<string> {
  const issued = await call(x, "POST", "/devices/challenge", { body: { device_id: devs[tenant], purpose: "session" } });
  const challenge = issued.body["challenge"] as string;
  const evidence = { person_id: PERSON, tenant_id: tenant, device_id: devs[tenant], memory_space: "business", device_proof: { challenge, signature: signDeviceProof(keyPair.privateKey, { purpose: "session", challenge }) } };
  const r = await call(x, "POST", "/session/authorize", { body: { channel: "web", ...evidence } });
  if (r.status !== 200) throw new Error(`authorize_failed:${r.status}:${r.text}`);
  return (r.body["grant"] as { grant_token: string }).grant_token;
}
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

describe("A: Cache-Control: no-store og Pragma: no-cache på alle svar rutene selv sender", () => {
  it("200, 401 og 403 fra /me/memberships og 200 og 403 fra /session/switch-org", async () => {
    const token = await authorize(h, T_A);
    const replies: Record<string, Reply> = {
      memberships_200: await call(h, "GET", "/me/memberships", { headers: bearer(token) }),
      memberships_401: await call(h, "GET", "/me/memberships"),
      memberships_403: await call(h, "GET", "/me/memberships", { headers: bearer("grt_ugyldig") }),
      switch_403_grant: await call(h, "POST", "/session/switch-org", { body: { grant_token: "grt_ugyldig", target_tenant_id: T_B } }),
      switch_403_denied: await call(h, "POST", "/session/switch-org", { body: { grant_token: token, target_tenant_id: "tenant-finnes-ikke" } }),
      switch_200: await call(h, "POST", "/session/switch-org", { body: { grant_token: token, target_tenant_id: T_B } })
    };
    expect(Object.fromEntries(Object.entries(replies).map(([k, r]) => [k, r.status]))).toEqual({
      memberships_200: 200, memberships_401: 401, memberships_403: 403, switch_403_grant: 403, switch_403_denied: 403, switch_200: 200
    });
    for (const [name, r] of Object.entries(replies)) {
      expect(r.headers["cache-control"], name).toBe("no-store");
      expect(r.headers["pragma"], name).toBe("no-cache");
    }
  });
});

describe("B: Bearer-lengde og Bearer-former", () => {
  it("512 tegn er den lengste godtatte token-lengden (går videre til grant-verifisering: 403), 513 gir 401 grant_required, tomt gir 401", async () => {
    const at512 = await call(h, "GET", "/me/memberships", { headers: bearer("a".repeat(512)) });
    expect([at512.status, at512.body["error"]]).toEqual([403, "identity_denied"]);
    const at513 = await call(h, "GET", "/me/memberships", { headers: bearer("a".repeat(513)) });
    expect([at513.status, at513.body["error"]]).toEqual([401, "grant_required"]);
    const at1 = await call(h, "GET", "/me/memberships", { headers: bearer("a") });
    expect([at1.status, at1.body["error"]]).toEqual([403, "identity_denied"]);
    const empty = await call(h, "GET", "/me/memberships", { headers: { authorization: "Bearer " } });
    expect([empty.status, empty.body["error"]]).toEqual([401, "grant_required"]);
  });

  it("former som aldri godtas: to mellomrom, små bokstaver, etterhengt komma, annen ordning, token i spørringen", async () => {
    const token = await authorize(h, T_A);
    const tries: Array<[string, Record<string, string>, string, number]> = [
      ["to mellomrom", { authorization: `Bearer  ${token}` }, "", 401],
      ["små bokstaver", { authorization: `bearer ${token}` }, "", 401],
      ["etterhengt komma", { authorization: `Bearer ${token},` }, "", 401],
      ["annen ordning", { authorization: `Basic ${token}` }, "", 401],
      ["token i spørringen og i headeren", { authorization: `Bearer ${token}` }, `?grant_token=${token}`, 400],
      ["token kun i spørringen", {}, `?grant_token=${token}`, 400]
    ];
    for (const [name, headers, q, expected] of tries) {
      const r = await call(h, "GET", `/me/memberships${q}`, { headers });
      expect(r.status, name).toBe(expected);
    }
    // kontroll: den samme tokenen i riktig form virker
    expect((await call(h, "GET", "/me/memberships", { headers: bearer(token) })).status).toBe(200);
  });
});

describe("C: tampering kan aldri nå tjenesten eller bytte tenant", () => {
  it("hvert identitets-/tenantfelt (og varianter av nøkkelnavn) i kroppen gir 400 FØR tjenesten, og tjenesten kalles ALDRI", async () => {
    const token = await authorize(spy, T_A);
    spy.calls.length = 0;
    const keys = [
      "tenant_id", "person_id", "device_id", "session_id", "memory_space", "memory_space_id", "channel", "auth_strength", "delegation_id", "owner_person_id", "actor_person_id", "identity",
      "Tenant_Id", "tenant_id ", " tenant_id", "TENANT_ID", "tenantId", "org", "slug", "x-tenant-id", "target_tenant_id2", "__proto__", "constructor", "prototype", "toString", "target_org_id", "org_id"
    ];
    const seen: string[] = [];
    for (const key of keys) {
      const rawBody = `{"grant_token":${JSON.stringify(token)},"target_tenant_id":${JSON.stringify(T_B)},${JSON.stringify(key)}:${JSON.stringify(T_B)}}`;
      const r = await call(spy, "POST", "/session/switch-org", { rawBody });
      seen.push(`${key}=>${r.status}`);
      expect([400, 401], key).toContain(r.status);
    }
    for (const q of [`?tenant_id=${T_B}`, `?target_tenant_id=${T_B}`, "?a=1", `?%74enant_id=${T_B}`]) {
      const r = await call(spy, "POST", `/session/switch-org${q}`, { body: { grant_token: token, target_tenant_id: T_B } });
      seen.push(`${q}=>${r.status}`);
      expect(r.status, q).toBe(400);
    }
    expect(seen.length).toBe(keys.length + 4);
    expect(spy.calls.length).toBe(0);
  });

  it("__proto__ som egen nøkkel i JSON-kroppen avvises FØR tjenesten", async () => {
    const token = await authorize(spy, T_A);
    spy.calls.length = 0;
    const r = await call(spy, "POST", "/session/switch-org", { rawBody: `{"grant_token":${JSON.stringify(token)},"target_tenant_id":${JSON.stringify(T_B)},"__proto__":{"tenant_id":"${T_B}"}}` });
    expect(r.status).toBe(400);
    expect(spy.calls.length).toBe(0);
  });

  it("header- og cookie-variasjon endrer ikke utfallet: identiteten kommer kun fra grantet", async () => {
    const token = await authorize(h, T_A);
    const evil = await call(h, "POST", "/session/switch-org", {
      body: { grant_token: token, target_tenant_id: T_B },
      headers: { "x-tenant-id": T_X, "x-forwarded-host": T_X, cookie: `tenant_id=${T_X}; org=${T_X}`, "x-org-id": T_X }
    });
    expect(evil.status).toBe(200);
    expect((evil.body["grant"] as { tenant_id: string }).tenant_id).toBe(T_B);
    const listing = await call(h, "GET", "/me/memberships", { headers: { ...bearer(token), "x-tenant-id": T_X, cookie: `tenant_id=${T_X}` } });
    expect(listing.status).toBe(200);
    const current = (listing.body["data"] as { memberships: Array<{ tenant_id: string; current: boolean }> }).memberships.filter((m) => m.current).map((m) => m.tenant_id);
    expect(current).toEqual([T_A]);
  });

  it("metode- og stivarianter faller til 404 (ingen alternative inngangsdører)", async () => {
    const token = await authorize(h, T_A);
    const statuses: Record<string, number> = {};
    for (const [m, p] of [["GET", "/session/switch-org"], ["POST", "/me/memberships"], ["HEAD", "/me/memberships"], ["GET", "/me/memberships/"], ["GET", "/me/Memberships"], ["POST", "/session/switch-org/"], ["PUT", "/session/switch-org"], ["GET", "//me/memberships"]] as const) {
      statuses[`${m} ${p}`] = (await call(h, m, p, { headers: bearer(token) })).status;
    }
    for (const [name, status] of Object.entries(statuses)) expect(status, name).toBe(404);
  });
});

describe("E: ugyldig streng i kroppen gir 400 FØR tjenesten kalles (aldri 500, aldri en rå databasefeil)", () => {
  const text = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);
  const targetVariants = (): Array<[string, string]> => [
    ["NUL til slutt", `${T_B}${text(0)}`],
    ["NUL midt i", `x${text(0)}${T_B}`],
    ["NUL alene", text(0)],
    ["mellomrom til slutt", `${T_B} `],
    ["mellomrom først", ` ${T_B}`],
    ["store bokstaver", T_B.toUpperCase()],
    ["kombinerende tegn (NFD)", `${T_B}${text(0x301)}`],
    ["løs surrogat", `${T_B}${String.fromCharCode(0xd800)}`],
    ["linjeskift", `${T_B}${text(10)}`],
    ["tabulator", `${T_B}${text(9)}`],
    ["DEL", `${T_B}${text(0x7f)}`],
    ["C1 (NEL)", `${T_B}${text(0x85)}`],
    ["linjeskille", `${T_B}${text(0x2028)}`],
    ["SQL-aktig", `${T_B}' OR '1'='1`],
    ["__proto__", "__proto__"],
    ["for lang", "x".repeat(300)],
    ["for kort", "a"]
  ];

  it("target_tenant_id: hver variant gir 400 (reason target_tenant_id), tjenesten kalles 0 ganger, ingen avslagsrad skrives, og svaret er aldri 500", async () => {
    const token = await authorize(spy, T_A);
    spy.calls.length = 0;
    const before = (await adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied'", [T_A])).rows[0].n as number;
    const seen: Record<string, string> = {};
    for (const [name, value] of targetVariants()) {
      const r = await call(spy, "POST", "/session/switch-org", { rawBody: JSON.stringify({ grant_token: token, target_tenant_id: value }) });
      seen[name] = `${r.status}:${String(r.body["reason"])}`;
    }
    expect(Object.values(seen).every((v) => v === "400:target_tenant_id"), JSON.stringify(seen)).toBe(true);
    expect(spy.calls.length).toBe(0);
    expect((await adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied'", [T_A])).rows[0].n).toBe(before);
  });

  it("en gyldig form som ikke finnes er fortsatt et vanlig avslag (403 switch_denied, tjenesten kalt, ÉN avslagsrad med switch_ref), ikke 400 og ikke 500", async () => {
    const token = await authorize(spy, T_A);
    spy.calls.length = 0;
    const before = (await adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied'", [T_A])).rows[0].n as number;
    const r = await call(spy, "POST", "/session/switch-org", { body: { grant_token: token, target_tenant_id: "tenant-finnes-ikke-fix1h" } });
    expect([r.status, r.body["error"]]).toEqual([403, "switch_denied"]);
    expect(spy.calls.length).toBe(1);
    const rows = (await adminPool.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied' ORDER BY audit_id DESC LIMIT 1", [T_A])).rows;
    expect(String((rows[0].payload as Record<string, unknown>)["switch_ref"])).toMatch(/^[0-9a-f]{16}$/);
    expect((await adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied'", [T_A])).rows[0].n).toBe(before + 1);
  });

  it("grant_token med kontrolltegn, NUL eller ugyldig Unicode gir 400 (reason grant_token) FØR noe verifiseres; et vanlig ukjent token er fortsatt 403", async () => {
    spy.calls.length = 0;
    for (const [name, token] of [["NUL", `grt_${text(0)}abc`], ["linjeskift", `grt_abc${text(10)}`], ["DEL", `grt_${text(0x7f)}`], ["løs surrogat", `grt_${String.fromCharCode(0xdc00)}`], ["C1", `grt_${text(0x9f)}x`]] as const) {
      const r = await call(spy, "POST", "/session/switch-org", { rawBody: JSON.stringify({ grant_token: token, target_tenant_id: T_B }) });
      expect([name, r.status, r.body["reason"]], name).toEqual([name, 400, "grant_token"]);
    }
    expect(spy.calls.length).toBe(0);
    const unknown = await call(spy, "POST", "/session/switch-org", { body: { grant_token: "grt_ukjent_men_ren", target_tenant_id: T_B } });
    expect([unknown.status, unknown.body["error"]]).toEqual([403, "identity_denied"]);
  });

  it("Bearer med C1-kontrolltegn gir 401 grant_required (aldri 500); et rent ukjent token er 403", async () => {
    const dirty = await call(h, "GET", "/me/memberships", { headers: { authorization: `Bearer grt_abc${text(0x85)}def` } });
    expect([dirty.status, dirty.body["error"]]).toEqual([401, "grant_required"]);
    const clean = await call(h, "GET", "/me/memberships", { headers: { authorization: "Bearer grt_abcdef" } });
    expect([clean.status, clean.body["error"]]).toEqual([403, "identity_denied"]);
  });

  it("rekkefølge: ugyldig måltenant avvises før grantet verifiseres (et ugyldig grant + ugyldig mål gir 400, ikke 403)", async () => {
    const r = await call(h, "POST", "/session/switch-org", { rawBody: JSON.stringify({ grant_token: "grt_ukjent_men_ren", target_tenant_id: `x${text(0)}` }) });
    expect([r.status, r.body["reason"]]).toEqual([400, "target_tenant_id"]);
  });
});

describe("D: medlemskapslisten lekker ingenting", () => {
  it("nøyaktig de tillatte feltene; ingen limits, registreringsnummer, juridisk navn, tier, andres personer eller interne id-er; skjulte organisasjoner mangler", async () => {
    const token = await authorize(h, T_A);
    const r = await call(h, "GET", "/me/memberships", { headers: bearer(token) });
    expect(r.status).toBe(200);
    const list = (r.body["data"] as { memberships: Array<Record<string, unknown>> }).memberships;
    const keys = new Set<string>();
    for (const m of list) for (const k of Object.keys(m)) keys.add(k);
    expect([...keys].sort()).toEqual(["current", "display_name", "org_state", "relation", "requires_step_up", "roles", "tenant_id"]);
    for (const forbidden of ["987654", "LIMITSMARKOR", "MARKOR-REG-1", "Markor Juridisk", "elevated", "security_tier", "limits", "legal_name", "registration_id", "jurisdiction", "owner_person_id", "membership_epoch", "status_reason", STRANGER, "o-sens", "public_key", "grant_id"]) {
      expect(r.text.includes(forbidden), forbidden).toBe(false);
    }
    const ids = list.map((m) => m.tenant_id);
    for (const hidden of [T_F, T_REV, T_SUSP, T_ARCH]) expect(ids).not.toContain(hidden);
    for (const shown of [T_A, T_B, T_X, T_SENS]) expect(ids).toContain(shown);
  });
});
