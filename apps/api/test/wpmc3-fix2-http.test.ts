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
 * WP-MC3 fiks-runde 2: `grant_token` i kroppen til `POST /session/switch-org` er ubetrodd tekst som aldri normaliseres. EKTE `createApiServer()` + EKTE Postgres (runtime-rolle, RLS), og en spion rundt tjenesten som teller kall.
 *  A. et GYLDIG token med mellomrom, andre blanke tegn eller kontrolltegn foran eller bak godtas aldri (ingen trimming): 403 identity_denied (400 for kontrolltegn), tjenesten nås aldri, og det uskadde tokenet virker fortsatt.
 *  B. et token med et løst høyt surrogat etterfulgt av et tegn over U+DFFF (ugyldig Unicode) gir 400 grant_token, aldri 403.
 */
const PERSON = "person-fix2h";
const T_A = "tenant-fix2h-a";
const T_B = "tenant-fix2h-b";
const devs: Record<string, string> = {};

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let keyPair: ReturnType<typeof generateKeyPairSync>;
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const text = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);

interface Harness {
  baseUrl: string;
  server: ReturnType<typeof createApiServer>;
  calls: unknown[];
}

/** Rutene mot ekte tjenester; spionen rundt `OrgSessionService` teller hvert kall som når tjenesten. */
async function startHarness(): Promise<Harness> {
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
  const service = ({ switchOrg: async (req: unknown) => { calls.push(req); return real.switchOrg(req as never); }, listMemberships: async (id: unknown) => { calls.push({ list: id }); return real.listMemberships(id as never); } } as unknown as OrgSessionService);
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

let spy: Harness;

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3fix2h-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_fix2h LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_fix2h");
  keyPair = generateKeyPairSync("ed25519");
  const publicPem = pem(keyPair);
  await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Person')", [PERSON]);
  for (const t of [T_A, T_B]) {
    await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, 'business')", [t, `Navn ${t}`]);
    await adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${t}`, t]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, 'active', NULL)", [PERSON, t]);
    devs[t] = `dev-${t}`;
    await adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [devs[t], t, PERSON, publicPem]);
  }
  await adminPool.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-fix2h-a', $1, 'A', 'owner_controlled'), ('o-fix2h-b', $2, 'B', 'owner_controlled')", [T_A, T_B]);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_fix2h", password: "pw2" });
  spy = await startHarness();
}, 300_000);

afterAll(async () => {
  if (spy) await new Promise<void>((resolve) => spy.server.close(() => resolve()));
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

interface Reply { status: number; text: string; body: Record<string, unknown> }
async function call(x: Harness, method: string, path: string, opts: { body?: unknown; rawBody?: string } = {}): Promise<Reply> {
  const res = await fetch(`${x.baseUrl}${path}`, {
    method,
    headers: opts.body !== undefined || opts.rawBody !== undefined ? { "content-type": "application/json" } : {},
    ...(opts.rawBody !== undefined ? { body: opts.rawBody } : opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {})
  });
  const responseText = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(responseText) as Record<string, unknown>; } catch { /* ikke json */ }
  return { status: res.status, text: responseText, body };
}

async function authorize(x: Harness, tenant: string): Promise<string> {
  const issued = await call(x, "POST", "/devices/challenge", { body: { device_id: devs[tenant], purpose: "session" } });
  const challenge = issued.body["challenge"] as string;
  const evidence = { person_id: PERSON, tenant_id: tenant, device_id: devs[tenant], memory_space: "business", device_proof: { challenge, signature: signDeviceProof(keyPair.privateKey, { purpose: "session", challenge }) } };
  const r = await call(x, "POST", "/session/authorize", { body: { channel: "web", ...evidence } });
  if (r.status !== 200) throw new Error(`authorize_failed:${r.status}:${r.text}`);
  return (r.body["grant"] as { grant_token: string }).grant_token;
}

const switchWith = (grantToken: string): Promise<Reply> => call(spy, "POST", "/session/switch-org", { rawBody: JSON.stringify({ grant_token: grantToken, target_tenant_id: T_B }) });

describe("A: et gyldig grant_token trimmes aldri", () => {
  it("mellomrom og andre blanke tegn foran eller bak gir 403 identity_denied; kontrolltegn (tabulator, linjeskift) gir 400 grant_token; tjenesten nås aldri", async () => {
    const token = await authorize(spy, T_A);
    spy.calls.length = 0;
    // (navn, verdi, forventet status, forventet feilkode): tegnene bygges ved kjøring
    const cases: Array<[string, string, number, string]> = [
      ["mellomrom foran", ` ${token}`, 403, "identity_denied"],
      ["mellomrom bak", `${token} `, 403, "identity_denied"],
      ["flere mellomrom rundt", `   ${token}   `, 403, "identity_denied"],
      ["NBSP foran", `${text(0xa0)}${token}`, 403, "identity_denied"],
      ["NBSP bak", `${token}${text(0xa0)}`, 403, "identity_denied"],
      ["em-mellomrom bak", `${token}${text(0x2003)}`, 403, "identity_denied"],
      ["ideografisk mellomrom foran", `${text(0x3000)}${token}`, 403, "identity_denied"],
      ["BOM foran", `${text(0xfeff)}${token}`, 403, "identity_denied"],
      ["nullbredde-mellomrom bak", `${token}${text(0x200b)}`, 403, "identity_denied"],
      ["tabulator foran", `${text(9)}${token}`, 400, "malformed_request"],
      ["linjeskift bak", `${token}${text(10)}`, 400, "malformed_request"],
      ["vognretur og linjeskift bak", `${token}${text(13, 10)}`, 400, "malformed_request"]
    ];
    for (const [name, value, status, error] of cases) {
      const r = await switchWith(value);
      expect([name, r.status, r.body["error"]]).toEqual([name, status, error]);
      expect(r.status, name).not.toBe(200);
      expect(r.text.includes('"grant"'), name).toBe(false);
      if (status === 400) expect(r.body["reason"], name).toBe("grant_token");
    }
    expect(spy.calls).toHaveLength(0);
  });

  it("det uskadde tokenet virker fortsatt etter de avviste forsøkene (avslagene skyldes utfyllingen alene), og tjenesten nås nøyaktig én gang", async () => {
    const token = await authorize(spy, T_A);
    spy.calls.length = 0;
    expect((await switchWith(` ${token}`)).status).toBe(403);
    expect((await switchWith(`${token} `)).status).toBe(403);
    expect(spy.calls).toHaveLength(0);
    const ok = await switchWith(token);
    expect([ok.status, (ok.body["grant"] as { tenant_id?: string } | undefined)?.tenant_id]).toEqual([200, T_B]);
    expect(spy.calls).toHaveLength(1);
  });
});

describe("B: ugyldig Unicode i grant_token avvises som 400", () => {
  it("et løst høyt surrogat etterfulgt av et tegn over U+DFFF (U+E000..U+FFFF) gir 400 grant_token, ikke 403, og tjenesten nås ikke", async () => {
    spy.calls.length = 0;
    for (const high of [0xd800, 0xdbff]) {
      for (const next of [0xe000, 0xf000, 0xfffd, 0xffff]) {
        const value = `grt_${String.fromCharCode(high, next)}`;
        const r = await switchWith(value);
        expect([high.toString(16), next.toString(16), r.status, r.body["reason"]]).toEqual([high.toString(16), next.toString(16), 400, "grant_token"]);
      }
    }
    expect(spy.calls).toHaveLength(0);
  });

  it("kontroll: et gyldig surrogatpar i tokenet er ikke ugyldig Unicode (vanlig ukjent token: 403), så 400-en over skyldes det løse surrogatet", async () => {
    const r = await switchWith(`grt_${String.fromCharCode(0xd83d, 0xde00)}`);
    expect([r.status, r.body["error"]]).toEqual([403, "identity_denied"]);
  });
});
