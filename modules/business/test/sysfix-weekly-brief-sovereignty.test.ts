import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { PgApprovalStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { TelegramTransport, ToolGateway, firstWaveTools, type SecretProvider } from "@jarvis/tool-gateway";
import { isDeliberatelyWithheld, runBusinessWeeklyBriefForAllTenants } from "../src/business-brief.ts";

/**
 * WP-SYSFIX-XXDATE: ukesbriefen og eierens legitimasjon. Gatewayen binder eierens Telegram til eierens SUVERENE tenants (D-377); en bedriftstenant utenfor dem (standard: `JARVIS_OWNER_EXTRA_TENANTS` tom og sovende, Q-54/D-468)
 * får derfor aldri briefen. Det er en bevisst sperre, ikke en leveringsfeil: den skal meldes ærlig som `skipped`, ikke som `errors` (som får jobben til å kaste og prøve på nytt fire ganger hver uke).
 * Ekte `ToolGateway`, `PolicyGateway`, `TelegramTransport` og Postgres; kun leverandørens HTTP (`fetch`) er mocket.
 */
const OWNER = "person-sys-owner";
const SOVEREIGN = "tenant-sysfix-own";
const ORG = "tenant-sysfix-org";
const CHAT = "424242";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let delivered: string[] = [];
let telegramStatus = 200;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sysfix-brief-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sysfix_brief LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sysfix_brief");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier') ON CONFLICT DO NOTHING", [OWNER]);
  for (const tenant of [SOVEREIGN, ORG]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
  }
  app = createPool({ ...base, user: "jarvis_sysfix_brief", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

beforeEach(() => {
  delivered = [];
  telegramStatus = 200;
  vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
    if (telegramStatus !== 200) return new Response(JSON.stringify({ ok: false }), { status: telegramStatus });
    delivered.push(String((JSON.parse(String(init?.body ?? "{}")) as { text?: string }).text));
    return new Response(JSON.stringify({ ok: true, result: { message_id: delivered.length } }), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Samme kjede som `main.ts`: PolicyGateway med eier-autoritet, ToolGateway med credential-binding og den ekte `telegram.notify`-definisjonen. */
function gatewayFor(ownerTenants: readonly string[]): ToolGateway {
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch, controls, authority: { owner_person_id: OWNER, owner_tenants: [...ownerTenants] }
  });
  const secrets: SecretProvider = { name: "test", async get(ref) { return ref === "JARVIS_TELEGRAM_TOKEN" ? ["123456", "synthetic"].join(":") : null; } };
  const gateway = new ToolGateway(app, policy, secrets, controls, undefined, { credentialBinding: { owner_person_id: OWNER, owner_tenants: ownerTenants, internalRefs: new Set() } });
  for (const tool of firstWaveTools({ telegram: new TelegramTransport(async () => CHAT) })) {
    if (tool.tool_id === "telegram" && tool.action === "notify") gateway.register(tool);
  }
  return gateway;
}

const identityFor = (person: string) => (tenant: string): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: `sess-weekly-${tenant}`, device_id: "jarvis-core", channel: "api", auth_strength: "active"
});

const denials = async (tenant: string): Promise<Array<{ decision: string; reason: string }>> =>
  (await admin.query("SELECT decision, reason FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied' AND tool_id = 'telegram' ORDER BY audit_id", [tenant])).rows as Array<{ decision: string; reason: string }>;

describe("WP-SYSFIX-XXDATE: isDeliberatelyWithheld (hva som får hoppes over uten feil)", () => {
  const blocked = { ok: false, chunks_sent: 0, blocked: "credential_not_bound_to_identity" } as const;

  it("kun: nektet legitimasjonsbinding, ingen del sendt, tenanten utenfor eierens suverene tenants", () => {
    expect(isDeliberatelyWithheld(blocked, ORG, [SOVEREIGN])).toBe(true);
    expect(isDeliberatelyWithheld(blocked, SOVEREIGN, [SOVEREIGN])).toBe(false);
    expect(isDeliberatelyWithheld(blocked, ORG, undefined)).toBe(false);
    expect(isDeliberatelyWithheld({ ok: false, chunks_sent: 0 }, ORG, [SOVEREIGN])).toBe(false); // annen årsak = feil
    expect(isDeliberatelyWithheld({ ...blocked, chunks_sent: 1 }, ORG, [SOVEREIGN])).toBe(false); // noe er sendt = aldri «hoppet over»
  });
});

describe("WP-SYSFIX-XXDATE: ukesbriefen for en tenant eieren ikke er suveren i", () => {
  it("suveren tenant får briefen (D-41); ikke-suveren tenant hoppes over uten feil, uten Telegram-kall og med revisjonsrad", async () => {
    const gateway = gatewayFor([SOVEREIGN]);
    const before = (await denials(ORG)).length;
    const result = await runBusinessWeeklyBriefForAllTenants(app, gateway, identityFor(OWNER), "business", { ownerTenants: [SOVEREIGN] });
    expect(result.errors).toEqual([]);
    expect(result.skipped).toEqual([`${ORG}:owner_not_sovereign`]);
    expect(result).toMatchObject({ attempted: 2, delivered: 1, chunks_sent: 1 });
    expect(delivered).toHaveLength(1); // nøyaktig én melding: ingenting til den sperrede tenanten
    expect((await denials(ORG)).slice(before)).toEqual([{ decision: "DENY", reason: "credential_not_bound_to_identity" }]);
    expect(await denials(SOVEREIGN)).toEqual([]);
  });

  it("en ekte leveringsfeil hos en suveren tenant er fortsatt en feil (D-442), ved siden av det ærlige hoppet", async () => {
    telegramStatus = 500;
    const result = await runBusinessWeeklyBriefForAllTenants(app, gatewayFor([SOVEREIGN]), identityFor(OWNER), "business", { ownerTenants: [SOVEREIGN] });
    expect(result.errors).toEqual([`${SOVEREIGN}:delivery_failed`]);
    expect(result.skipped).toEqual([`${ORG}:owner_not_sovereign`]);
    expect(result).toMatchObject({ delivered: 0, chunks_sent: 0 });
  });

  it("et avslag for en SUVEREN tenant (feil identitet) skjules aldri som et hopp", async () => {
    const result = await runBusinessWeeklyBriefForAllTenants(app, gatewayFor([SOVEREIGN]), identityFor("person-sys-other"), "business", { ownerTenants: [SOVEREIGN] });
    expect(result.errors).toEqual([`${SOVEREIGN}:delivery_failed`]);
    expect(result.skipped).toEqual([`${ORG}:owner_not_sovereign`]);
    expect(delivered).toEqual([]);
  });

  it("uten ownerTenants er oppførselen uendret: avslaget er en feil, ingenting hoppes over", async () => {
    const result = await runBusinessWeeklyBriefForAllTenants(app, gatewayFor([SOVEREIGN]), identityFor(OWNER));
    expect(result.errors).toEqual([`${ORG}:delivery_failed`]);
    expect(result.skipped).toEqual([]);
    expect(result.delivered).toBe(1);
  });
});
