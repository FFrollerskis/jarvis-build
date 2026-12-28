import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { BusinessEventSyncService, BusinessService, OpenLoopService, runBusinessEventSyncForAllTenants, runBusinessWeeklyBriefForAllTenants } from "@jarvis/business";
import { ConversationGraphService, ConversationGraphSyncService, runConversationGraphSyncForAllTenants } from "@jarvis/conversation-graph";
import { ConnectionRegistry, SecretRefRegistry, currentOrgRuntime, inOrgRuntime, setBusinessTenantCatalogFilter } from "@jarvis/core";
import { FinanceAlertChannelNotConfiguredError, FinanceReconciliationService, runFinanceReconciliationForAllTenants } from "@jarvis/finance";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { DomainPauseRegistry, SituationEngine, runSituationSweepForAllTenants } from "@jarvis/situations";
import { SupportEmailService, SupportService, runSupportInboxSyncForAllTenants } from "@jarvis/support";
import { DailyScheduler, TelegramTransport, ToolGateway, firstWaveTools, type ToolDefinition, type ToolResult, type ToolTransport } from "@jarvis/tool-gateway";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { RecordingVaultSignalSink } from "../../../modules/core/test/support/vault-v2-fakes.ts";
import { connectorCatalogFromRegistry } from "../src/connections-catalog.ts";
import { startConnections, type ConnectionsRuntime } from "../src/connections-wiring.ts";
import { financeAlertNotifier } from "../src/finance-alert-notifier.ts";
import { startMcMembershipV2, type McMembershipRuntime } from "../src/mc-membership.ts";
import { startOrgRuntime, type OrgRuntimeRuntime } from "../src/org-runtime-wiring.ts";
import { startVaultV2, type VaultV2Runtime } from "../src/vault-v2-wiring.ts";

/**
 * WP-MC9 del b, flytene gjennom den EKTE komposisjonen (wiring-funksjonene `startOrgRuntime` og søsknene, ekte planlegger, ekte `ToolGateway`/`PolicyGateway`, ekte sveipfunksjoner, mot Postgres med runtime-rollen):
 *  F1: ekte `DailyScheduler`-claim + ekte ukebrief-sveip: eierkontrollert org A behandles, ekstern org B ekskluderes med revisjonsrad i B sin tenant (`enforce`); `observe` gjør begge og reviderer `would_exclude`.
 *  Kryss-pakke: samme flyt med MC2 (medlemskap v2), MC6a (tilkoblinger) og MC5b (hvelv v2) PÅ samtidig: en org med kun tilbakekalt tilkobling ekskluderes, en suspendert org listes ikke.
 *  F2: verktøykall i A sin kontekst med identitet for B nektes i api- OG worker-komposisjonen.
 *  F3: rotasjonsmålingen går over hver eierkontrollerte org (ekstern og suspendert ikke).
 *  Kartlegging: de seks sveipene som gjør verktøykall kjøres for en eierkontrollert org med porten i `observe`; HVER `org_runtime.would_deny` listes (forventet: ingen). Fem av dem må bære iterasjonens egen
 *  tenant; finansavstemmingens varsel går til eieren og sendes derfor UTENFOR org-konteksten.
 */
const OWNER = "person-mc9flow";
const P = "t-mc9f-p";
const A = "t-mc9f-a";
const B = "t-mc9f-b";
const C = "t-mc9f-c";
const D = "t-mc9f-d";
const ACTOR = "person:owner-1";
const ALL = [P, A, B, C, D];
const OWNER_TENANTS = [P, A, C, D];
const ownerIdentity: IdentityContext = { person_id: OWNER, tenant_id: P, memory_space_id: "business", session_id: "sess-mc9flow", device_id: "dev-mc9flow", channel: "api", auth_strength: "active" };
const briefIdentity = (tenantId: string): IdentityContext => ({ ...ownerIdentity, tenant_id: tenantId });

/** Et ferskt, avvist webhook-event gir ett avstemmingsfunn (advarsel) for tenanten. */
const seedFinding = (tenant: string, eventId: string): Promise<unknown> => db.admin.query(
  "INSERT INTO stripe_webhook_events (stripe_event_id, tenant_id, event_type, status, stripe_created_at, error_message) VALUES ($1, $2, 'payment_intent.succeeded', 'rejected', now(), 'syntetisk')", [eventId, tenant]
);
/** Avstemmingssveipet slik `main.ts` komponerer det: tjenesten med eier-varsleren (eierens identitet på primærtenanten). */
const reconcileSweep = (gateway: ToolGateway, failures?: Parameters<typeof runFinanceReconciliationForAllTenants>[2]) =>
  runFinanceReconciliationForAllTenants(db.app, new FinanceReconciliationService(db.app, { notifier: financeAlertNotifier(gateway, () => ownerIdentity, "off") }), failures);

let db: Mc3Db;
const cleanups: Array<() => void> = [];

interface Call { tool: string; identity: string; context: string | undefined; ok: boolean }
const calls: Call[] = [];
const transportCalls: string[] = [];

function transportFor(tool: string): ToolTransport {
  return {
    invoke: async (action: string): Promise<{ data?: JsonValue }> => {
      transportCalls.push(`${tool}.${action}`);
      if (tool === "email") return { data: { messages: [{ id: "m-1", from: "kontakt@example.test", to: "owner@example.test", subject: "syntetisk", date: new Date().toISOString(), snippet: "syntetisk" }] } };
      if (tool === "calendar") return { data: { events: [] } };
      return { data: {} };
    }
  };
}

const def = (tool_id: string, action: string, capability_class: ToolDefinition["capability_class"]): ToolDefinition => ({
  tool_id, action, description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"],
  capability_class, scopes: [], reversible: true, rollback_procedure: "manuell rutine", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "", output_trust: "internal", transport: transportFor(tool_id)
} as ToolDefinition);

/** Ekte gateway (ekte policy), med en observatør rundt `execute` som noterer identitet og kontekst for HVERT kall. */
function gatewayWith(options: Record<string, unknown>): ToolGateway {
  const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: OWNER_TENANTS } });
  const gateway = new ToolGateway(db.app, policy, { name: "t", get: async () => "cred" }, undefined, undefined, options);
  for (const d of [def("email", "list_messages", "A"), def("calendar", "list_events", "A"), def("telegram", "notify", "B")]) gateway.register(d);
  const execute = gateway.execute.bind(gateway);
  gateway.execute = (async (request: Parameters<ToolGateway["execute"]>[0]): Promise<ToolResult> => {
    const context = currentOrgRuntime()?.tenant_id;
    const result = await execute(request);
    calls.push({ tool: `${request.tool_id}.${request.action}`, identity: request.identity.tenant_id, context, ok: result.ok });
    return result;
  }) as ToolGateway["execute"];
  return gateway;
}

interface Composition {
  org: OrgRuntimeRuntime;
  membership?: McMembershipRuntime;
  connections?: ConnectionsRuntime;
  vault?: VaultV2Runtime;
  gateway: ToolGateway;
}

/** Komposisjonen slik `main.ts`/`worker-main.ts` bygger den (samme funksjoner, samme spredning inn i ToolGateway). */
async function compose(mode: "observe" | "enforce", processKind: "api" | "worker", extras: { membership?: boolean; connections?: "observe" | "enforce"; vault?: "observe" | "enforce" } = {}): Promise<Composition> {
  const quiet = (): void => undefined;
  const membership = extras.membership === true ? await startMcMembershipV2({ pool: db.app, ownerTenants: OWNER_TENANTS, env: { JARVIS_MC_MEMBERSHIP_V2: "true" }, log: quiet }) : undefined;
  if (membership !== undefined) cleanups.push(() => setBusinessTenantCatalogFilter(undefined));
  const vault = extras.vault === undefined ? undefined : await startVaultV2({ pool: db.app, processKind, env: { JARVIS_MC_VAULT_V2: extras.vault, JARVIS_ENV: "dev", INFISICAL_ENV: "dev" }, signals: new RecordingVaultSignalSink(), log: quiet });
  if (vault !== undefined) cleanups.push(() => vault.dispose());
  const connections = extras.connections === undefined ? undefined : await startConnections({ pool: db.app, processKind, env: { JARVIS_MC_CONNECTIONS: extras.connections, JARVIS_ENV: "dev" }, log: quiet });
  if (connections !== undefined) cleanups.push(() => connections.dispose());
  const org = await startOrgRuntime({
    pool: db.app, processKind, owner: { owner_person_id: OWNER, tenant_id: P }, tenants: OWNER_TENANTS,
    connections: connections ?? { mode: "off" }, membershipEnabled: membership?.enabled ?? false, env: { JARVIS_MC_PER_ORG_FANOUT: mode, JARVIS_ENV: "dev" }, log: quiet, alarm: quiet
  });
  cleanups.push(() => org.stop());
  const gateway = gatewayWith({ ...(membership?.gateway ?? {}), ...(vault?.gateway ?? {}), ...(connections?.gateway ?? {}), ...org.gateway });
  return { org, ...(membership ? { membership } : {}), ...(connections ? { connections } : {}), ...(vault ? { vault } : {}), gateway };
}

const rows = async (tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; tool_id: string | null; payload: Record<string, unknown> }>> =>
  (await db.admin.query("SELECT decision, reason, tool_id, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;

async function secretRef(tenant: string, connector: string, environment: string, lastRotatedDaysAgo: number): Promise<string> {
  const registry = new SecretRefRegistry(db.admin);
  const row = await registry.register({
    tenant_id: tenant, environment: environment as "dev", purpose: "payments", connector_id: connector, credential_ref: null, vault_locator: `orgs/${tenant}/${environment}/K_${connector.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`,
    risk_class: "B", allowed_job_classes: ["interactive"], last_rotated_at: new Date(Date.now() - lastRotatedDaysAgo * 86_400_000).toISOString()
  }, ACTOR);
  return row.secret_ref_id;
}

/** En tilbakekalt telegram-tilkobling for en org (registrert, verifisert, aktivert, tilbakekalt). */
async function revokedTelegramConnection(tenant: string): Promise<void> {
  const registry = new ConnectionRegistry(db.admin, { catalog: connectorCatalogFromRegistry() });
  const ref = await secretRef(tenant, "telegram", "dev", 1);
  const row = await registry.register({ tenant_id: tenant, environment: "dev", mode: "organization_owned", connector_id: "telegram", account_label: "acct_syntetisk", data_class: "BUSINESS_CONFIDENTIAL", secret_ref_id: ref }, ACTOR);
  await registry.recordVerification(tenant, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
  await registry.activate(tenant, row.connection_id, ACTOR);
  await registry.revoke(tenant, row.connection_id, "owner_decision", ACTOR);
}

beforeAll(async () => {
  db = await startMc3Db("mc9flow", 8);
  await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const tenant of ALL) {
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenant, tenant === P ? "person" : "business"]);
    await db.admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}`, tenant, tenant === P ? "personal" : "business"]);
    await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, tenant]);
  }
  await db.admin.query(
    "INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ('o-a', $1, 'a', 'owner_controlled', 'active'), ('o-b', $2, 'b', 'external', 'active'), ('o-c', $3, 'c', 'owner_controlled', 'active'), ('o-d', $4, 'd', 'owner_controlled', 'suspended')",
    [A, B, C, D]
  );
  await revokedTelegramConnection(C);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  calls.length = 0;
  transportCalls.length = 0;
  vi.restoreAllMocks();
});

const claimBrief = async (job: string): Promise<void> => {
  const scheduler = new DailyScheduler(db.app, job, 0);
  expect(await scheduler.claimTodayRun()).not.toBeNull();
};
const notifications = (): Call[] => calls.filter((c) => c.tool === "telegram.notify");

describe("F1: ukebriefen gjennom den ekte komposisjonen", () => {
  it("enforce: eierkontrollert A behandles, ekstern B ekskluderes med revisjonsrad i B sin tenant; observe gjør begge og reviderer would_exclude", async () => {
    const enforced = await compose("enforce", "api", { membership: true });
    await claimBrief("business-weekly-brief-f1");
    const out = await runBusinessWeeklyBriefForAllTenants(db.app, enforced.gateway, briefIdentity);
    // katalogen (medlemskap v2) har A, B og C (D er suspendert); ekstern B behandles ikke
    expect(out.errors).toEqual([]);
    expect(out).toMatchObject({ attempted: 2, delivered: 2 });
    expect(notifications().map((c) => c.identity).sort()).toEqual([A, C]);
    expect(notifications().every((c) => c.context === c.identity && c.ok)).toBe(true);
    expect(await rows(B, "org_runtime.fanout_excluded")).toMatchObject([{ reason: "external_org_owner_identity" }]);
    expect(await rows(A, "org_runtime.fanout_excluded")).toEqual([]);
    cleanups.splice(0).reverse().forEach((c) => c());
    calls.length = 0;

    const observed = await compose("observe", "api", { membership: true });
    const again = await runBusinessWeeklyBriefForAllTenants(db.app, observed.gateway, briefIdentity);
    expect(again.attempted).toBe(3);
    expect(notifications().map((c) => c.identity).sort()).toEqual([A, B, C]);
    expect(await rows(B, "org_runtime.would_exclude")).toMatchObject([{ reason: "external_org_owner_identity" }]);
  });
});

describe("Kryss-pakke: MC2 + MC6a + MC5b + MC9 PÅ samtidig", () => {
  it("A behandles; en org med kun tilbakekalt tilkobling (C) ekskluderes med connection_not_usable; suspendert D listes ikke; ekstern B ekskluderes", async () => {
    const all = await compose("enforce", "api", { membership: true, connections: "enforce", vault: "observe" });
    expect(all.membership?.enabled).toBe(true);
    expect(all.connections?.enabled).toBe(true);
    expect(all.vault?.enabled).toBe(true);
    const out = await runBusinessWeeklyBriefForAllTenants(db.app, all.gateway, briefIdentity);
    expect(out.errors).toEqual([]);
    expect(out).toMatchObject({ attempted: 1, delivered: 1 });
    expect(notifications().map((c) => c.identity)).toEqual([A]);
    expect((await rows(C, "org_runtime.fanout_excluded")).map((r) => r.reason)).toEqual(["connection_not_usable"]);
    expect((await rows(B, "org_runtime.fanout_excluded")).map((r) => r.reason)).toContain("external_org_owner_identity");
    expect(await rows(D, "org_runtime.fanout_excluded")).toEqual([]);
  });
});

describe("F2: identitet for B inne i A sin kontekst", () => {
  it.each(["api", "worker"] as const)("%s-komposisjonen: enforce nekter org_runtime_scope_mismatch og revisjonen står i B; A sin egen identitet tillates", async (kind) => {
    const composed = await compose("enforce", kind, { membership: true });
    const before = (await rows(B, "tool.denied")).filter((r) => r.reason === "org_runtime_scope_mismatch").length;
    const out = await inOrgRuntime("memory-profile-sweep", A, async () => ({
      cross: await composed.gateway.execute({ identity: { ...ownerIdentity, tenant_id: B }, tool_id: "email", action: "list_messages", parameters: {} }),
      own: await composed.gateway.execute({ identity: { ...ownerIdentity, tenant_id: A }, tool_id: "email", action: "list_messages", parameters: {} })
    }));
    expect(out).toMatchObject({ ran: true, value: { cross: { ok: false, reason: "org_runtime_scope_mismatch" }, own: { ok: true } } });
    expect((await rows(B, "tool.denied")).filter((r) => r.reason === "org_runtime_scope_mismatch").length).toBe(before + 1);
    expect(transportCalls).toEqual(["email.list_messages"]);
  });
});

describe("F3: rotasjonsmålingen per eierkontrollert org", () => {
  it("målingen går over P, A og C (eierkontrollert), ikke ekstern B (DEFERRED) eller suspendert D (utelatt av katalogfilteret)", async () => {
    for (const tenant of ALL) await secretRef(tenant, "slack", "dev", 400);
    const composed = await compose("observe", "api", { membership: true, vault: "observe" });
    const targets = await composed.org.rotationTargets(P);
    for (const tenantId of targets) await composed.vault?.rotationSweep(tenantId);
    expect(targets).toEqual([P, A, C]);
    const measured = async (tenant: string): Promise<number> => (await rows(tenant, "vault.rotation_overdue")).length;
    expect({ P: await measured(P), A: await measured(A), B: await measured(B), C: await measured(C), D: await measured(D) }).toEqual({ P: 1, A: 1, B: 0, C: 1, D: 0 });
  });
});

describe("finansavstemmingens varsel: eieren varsles også for andre orger enn primærtenanten", () => {
  it("enforce: funnet i A varsles (porten nekter ikke), og sveipet bokfører ingen feil", async () => {
    const composed = await compose("enforce", "api", { membership: true });
    await seedFinding(A, "evt_mc9f_enforce");
    const recorded: unknown[] = [];
    const out = await reconcileSweep(composed.gateway, { record: (tenant: string, what: unknown) => { recorded.push([tenant, String(what)]); } } as never);
    expect(recorded).toEqual([]);
    expect(out[A]).toMatchObject({ findings_new: 1, notified: true });
    // varselet bærer eierens identitet og går utenfor org-konteksten
    expect(notifications()).toEqual([{ tool: "telegram.notify", identity: P, context: undefined, ok: true }]);
    expect(transportCalls).toEqual(["telegram.notify"]);
  });

  it("et nektet varselkall er en FEIL i notifieren (aldri «sendt»); et vellykket kall klippes og får en idempotensnøkkel per kjøring", async () => {
    const calls: Array<{ tool_id: string; parameters: unknown; idempotency_key?: string }> = [];
    let ok = false;
    const gateway = { execute: async (input: { tool_id: string; parameters: unknown; idempotency_key?: string }) => { calls.push(input); return ok ? { ok: true } : { ok: false, reason: "org_runtime_scope_mismatch" }; } };
    const alert = financeAlertNotifier(gateway as never, () => ownerIdentity, "off");
    await expect(alert.notify({ run_id: "run-1", text: "a".repeat(5000) } as never)).rejects.toThrow("notify_failed:org_runtime_scope_mismatch");
    ok = true;
    await expect(alert.notify({ run_id: "run-2", text: "kort" } as never)).resolves.toBeUndefined();
    expect(calls.map((c) => [c.tool_id, c.idempotency_key, (c.parameters as { message: string }).message.length])).toEqual([["telegram", "finance-reconcile:run-1", 3900], ["telegram", "finance-reconcile:run-2", 4]]);
  });
});

describe("finansvarselet når kanalen ikke er satt opp: ekte gateway og ekte TelegramTransport", () => {
  it("bare en MÅLT «finnes ikke» er «ikke satt opp»; en hemmelighet som ikke kan leses nå er en vanlig feil", async () => {
    const values = new Map<string, string>();
    const unreachable = new Set<string>();
    const secrets = {
      name: "t",
      get: async (ref: string): Promise<string | null> => (unreachable.has(ref) ? null : values.get(ref) ?? null),
      presence: async (ref: string): Promise<"present" | "absent" | "unknown"> => (unreachable.has(ref) ? "unknown" : values.has(ref) ? "present" : "absent")
    };
    const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: OWNER_TENANTS } });
    const gateway = new ToolGateway(db.app, policy, secrets);
    gateway.register(firstWaveTools({ telegram: new TelegramTransport(() => secrets.get("JARVIS_TELEGRAM_CHAT_ID")) }).find((d) => d.tool_id === "telegram" && d.action === "notify")!);
    const alert = financeAlertNotifier(gateway, () => ownerIdentity, "off");
    let run = 0;
    const outcome = async (): Promise<[boolean, string]> => {
      const error = await alert.notify({ tenant_id: A, run_id: `run-channel-${++run}`, text: "syntetisk" }).then(() => undefined, (e: Error) => e);
      return [error instanceof FinanceAlertChannelNotConfiguredError, error?.message ?? "sendt"];
    };
    expect(await outcome()).toEqual([true, "notify_not_configured:credential_unavailable"]);
    unreachable.add("JARVIS_TELEGRAM_TOKEN");
    expect(await outcome()).toEqual([false, "notify_failed:credential_unavailable"]);
    unreachable.clear();
    values.set("JARVIS_TELEGRAM_TOKEN", "syntetisk-verdi");
    expect(await outcome()).toEqual([true, "notify_not_configured:tool_failed:telegram_chat_id_not_configured"]);
    unreachable.add("JARVIS_TELEGRAM_CHAT_ID");
    expect(await outcome()).toEqual([false, "notify_failed:tool_failed:telegram_chat_id_not_configured"]);
  });

  it("med org-hvelvet i enforce er et NEKTET oppslag aldri «ikke satt opp»; chat-id-en måles fortsatt av den eldre leseren (ekte vault v2-resolver)", async () => {
    const tenant = "t-mc9f-notify";
    const unregistered = "t-mc9f-notify-legacy";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
    // Registrert ref for Telegram-tokenet der bare planlagte jobber får lese: et interaktivt kall nektes i enforce, og den eldre leseren har ingen verdi (`secretPresence` svarer «mangler»).
    await new SecretRefRegistry(db.admin).register({
      tenant_id: tenant, environment: "dev", purpose: "payments", connector_id: "telegram", credential_ref: "JARVIS_TELEGRAM_TOKEN",
      vault_locator: `orgs/${tenant}/dev/K_TELEGRAM`, risk_class: "B", allowed_job_classes: ["scheduled"], last_rotated_at: new Date().toISOString()
    }, ACTOR);
    const values = new Map<string, string>();
    const secrets = {
      name: "t",
      get: async (ref: string): Promise<string | null> => values.get(ref) ?? null,
      presence: async (ref: string): Promise<"present" | "absent" | "unknown"> => (values.has(ref) ? "present" : "absent")
    };
    const vault = await startVaultV2({ pool: db.app, processKind: "api", env: { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "dev", INFISICAL_ENV: "dev" }, signals: new RecordingVaultSignalSink(), log: () => undefined });
    cleanups.push(() => vault.dispose());
    const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [tenant, unregistered] } });
    const gateway = new ToolGateway(db.app, policy, secrets, undefined, undefined, { ...vault.gateway });
    gateway.register(firstWaveTools({ telegram: new TelegramTransport(() => secrets.get("JARVIS_TELEGRAM_CHAT_ID")) }).find((d) => d.tool_id === "telegram" && d.action === "notify")!);
    let run = 0;
    const outcome = async (mode: "off" | "enforce", as = tenant): Promise<[boolean, string]> => {
      const alert = financeAlertNotifier(gateway, () => ({ ...ownerIdentity, tenant_id: as }), mode);
      const error = await alert.notify({ tenant_id: A, run_id: `run-vault-${++run}`, text: "syntetisk" }).then(() => undefined, (e: Error) => e);
      return [error instanceof FinanceAlertChannelNotConfiguredError, error?.message ?? "sendt"];
    };
    expect(await outcome("enforce")).toEqual([false, "notify_failed:credential_unavailable"]);
    // Kontrast (samme avslag uten modusen): svaret ville vært lest som «ikke satt opp», varselet ville aldri gitt `gave_up`.
    expect(await outcome("off")).toEqual([true, "notify_not_configured:credential_unavailable"]);
    // En tenant uten registrert ref (eldre leser) i enforce: token finnes, chat-id mangler -> det er en MÅLT «finnes ikke».
    values.set("JARVIS_TELEGRAM_TOKEN", "syntetisk-verdi");
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [unregistered]);
    expect(await outcome("enforce", unregistered)).toEqual([true, "notify_not_configured:tool_failed:telegram_chat_id_not_configured"]);
  });

  it("api-komposisjonen gir varsleren hvelvets modus", () => {
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toContain("notifier: financeAlertNotifier(toolGateway, () => ownerIdentity as never, vaultV2.mode)");
  });
});

describe("kartlegging: sveipene som gjør verktøykall, porten i observe, eierkontrollert org", () => {
  it("brief, situasjon, de tre Q-48-sveipene og finansavstemmingen: ingen org_runtime.would_deny, og kallene bærer riktig tenant", async () => {
    await db.admin.query(
      `INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, priority, detection_method, confidence)
       VALUES ('ol-mc9f', $1, 'business', 'overdue_followup', 'k-mc9f', 'syntetisk løkke', 'high', 'deterministic', 0.95)`, [A]
    );
    const composed = await compose("observe", "api");
    const business = new BusinessService(db.app);
    const openLoops = new OpenLoopService(db.app);
    const engine = new SituationEngine(db.app, new DomainPauseRegistry(db.app, { owner_person_id: OWNER }), { owner_person_id: OWNER }, { definitionLookup: (tool, action) => composed.gateway.get(tool, action) });
    const before = Number((await db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'org_runtime.would_deny'")).rows[0].n);
    const perSweep: Record<string, Call[]> = {};
    const measure = async (name: string, run: () => Promise<unknown>): Promise<void> => {
      calls.length = 0;
      await run();
      perSweep[name] = [...calls];
    };
    await measure("business-weekly-brief", () => runBusinessWeeklyBriefForAllTenants(db.app, composed.gateway, briefIdentity));
    await measure("situation-sweep", () => runSituationSweepForAllTenants(db.app, { openLoops, engine, gateway: composed.gateway, identityFor: (tenantId) => briefIdentity(tenantId) }));
    await measure("business-events-sync", () => runBusinessEventSyncForAllTenants(db.app, new BusinessEventSyncService(composed.gateway, business, openLoops, "owner@example.test")));
    await measure("conversation-graph-sync", () => runConversationGraphSyncForAllTenants(db.app, new ConversationGraphSyncService(composed.gateway, business, new ConversationGraphService(db.app), "owner@example.test")));
    await measure("support-inbox-sync", () => runSupportInboxSyncForAllTenants(db.app, new SupportEmailService(composed.gateway, business, new SupportService(db.app), "owner@example.test", ["support@example.test"])));
    for (const [name, list] of Object.entries(perSweep)) {
      const forA = list.filter((c) => c.identity === A);
      expect(forA.length, `${name}: ingen kall for A å kartlegge`).toBeGreaterThan(0);
      // observe: utfallet er uendret for alle, og HVERT kall bærer tenanten til iterasjonen det skjedde i
      expect(list.filter((c) => c.context !== c.identity), name).toEqual([]);
    }
    // finansavstemmingen: varselet til eieren har eierens identitet og sendes utenfor org-konteksten
    await seedFinding(A, "evt_mc9f_map");
    await measure("finance-reconcile-sweep", () => reconcileSweep(composed.gateway));
    expect(perSweep["finance-reconcile-sweep"]).toEqual([{ tool: "telegram.notify", identity: P, context: undefined, ok: true }]);
    const would = (await db.admin.query("SELECT tenant_id, tool_id, action, reason FROM audit_events WHERE type = 'org_runtime.would_deny' ORDER BY audit_id")).rows;
    console.log(JSON.stringify({ msg: "mc9b_observe_mapping", calls: Object.fromEntries(Object.entries(perSweep).map(([n, l]) => [n, l.map((c) => `${c.tool}@${c.identity}:${c.ok ? "ok" : "denied"}`)])), would_deny: would.slice(before) }));
    expect(would.slice(before)).toEqual([]);
  });
});
