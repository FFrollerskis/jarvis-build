import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChannelSessionAuthority, DeviceService, IdentityService, SessionGrantService, SessionService } from "@jarvis/core";
import { ErasureService } from "@jarvis/erasure";
import { LocalHashEmbedding, MemoryJsonExporter } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ownerPredicate } from "../src/control-center/register.ts";
import { MemoryDataService, memoryDataLedgerId } from "../src/memory-data.ts";
import { createApiServer } from "../src/server.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";
import { startH0Db, type H0Db } from "./support/h0-db.ts";
import { memoryWorld, seedMemoryWorld } from "./support/wph3-memory-world.ts";

/**
 * WP-H3 (JARVIS-060): `POST /owner/memory-data` over EKTE HTTP (`createApiServer`), EKTE grants (enhetsutfordring -> signatur -> `/session/authorize`), EKTE Postgres som app-rolle (RLS), EKTE `MemoryDataService`,
 * EKTE `ErasureService` og EKTE `PolicyGateway`. Beviser:
 *  - FLAGG AV (ingen `deps.memoryData`): ruten finnes ikke - 404 også for eierens gyldige grant, identisk med en ukjent sti;
 *  - kropp/grant avvises først (ingen grant 401, ugyldig grant 403, identitetsfelt og ukjente felt 400); kun den suverene eieren (annen person, annen tenant og eier i en tenant som ikke er eierens nektes 403 `owner_required`
 *    uansett kropp, med `tool.denied`-revisjon, og uten at noe leses eller slettes); step-up for ALLE tre handlinger (talekanal nektes);
 *  - eierflyt: eksport (struktur + proveniens, kun egen tenant), slettplan (tørrkjøring), sletting krever TYPET bekreftelse (digest av en fersk plan) og er idempotent (replay), kill switch stopper den;
 *  - alle svar er `no-store`, og svarene bærer aldri stack eller intern melding.
 */
let db: H0Db;
let on: string;
let off: string;
const closers: Array<() => Promise<void>> = [];

const OWNER = "person-mr-owner";
const MEMBER = "person-mr-member";
const STRANGER = "person-mr-stranger";
const R1 = memoryWorld("tenant-mr-1", OWNER, MEMBER);
const R2 = memoryWorld("tenant-mr-2", OWNER, MEMBER);
/** Eierens tenant der bare `personal` har en `memory_spaces`-rad (de andre radene fjernes i testen), med data i flere rom. */
const R3 = memoryWorld("tenant-mr-3", OWNER, MEMBER);
/** En tenant eieren er medlem av, men som IKKE er en av eierens tenanter i autoriteten. */
const NONOWN = memoryWorld("tenant-mr-nonown", OWNER, MEMBER);
const FOREIGN = memoryWorld("tenant-mr-x", STRANGER, "person-mr-x2");
const authority = { owner_person_id: OWNER, owner_tenants: [R1.tenant, R2.tenant, R3.tenant] };
const killSwitch = new KillSwitch();

interface Subject { device_id: string; person_id: string; tenant_id: string; memory_space: string }
const S = {
  owner: { device_id: "dev-mr-owner", person_id: OWNER, tenant_id: R1.tenant, memory_space: "personal" },
  owner2: { device_id: "dev-mr-owner-2", person_id: OWNER, tenant_id: R2.tenant, memory_space: "personal" },
  owner3: { device_id: "dev-mr-owner-3", person_id: OWNER, tenant_id: R3.tenant, memory_space: "personal" },
  ownerNonOwn: { device_id: "dev-mr-owner-n", person_id: OWNER, tenant_id: NONOWN.tenant, memory_space: "personal" },
  member: { device_id: "dev-mr-member", person_id: MEMBER, tenant_id: R1.tenant, memory_space: "personal" },
  stranger: { device_id: "dev-mr-stranger", person_id: STRANGER, tenant_id: FOREIGN.tenant, memory_space: "personal" }
} as const satisfies Record<string, Subject>;
const keys: Record<string, TestDeviceKey> = Object.fromEntries(Object.values(S).map((s) => [s.device_id, generateDeviceKey()]));
const grants = new Map<string, string>();

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Resp { status: number; body: Record<string, any>; headers: Headers }
const grantOf = async (who: Subject, channel = "web", url = on): Promise<string> => {
  const cacheKey = `${url}|${who.device_id}|${channel}`;
  const hit = grants.get(cacheKey);
  if (hit !== undefined) return hit;
  const token = await mintGrant(url, { ...who, channel }, keys[who.device_id] as TestDeviceKey);
  grants.set(cacheKey, token);
  return token;
};
async function call(body: Record<string, unknown>, as: Subject | null = S.owner, opts: { channel?: string; url?: string; method?: string; path?: string; rawBody?: string } = {}): Promise<Resp> {
  const url = opts.url ?? on;
  const grant_token = as === null ? undefined : await grantOf(as, opts.channel ?? "web", url);
  const res = await fetch(`${url}${opts.path ?? "/owner/memory-data"}`, {
    method: opts.method ?? "POST", headers: { "content-type": "application/json" },
    ...((opts.method ?? "POST") === "POST" ? { body: opts.rawBody ?? JSON.stringify({ ...(grant_token !== undefined ? { grant_token } : {}), ...body }) } : {})
  });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try { parsed = text.length > 0 ? (JSON.parse(text) as Record<string, any>) : {}; } catch { parsed = { __raw: text }; }
  return { status: res.status, body: parsed, headers: res.headers };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
const count = async (table: string, tenant: string, extra = ""): Promise<number> => Number((await db.adminPool.query(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1 ${extra}`, [tenant])).rows[0].n);
const memoryAudits = async (tenant: string): Promise<Array<{ type: string; decision: string; person_id: string; action: string; capability_class: string }>> =>
  (await db.adminPool.query("SELECT type, decision, person_id, action, capability_class FROM audit_events WHERE tenant_id = $1 AND type LIKE 'memory_data.%' ORDER BY audit_id", [tenant])).rows;
const deniedAudits = async (person: string, tenant: string): Promise<Array<{ action: string; reason: string }>> =>
  (await db.adminPool.query("SELECT action, reason FROM audit_events WHERE type = 'tool.denied' AND tool_id = 'memory_data' AND person_id = $1 AND tenant_id = $2 ORDER BY audit_id", [person, tenant])).rows;
const KEY = (n: number | string): string => `route-key-${n}-0123456789`;

async function startServer(withService: boolean): Promise<string> {
  const identityService = new IdentityService(db.appPool);
  const sessionService = new SessionService(db.appPool);
  const deviceService = new DeviceService(db.appPool);
  const grantService = new SessionGrantService(db.appPool);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, authority });
  const service = new MemoryDataService({ pool: db.appPool, exporter: new MemoryJsonExporter(db.appPool), erasure: new ErasureService(db.appPool, policy, new LocalHashEmbedding()) });
  const server = createApiServer({
    identity: identityService, sessions: sessionService, devices: deviceService, grants: grantService,
    channelAuthority: new ChannelSessionAuthority({ pool: db.appPool, devices: deviceService, sessions: sessionService, identity: identityService, grants: grantService }),
    policy: {} as never, worker: {} as never, conversation: {} as never,
    incidents: { pool: db.appPool } as never,
    ownerGate: ownerPredicate(authority),
    ...(withService ? { memoryData: { service } } : {}),
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  db = await startH0Db("wph3r");
  const a = db.adminPool;
  for (const w of [R1, R2, R3, NONOWN, FOREIGN]) await a.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [w.tenant]);
  for (const person of [OWNER, MEMBER, STRANGER, "person-mr-x2"]) await a.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  for (const w of [R1, R2, R3, NONOWN]) for (const person of [OWNER, MEMBER]) await a.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [person, w.tenant, person === OWNER ? "owner" : "member"]);
  for (const person of [STRANGER, "person-mr-x2"]) await a.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [person, FOREIGN.tenant]);
  for (const w of [R1, R2, R3, NONOWN, FOREIGN]) await seedMemoryWorld(a, w);
  for (const s of Object.values(S)) await a.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [s.device_id, s.tenant_id, s.person_id, keys[s.device_id]?.publicKeyPem]);
  on = await startServer(true);
  off = await startServer(false);
}, 300_000);

afterAll(async () => {
  for (const close of closers) await close();
  await db?.stop();
}, 120_000);

describe("flagg AV: ruten finnes ikke", () => {
  it("uten `deps.memoryData` er stien en vanlig 404 - også for eierens gyldige signerte grant - og svaret er identisk med en ukjent sti", async () => {
    const real = await call({ action: "export", scope: "tenant" }, S.owner, { url: off });
    const unknown = await call({ action: "export", scope: "tenant" }, S.owner, { url: off, path: "/owner/memory-data-finnes-ikke" });
    expect(real.status).toBe(404);
    const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(body).filter(([k]) => k !== "request_id"));
    expect(withoutRequestId(real.body)).toEqual(withoutRequestId(unknown.body));
    for (const method of ["GET", "PUT", "DELETE"]) expect((await call({}, S.owner, { url: off, method })).status, method).toBe(404);
    expect(await memoryAudits(R1.tenant)).toEqual([]);
  });

  it("med flagget PÅ: GET/PUT/DELETE og andre stier er fortsatt 404, og en spørrestreng endrer ikke ruten", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) expect((await call({}, S.owner, { method })).status, method).toBe(404);
    expect((await call({ action: "export", scope: "tenant" }, S.owner, { path: "/owner/memory-data/export" })).status).toBe(404);
    expect((await call({ action: "export", scope: "tenant" }, S.owner, { path: "/owner/memory-datax" })).status).toBe(404);
    expect((await call({ action: "erasure_plan", scope: "tenant" }, S.owner, { path: "/owner/memory-data?x=1" })).status).toBe(200);
  });
});

describe("kropp og grant: avvist før noe leses", () => {
  it("uten grant 401, ugyldig grant 403; identitetsfelt og ukjente felt 400; en ikke-objekt-kropp og en for stor kropp avvises", async () => {
    const noGrant = await call({ action: "export", scope: "tenant" }, null);
    expect(noGrant.status).toBe(401);
    const bogus = await call({ action: "export", scope: "tenant", grant_token: "ikke-et-grant" }, null);
    expect(bogus.status).toBe(403);
    for (const field of ["person_id", "tenant_id", "memory_space", "memory_space_id", "device_id", "session_id", "channel", "auth_strength"]) {
      const res = await call({ action: "export", scope: "tenant", [field]: "x" });
      expect(res.status, field).toBe(400);
      expect(res.body["error"], field).toBe("identity_field_forbidden");
    }
    // `request_id` er ikke et identitetsfelt, men heller ikke et tillatt felt: ukjent felt
    expect((await call({ action: "export", scope: "tenant", request_id: "x" })).body).toMatchObject({ error: "malformed_request", reason: "unknown_field" });
    const unknown = await call({ action: "export", scope: "tenant", surprise: 1 });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ error: "malformed_request", reason: "unknown_field" });
    expect((await call({}, null, { rawBody: "[]" })).status).toBe(400);
    expect((await call({}, null, { rawBody: "ikke json" })).status).toBe(400);
    const big = await call({ action: "export", scope: "tenant", idempotency_key: "x".repeat(6_000) });
    expect(big.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(big.body)).not.toContain("at ");
    expect(await memoryAudits(R1.tenant)).toEqual([]);
  });
});

describe("kun den suverene eieren: alle andre nektes 403 `owner_required` uansett kropp - og ingenting leses eller slettes", () => {
  it("annen person i eierens tenant: 403 for alle tre handlinger og for en ugyldig kropp, med tool.denied-revisjon, og ingen data endret", async () => {
    const before = { items: await count("memory_items", R1.tenant), requests: await count("erasure_requests", R1.tenant) };
    for (const body of [
      { action: "export", scope: "tenant" }, { action: "erasure_plan", scope: "tenant" },
      { action: "erase", scope: "tenant", idempotency_key: KEY("m1"), confirm: true, confirm_plan_digest: "a".repeat(64) },
      { action: "constructor" }, {}
    ]) {
      const res = await call(body, S.member);
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.body, JSON.stringify(body)).toMatchObject({ error: "owner_required", reason: "owner_required" });
      expect(res.headers.get("cache-control") ?? "").not.toContain("public");
    }
    expect(await count("memory_items", R1.tenant)).toBe(before.items);
    expect(await count("erasure_requests", R1.tenant)).toBe(before.requests);
    expect((await memoryAudits(R1.tenant)).filter((a) => a.person_id === MEMBER)).toEqual([]);
    const denied = await deniedAudits(MEMBER, R1.tenant);
    expect(denied.map((d) => d.action)).toEqual(["export", "erasure_plan", "erase", "unknown", "unknown"]);
    for (const d of denied) expect(d.reason).toBe("owner_required");
  });

  it("en annen tenants person og eieren i en tenant som IKKE er eierens: 403 (eier-porten bruker autoritetens tenanter, ikke medlemskap)", async () => {
    const stranger = await call({ action: "erasure_plan", scope: "tenant" }, S.stranger);
    expect(stranger.status).toBe(403);
    expect(stranger.body).toMatchObject({ error: "owner_required" });
    const ownerElsewhere = await call({ action: "erasure_plan", scope: "tenant" }, S.ownerNonOwn);
    expect(ownerElsewhere.status).toBe(403);
    expect(ownerElsewhere.body).toMatchObject({ error: "owner_required" });
    expect(await count("erasure_requests", NONOWN.tenant, "AND request_id LIKE 'memdata-%'")).toBe(0);
    expect((await deniedAudits(OWNER, NONOWN.tenant)).map((d) => d.action)).toEqual(["erasure_plan"]);
    expect((await deniedAudits(STRANGER, FOREIGN.tenant)).map((d) => d.action)).toEqual(["erasure_plan"]);
  });

  it("FAIL-CLOSED: en server med ruten men UTEN eier-port nekter alle - også eieren - med `owner_gate_not_configured`", async () => {
    const identityService = new IdentityService(db.appPool);
    const sessionService = new SessionService(db.appPool);
    const deviceService = new DeviceService(db.appPool);
    const grantService = new SessionGrantService(db.appPool);
    const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, authority });
    const calls: string[] = [];
    const server = createApiServer({
      identity: identityService, sessions: sessionService, devices: deviceService, grants: grantService,
      channelAuthority: new ChannelSessionAuthority({ pool: db.appPool, devices: deviceService, sessions: sessionService, identity: identityService, grants: grantService }),
      policy: {} as never, worker: {} as never, conversation: {} as never, incidents: { pool: db.appPool } as never,
      memoryData: { service: new MemoryDataService({ pool: db.appPool, exporter: { export: async () => { calls.push("export"); throw new Error("skal ikke kalles"); } }, erasure: new ErasureService(db.appPool, policy, new LocalHashEmbedding()) }) },
      rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await call({ action: "export", scope: "tenant" }, S.owner, { url });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "owner_required", reason: "owner_gate_not_configured" });
    expect(calls).toEqual([]);
  });
});

describe("step-up: signert enhet fra en eier-kanal kreves for ALLE tre handlinger", () => {
  it("eieren på talekanalen nektes 403 `step_up_required` for eksport, slettplan og sletting - og ingenting utføres eller revideres", async () => {
    const before = await memoryAudits(R1.tenant);
    for (const body of [
      { action: "export", scope: "tenant" }, { action: "erasure_plan", scope: "person" },
      { action: "erase", scope: "memory_space", space: "business", idempotency_key: KEY("s1"), confirm: true, confirm_plan_digest: "a".repeat(64) }
    ]) {
      const res = await call(body, S.owner, { channel: "voice" });
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.body, JSON.stringify(body)).toMatchObject({ error: "step_up_required", reason: "step_up_required:channel_voice_not_allowed" });
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(await memoryAudits(R1.tenant)).toEqual(before);
    expect(await count("erasure_requests", R1.tenant, "AND request_id LIKE 'memdata-%'")).toBe(0);
  });
});

describe("eierflyt: eksport, slettplan og bekreftet sletting", () => {
  it("eksport: strukturert JSON med kontraktversjon, kun egen tenant, proveniens-merking, ingen hemmeligheter - revidert FØR svaret, `no-store`", async () => {
    const res = await call({ action: "export", scope: "tenant" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body["ok"]).toBe(true);
    const data = res.body["data"] as { contract_version: number; kind: string; scope: { type: string; tenant_id: string }; totals: { rows: number }; sections: Record<string, { rows: Array<{ tags?: Record<string, unknown> }> }> };
    expect(data).toMatchObject({ contract_version: 1, kind: "jarvis.memory_export", scope: { type: "tenant", tenant_id: R1.tenant } });
    expect(data.totals.rows).toBeGreaterThan(5);
    const items = data.sections["memory_items"]?.rows ?? [];
    expect(items.length).toBeGreaterThan(0);
    for (const row of items) expect(Object.keys(row.tags ?? {}).sort()).toEqual(["memory_space", "person_id", "session_id", "source_id", "source_kind", "task_id", "tenant_id"]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(R2.tenant);
    expect(text).not.toContain(FOREIGN.tenant);
    expect(text).not.toContain(R1.secrets.token);
    expect(text).not.toContain(R1.secrets.nested);
    // helse er isolert og kun etter uttrykkelig valg: uten `include_health` finnes ingen helserad
    expect(text).not.toContain("Notat om hodepine");
    const audits = (await memoryAudits(R1.tenant)).filter((a) => a.type === "memory_data.exported");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ decision: "ALLOW", person_id: OWNER, action: "export", capability_class: "A" });
  });

  it("eksport av helse krever uttrykkelig valg (`include_health: true`) og er en egen, revidert handling", async () => {
    const res = await call({ action: "export", scope: "memory_space", space: "health", include_health: true });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain("Notat om hodepine");
    const refused = await call({ action: "export", scope: "memory_space", space: "health" });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: "malformed_request", reason: "include_health_required" });
    expect(JSON.stringify(refused.body)).not.toContain("Notat om hodepine");
    expect((await call({ action: "export", scope: "memory_space", space: "ikke-et-rom" })).body).toMatchObject({ error: "malformed_request" });
  });

  it("slettplan: tørrkjøring (skriver ingenting), med digest, det som beholdes og hvorfor - og planen for en annen tenant kan ikke etterspørres (omfanget kommer fra grantet)", async () => {
    const before = { items: await count("memory_items", R1.tenant), audits: (await memoryAudits(R1.tenant)).length };
    const res = await call({ action: "erasure_plan", scope: "memory_space", space: "business" });
    expect(res.status).toBe(200);
    const plan = res.body["data"] as { writes: boolean; plan_digest: string; scope: { tenant_id: string; memory_space: string }; deleted: Array<{ table: string; count: number }>; retained: Array<{ id: string }> };
    expect(plan).toMatchObject({ writes: false, scope: { tenant_id: R1.tenant, memory_space: "business" } });
    expect(plan.plan_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.deleted.map((d) => d.table)).toContain("memory_items");
    expect(plan.retained.map((r) => r.id)).toEqual(expect.arrayContaining(["append_only_evidence", "deletion_ledger"]));
    expect(await count("memory_items", R1.tenant)).toBe(before.items);
    expect((await memoryAudits(R1.tenant)).length).toBe(before.audits);
    // eieren i en ANNEN av eierens tenanter ser kun den tenantens plan
    const other = await call({ action: "erasure_plan", scope: "tenant" }, S.owner2);
    expect(other.body["data"].scope.tenant_id).toBe(R2.tenant);
    expect(JSON.stringify(other.body)).not.toContain(R1.tenant);
  });

  it("sletting uten bekreftelse (og med blind `confirm: true`, og med feil digest) gir 409 med planen - og ingenting slettes eller revideres som sletting", async () => {
    const base = { action: "erase", scope: "memory_space", space: "business", idempotency_key: KEY("e1") };
    const none = await call(base);
    expect(none.status).toBe(409);
    expect(none.body).toMatchObject({ error: "confirmation_required", data: { writes: false } });
    expect(none.body["data"].plan.plan_digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await call({ ...base, confirm: true })).body).toMatchObject({ error: "confirmation_required" });
    const wrong = await call({ ...base, confirm: true, confirm_plan_digest: "0".repeat(64) });
    expect(wrong.status).toBe(409);
    expect(wrong.body).toMatchObject({ error: "plan_changed" });
    expect(await count("memory_items", R1.tenant, "AND space = 'business'")).toBe(1);
    expect((await memoryAudits(R1.tenant)).filter((a) => a.type.startsWith("memory_data.erase"))).toEqual([]);
    for (const r of [none, wrong]) expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("bekreftet sletting: riktig digest + confirm -> 200 med kvittering; revisjon (intensjon før, utfall etter, klasse D); replay gir den lagrede kvitteringen uten ny sletting", async () => {
    const plan = (await call({ action: "erasure_plan", scope: "memory_space", space: "business" })).body["data"] as { plan_digest: string };
    const itemsPersonal = await count("memory_items", R1.tenant, "AND space = 'personal'");
    const done = await call({ action: "erase", scope: "memory_space", space: "business", idempotency_key: KEY("e2"), confirm: true, confirm_plan_digest: plan.plan_digest });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ ok: true, data: { status: "completed", idempotent_replay: false, plan_digest: plan.plan_digest, scope: { type: "memory_space", memory_space: "business", tenant_id: R1.tenant } } });
    expect(done.headers.get("cache-control")).toBe("no-store");
    expect(await count("memory_items", R1.tenant, "AND space = 'business'")).toBe(0);
    expect(await count("memory_items", R1.tenant, "AND space = 'personal'")).toBe(itemsPersonal);
    expect(await count("memory_items", R2.tenant)).toBe(6);
    const trail = (await memoryAudits(R1.tenant)).filter((a) => a.type.startsWith("memory_data.erase"));
    expect(trail.map((a) => a.type)).toEqual(["memory_data.erase_requested", "memory_data.erase_completed"]);
    for (const a of trail) expect(a).toMatchObject({ decision: "ALLOW", person_id: OWNER, action: "erase", capability_class: "D" });
    expect(await count("erasure_requests", R1.tenant, `AND request_id = '${memoryDataLedgerId(R1.tenant, KEY("e2"))}' AND status = 'completed'`)).toBe(1);
    const replay = await call({ action: "erase", scope: "memory_space", space: "business", idempotency_key: KEY("e2") });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ ok: true, data: { status: "completed", idempotent_replay: true } });
    expect((await memoryAudits(R1.tenant)).filter((a) => a.type.startsWith("memory_data.erase"))).toHaveLength(2);
    const mismatch = await call({ action: "erase", scope: "memory_space", space: "personal", idempotency_key: KEY("e2"), confirm: true, confirm_plan_digest: "a".repeat(64) });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({ error: "idempotency_key_scope_mismatch" });
    expect(await count("memory_items", R1.tenant, "AND space = 'personal'")).toBe(itemsPersonal);
  });

  it("kill switch (klasse D håndheves av Policy Gateway): sletting nektes 403 `policy_denied`, ingenting slettes, og samme nøkkel virker når bryteren er av", async () => {
    const plan = (await call({ action: "erasure_plan", scope: "memory_space", space: "project" }, S.owner2)).body["data"] as { plan_digest: string };
    const body = { action: "erase", scope: "memory_space", space: "project", idempotency_key: KEY("k1"), confirm: true, confirm_plan_digest: plan.plan_digest };
    killSwitch.activate("test");
    try {
      const denied = await call(body, S.owner2);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ error: "policy_denied" });
      expect(await count("memory_items", R2.tenant, "AND space = 'project'")).toBe(1);
      // lesing (eksport og slettplan) er ikke en ødeleggende handling og stoppes ikke av bryteren
      expect((await call({ action: "erasure_plan", scope: "tenant" }, S.owner2)).status).toBe(200);
    } finally {
      killSwitch.deactivate();
    }
    const ok = await call(body, S.owner2);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, data: { status: "completed", idempotent_replay: false } });
    expect(await count("memory_items", R2.tenant, "AND space = 'project'")).toBe(0);
  });

  it("personsletting når tenanten bare har `personal`-raden: planen teller også radene i de andre rommene, og sletting fjerner dem", async () => {
    await db.adminPool.query("DELETE FROM memory_spaces WHERE tenant_id = $1 AND space <> 'personal'", [R3.tenant]);
    const owned = (): Promise<number> => count("memory_items", R3.tenant, `AND owner_person_id = '${OWNER}'`);
    expect(await owned()).toBe(5);
    const plan = (await call({ action: "erasure_plan", scope: "person" }, S.owner3)).body["data"] as { plan_digest: string; deleted: Array<{ table: string; count: number }> };
    expect(plan.deleted.find((d) => d.table === "memory_items")?.count).toBe(5);
    const done = await call({ action: "erase", scope: "person", idempotency_key: KEY("r3"), confirm: true, confirm_plan_digest: plan.plan_digest }, S.owner3);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ ok: true, data: { status: "completed", plan_digest: plan.plan_digest } });
    expect(await owned()).toBe(0);
    expect(await count("memory_items", R3.tenant, `AND owner_person_id = '${MEMBER}'`)).toBe(1);
  });

  it("svarene bærer aldri stack, SQL eller intern feilmelding (heller ikke for en feil i tjenesten)", async () => {
    for (const body of [{ action: "export", scope: "memory_space", space: "personal", include_health: "ja" }, { action: "erase", scope: "tenant", idempotency_key: "x" }, { action: "nope" }]) {
      const res = await call(body);
      const text = JSON.stringify(res.body);
      expect(res.status).toBe(400);
      for (const leak of ["SELECT", "INSERT", "node_modules", ".ts:", "at async", "stack"]) expect(text, leak).not.toContain(leak);
    }
  });
});
