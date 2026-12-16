import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { ConnectionAccessGate, OrgSecretResolver, PgConnectionAuditSink, PgConnectionReader, PgSecretRefReader } from "@jarvis/core";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type ToolDefinition, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import { ACTOR, ConnectionsKit } from "../../core/test/support/connections-db.ts";
import { RecordingConnectionSignalSink, testCatalog } from "../../core/test/support/connections-fakes.ts";
import { FakeOrgVaultReader, InMemoryMachineIdentityProvider, MemoryVaultAuditSink, RecordingVaultSignalSink } from "../../core/test/support/vault-v2-fakes.ts";

/**
 * WP-MC6a fiks-runde 1 (F1, D2): DENY-WINS mot ekte Postgres, den ekte `PgConnectionReader`/`ConnectionAccessGate`, den ekte `ToolGateway` og den ekte MC5b-resolveren (`OrgSecretResolver`). Dette er review B sin A3-probe snudd til regresjonstester:
 * en tilbakekalt eller suspendert rad stopper connectoren i omfanget (tenant, miljø) selv når en annen rad for samme connector er aktiv (tidligere: NOEN tilgjengelig rad tillot kallet, med den TILBAKEKALTES hemmelighet).
 * Den eldre atferden er uendret og bevist her også: én rad, ingen rad (uregistrert = den eldre stien), annet miljø og annen tenant, og en avviklet rad ved siden av en aktiv (A10).
 */
class CredentialTransport implements ToolTransport {
  readonly credentials: string[] = [];
  async invoke(_action: string, _p: Record<string, JsonValue>, credential: string, _c: ToolInvocationContext): Promise<{ data?: JsonValue }> {
    this.credentials.push(credential);
    return { data: { ok: true } };
  }
}
function def(over: Partial<ToolDefinition> & { tool_id: string; action: string; transport: ToolTransport }): ToolDefinition {
  return {
    description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"], capability_class: "A", scopes: [], reversible: true, rollback_procedure: "manuell rutine",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "JARVIS_SLACK_BOT_TOKEN", output_trust: "internal", ...over
  } as ToolDefinition;
}

let kit: ConnectionsKit;
let policy: PolicyGateway;
const OWNER = `person-fix1-owner-${Date.now().toString(36)}`;
const identity = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: "sess-fix1", device_id: "dev-pc", channel: "api", auth_strength: "active" });
const fresh: string[] = [];
let seq = 0;
async function freshTenant(): Promise<string> {
  const tenant = `tenant-fix1-dw-${++seq}`;
  await kit.addTenant(tenant);
  await kit.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  fresh.push(tenant);
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [...fresh] } });
  return tenant;
}

beforeAll(async () => {
  kit = await ConnectionsKit.start("fix1-dw", []);
  await kit.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
}, 240_000);
afterAll(async () => {
  await kit?.stop();
}, 120_000);

async function secretRefWithClaim(tenant: string, locatorKey: string, credentialRef: string | null, connector = "slack"): Promise<string> {
  const id = kit.srefId();
  await kit.txn(async (cl) => {
    await cl.query(
      `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
       VALUES ($1,$2,'prod','payments',$3,$4,$5,'B',180,ARRAY['interactive'],'system:test', now())`,
      [id, tenant, connector, credentialRef, `orgs/${tenant}/prod/${locatorKey}`]
    );
    await cl.query("INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'registered',NULL,'active','registered','system:test')", [`se${kit.next()}`, tenant, id]);
  });
  return id;
}

async function verifyAndActivate(tenant: string, connectionId: string): Promise<void> {
  await kit.registry.recordVerification(tenant, connectionId, { outcome: "verified", expires_at: null }, ACTOR);
  await kit.registry.activate(tenant, connectionId, ACTOR);
}

const signals = new RecordingConnectionSignalSink();
const realGate = (mode: "observe" | "enforce" = "enforce", environment: "prod" | "dev" = "prod"): ConnectionAccessGate =>
  new ConnectionAccessGate({ mode, environment, catalog: testCatalog(), reader: new PgConnectionReader(kit.db.app), audit: new PgConnectionAuditSink(kit.db.app), signals });
const deniedRows = async (tenant: string, type = "connection.denied"): Promise<Array<{ reason: string | null; payload: Record<string, unknown> }>> =>
  (await kit.db.admin.query("SELECT reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;
const request = (tenant: string, over: Record<string, unknown> = {}) => ({ tenant_id: tenant, person_id: OWNER, tool_id: "slack", action: "read", action_class: "B" as const, credential_ref: "JARVIS_SLACK_BOT_TOKEN", ...over });

describe("A3-RESULT (regresjon): den tilbakekalte radens kall går ikke lenger gjennom fordi en annen rad er aktiv", () => {
  it("to levende slack-rader; den som eier hemmeligheten kallet bruker tilbakekalles (leak): lesing og skriving nektes med connection_unavailable, INGEN hemmelighet leses, connection.denied revideres, og avvikling åpner connectoren igjen", async () => {
    const t = await freshTenant();
    const claimed = await secretRefWithClaim(t, "KEY1", "JARVIS_SLACK_BOT_TOKEN");
    const other = await secretRefWithClaim(t, "KEY2", null);
    const c1 = await kit.register({ tenant_id: t, connector_id: "slack", secret_ref_id: claimed });
    await verifyAndActivate(t, c1.connection_id);
    const c2 = await kit.register({ tenant_id: t, connector_id: "slack", secret_ref_id: other });
    await verifyAndActivate(t, c2.connection_id);

    const vault = new FakeOrgVaultReader("prod");
    vault.set(`orgs/${t}/prod/KEY1`, "value-of-connection-ONE-leaked");
    vault.set(`orgs/${t}/prod/KEY2`, "value-of-connection-TWO");
    const resolver = new OrgSecretResolver({
      mode: "enforce", environment: "prod", defaultJobClass: "interactive", registry: new PgSecretRefReader(kit.db.app), audit: new MemoryVaultAuditSink(), signals: new RecordingVaultSignalSink(),
      identity: new InMemoryMachineIdentityProvider(), vault
    });
    const transport = new CredentialTransport();
    const gw = new ToolGateway(kit.db.app, policy, { name: "spy", get: async () => "legacy-should-not-be-used" }, undefined, undefined, { orgSecrets: resolver, connections: realGate() });
    gw.register(def({ tool_id: "slack", action: "read", transport }));
    gw.register(def({ tool_id: "slack", action: "send", transport, capability_class: "B", reversible: false }));

    const before = await gw.execute({ identity: identity(t), tool_id: "slack", action: "read", parameters: {} });
    expect(before.ok).toBe(true);
    expect(transport.credentials).toEqual(["value-of-connection-ONE-leaked"]);
    const readsBefore = vault.calls.length;

    expect((await kit.registry.revoke(t, c1.connection_id, "leak", ACTOR)).row.status).toBe("revoked");

    const readAfter = await gw.execute({ identity: identity(t), tool_id: "slack", action: "read", parameters: {} });
    const writeAfter = await gw.execute({ identity: identity(t), tool_id: "slack", action: "send", parameters: {} });
    expect(readAfter).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(writeAfter).toEqual({ ok: false, reason: "connection_unavailable" });
    // verken transporten eller hvelvet ble rørt av de nektede kallene
    expect(transport.credentials).toEqual(["value-of-connection-ONE-leaked"]);
    expect(vault.calls.length).toBe(readsBefore);
    const denied = await deniedRows(t);
    expect(denied.length).toBeGreaterThanOrEqual(1);
    for (const row of denied) {
      expect(row.reason).toBe("connection_revoked");
      expect(row.payload["connection_id"]).toBe(c1.connection_id);
    }
    expect(await deniedRows(t, "connection.would_deny")).toEqual([]);

    // retire av den tilbakekalte raden åpner connectoren igjen (den andre raden er aktiv); resolveren er uendret (MC5b), så kallet går gjennom igjen
    await kit.registry.retire(t, c1.connection_id, "owner_decision", ACTOR);
    const reopened = await gw.execute({ identity: identity(t), tool_id: "slack", action: "read", parameters: {} });
    expect(reopened.ok).toBe(true);
  });
});

describe("A3-SHARED (regresjon): to rader som peker på SAMME secret_ref; en tilbakekalling av den ene stopper connectoren", () => {
  it("revoke av den ene gir deny med connection_revoked for den raden og retire åpner igjen; en tredje rad som SUSPENDERES gir connection_suspended mens de andre er aktive; resume åpner igjen", async () => {
    const t = await freshTenant();
    const shared = await secretRefWithClaim(t, "KEY1", "JARVIS_SLACK_BOT_TOKEN");
    const mk = async (): Promise<string> => {
      const r = await kit.register({ tenant_id: t, connector_id: "slack", secret_ref_id: shared });
      await verifyAndActivate(t, r.connection_id);
      return r.connection_id;
    };
    const a = await mk();
    const b = await mk();
    const gate = realGate();
    expect((await gate.evaluate(request(t))).kind).toBe("allow");
    await kit.registry.revoke(t, a, "leak", ACTOR);
    expect(await gate.evaluate(request(t))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    expect((await deniedRows(t)).at(-1)).toMatchObject({ reason: "connection_revoked", payload: { connection_id: a } });
    await kit.registry.retire(t, a, "owner_decision", ACTOR);
    expect(await gate.evaluate(request(t))).toMatchObject({ kind: "allow", connection_ids: [b] });
    const c = await mk();
    expect(await gate.evaluate(request(t))).toMatchObject({ kind: "allow", connection_ids: [b, c].sort() });
    await kit.registry.suspend(t, c, "incident_suspected", ACTOR);
    expect(await gate.evaluate(request(t))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    expect((await deniedRows(t)).at(-1)).toMatchObject({ reason: "connection_suspended", payload: { connection_id: c } });
    await kit.registry.resume(t, c, "owner_decision", ACTOR);
    expect(await gate.evaluate(request(t))).toMatchObject({ kind: "allow", connection_ids: [b, c].sort() });
  });
});

describe("A3-PENDING (regresjon): en ny ventende rad ved siden av en tilbakekalt gjenåpner IKKE lesing", () => {
  it("revoke + en ny pending rad: lesing (A) og skriving (B) er nektet så lenge den tilbakekalte raden finnes; etter retire er ren lesing (A) tillatt, skriving (B) nektet til raden er aktivert", async () => {
    const t = await freshTenant();
    const claimed = await secretRefWithClaim(t, "KEY1", "JARVIS_SLACK_BOT_TOKEN");
    const c1 = await kit.register({ tenant_id: t, connector_id: "slack", secret_ref_id: claimed });
    await verifyAndActivate(t, c1.connection_id);
    await kit.registry.revoke(t, c1.connection_id, "leak", ACTOR);
    const gate = realGate();
    const read = request(t, { action_class: "A" });
    const write = request(t, { action_class: "B" });
    expect((await gate.evaluate(read)).kind).toBe("deny");
    const pending = await kit.register({ tenant_id: t, connector_id: "slack" });
    expect(await gate.evaluate(read)).toEqual({ kind: "deny", reason: "connection_unavailable" });
    expect(await gate.evaluate(write)).toEqual({ kind: "deny", reason: "connection_unavailable" });
    await kit.registry.retire(t, c1.connection_id, "owner_decision", ACTOR);
    expect(await gate.evaluate(read)).toMatchObject({ kind: "allow", connection_ids: [pending.connection_id] });
    expect(await gate.evaluate(write)).toEqual({ kind: "deny", reason: "connection_unavailable" });
    // en ventende rad alene (uten en avviklet ved siden av) gir den presise koden for skriving
    const t2 = await freshTenant();
    await kit.register({ tenant_id: t2, connector_id: "slack" });
    expect(await gate.evaluate(request(t2, { action_class: "B" }))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    expect((await deniedRows(t2)).at(-1)).toMatchObject({ reason: "connection_pending_write" });
  });
});

describe("observe: samme deny-wins, men atferden er uendret (legacy) og connection.would_deny skrives", () => {
  it("to rader, den ene tilbakekalt: observe returnerer legacy og reviderer would_deny (aldri connection.denied)", async () => {
    const t = await freshTenant();
    const a = await kit.active({ tenant_id: t });
    await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, a.connection_id, "leak", ACTOR);
    expect(await realGate("observe").evaluate(request(t))).toEqual({ kind: "legacy" });
    expect(await deniedRows(t)).toEqual([]);
    const would = await deniedRows(t, "connection.would_deny");
    expect(would).toHaveLength(1);
    expect(would[0]).toMatchObject({ reason: "connection_revoked", payload: { connection_id: a.connection_id, would_deny: true } });
  });
});

describe("eldre atferd er UENDRET (én rad, ingen rad, annet miljø, annen tenant, avviklet ved siden av aktiv)", () => {
  it("én rad: aktiv tillater, suspendert og tilbakekalt nekter, resume tillater igjen; pending tillater kun lesing", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const gate = realGate();
    expect(await gate.evaluate(request(t))).toEqual({ kind: "allow", connection_ids: [row.connection_id] });
    await kit.registry.suspend(t, row.connection_id, "owner_decision", ACTOR);
    expect((await gate.evaluate(request(t))).kind).toBe("deny");
    await kit.registry.resume(t, row.connection_id, "owner_decision", ACTOR);
    expect((await gate.evaluate(request(t))).kind).toBe("allow");
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect((await gate.evaluate(request(t))).kind).toBe("deny");
    const t2 = await freshTenant();
    await kit.register({ tenant_id: t2, connector_id: "slack" });
    expect((await gate.evaluate(request(t2, { action_class: "A" }))).kind).toBe("allow");
    expect((await gate.evaluate(request(t2, { action_class: "B" }))).kind).toBe("deny");
  });

  it("ingen registrert rad = legacy (den eldre stien); en rad for en ANNEN connector, et annet miljø eller en annen tenant berører ikke kallet", async () => {
    const t = await freshTenant();
    const other = await freshTenant();
    const gate = realGate();
    expect(await gate.evaluate(request(t))).toEqual({ kind: "legacy" });
    const calendar = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    await kit.registry.revoke(t, calendar.connection_id, "leak", ACTOR);
    expect(await gate.evaluate(request(t))).toEqual({ kind: "legacy" });
    const dev = await kit.active({ tenant_id: t, connector_id: "slack", environment: "dev" });
    await kit.registry.revoke(t, dev.connection_id, "leak", ACTOR);
    expect(await gate.evaluate(request(t))).toEqual({ kind: "legacy" });
    const foreign = await kit.active({ tenant_id: other, connector_id: "slack" });
    await kit.registry.revoke(other, foreign.connection_id, "leak", ACTOR);
    expect(await gate.evaluate(request(t))).toEqual({ kind: "legacy" });
    // men en dev-prosess ser dev-raden
    expect((await realGate("enforce", "dev").evaluate(request(t))).kind).toBe("deny");
  });

  it("A10: en ny aktiv rad slår en AVVIKLET (ingen stoppet rad), og en avviklet rad alene nekter", async () => {
    const t = await freshTenant();
    const gate = realGate();
    const first = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, first.connection_id, "leak", ACTOR);
    await kit.registry.retire(t, first.connection_id, "owner_decision", ACTOR);
    expect(await gate.evaluate(request(t))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    expect((await deniedRows(t)).at(-1)).toMatchObject({ reason: "connection_retired" });
    const second = await kit.active({ tenant_id: t });
    expect(await gate.evaluate(request(t))).toEqual({ kind: "allow", connection_ids: [second.connection_id] });
  });
});

describe("D2: en delt credential_ref + et ukjent verktøy treffer FLERE connectorer; kallet nektes når NOEN av dem nektes", () => {
  const shared = (tenant: string) => request(tenant, { tool_id: "mystery_tool", credential_ref: "JARVIS_GOOGLE_TOKEN" });

  it("kalender og disk: begge uregistrert = legacy; bare disk aktiv = tillat; kalender tilbakekalt og disk aktiv = nekt (og omvendt); begge aktive = tillat med begge id-er", async () => {
    const t = await freshTenant();
    const gate = realGate();
    expect(await gate.evaluate(shared(t))).toEqual({ kind: "legacy" });
    const drive = await kit.active({ tenant_id: t, connector_id: "google_drive" });
    expect(await gate.evaluate(shared(t))).toEqual({ kind: "allow", connection_ids: [drive.connection_id] });
    const calendar = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    expect(await gate.evaluate(shared(t))).toEqual({ kind: "allow", connection_ids: [calendar.connection_id, drive.connection_id].sort() });
    await kit.registry.revoke(t, calendar.connection_id, "leak", ACTOR);
    expect(await gate.evaluate(shared(t))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    expect((await deniedRows(t)).at(-1)).toMatchObject({ reason: "connection_revoked", payload: { connection_id: calendar.connection_id } });
    // det kjente verktøyet «drive» treffer kun disk-connectoren og går fortsatt gjennom
    expect(await gate.evaluate(request(t, { tool_id: "drive", credential_ref: "JARVIS_GOOGLE_TOKEN" }))).toEqual({ kind: "allow", connection_ids: [drive.connection_id] });
    await kit.registry.retire(t, calendar.connection_id, "owner_decision", ACTOR);
    // kalenderen er nå avviklet (registrert, ikke i bruk) og nekter det tvetydige kallet; det er fail closed
    expect(await gate.evaluate(shared(t))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    expect((await deniedRows(t)).at(-1)).toMatchObject({ reason: "connection_retired" });
    await kit.registry.suspend(t, drive.connection_id, "owner_decision", ACTOR);
    expect((await gate.evaluate(shared(t))).kind).toBe("deny");
  });

  it("gjennom den ekte ToolGateway: et verktøy som deler credential_ref med to connectorer nektes når den ene er stoppet", async () => {
    const t = await freshTenant();
    const calendar = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    await kit.active({ tenant_id: t, connector_id: "google_drive" });
    const transport = new CredentialTransport();
    const gw = new ToolGateway(kit.db.app, policy, { name: "spy", get: async () => "legacy-value" }, undefined, undefined, { connections: realGate() });
    gw.register(def({ tool_id: "mystery_tool", action: "read", transport, credential_ref: "JARVIS_GOOGLE_TOKEN" }));
    expect((await gw.execute({ identity: identity(t), tool_id: "mystery_tool", action: "read", parameters: {} })).ok).toBe(true);
    await kit.registry.suspend(t, calendar.connection_id, "incident_suspected", ACTOR);
    expect(await gw.execute({ identity: identity(t), tool_id: "mystery_tool", action: "read", parameters: {} })).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(transport.credentials).toHaveLength(1);
  });
});

describe("F4 (dedupe): porten sin revisjon mot ekte Postgres og den ekte ToolGateway", () => {
  it("25 kall mot en tilbakekalt tilkobling nektes ALLE (ingen hemmelighet, ingen transport), Tool Gateway skriver tool.denied per kall, men porten skriver ÉN connection.denied og ÉT signal; etter vinduet bærer neste rad suppressed_count=24 i revisjonen og i signalet", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const clock = { ms: Date.now() };
    const sink = new RecordingConnectionSignalSink();
    const gate = new ConnectionAccessGate({
      mode: "enforce", environment: "prod", catalog: testCatalog(), reader: new PgConnectionReader(kit.db.app), audit: new PgConnectionAuditSink(kit.db.app), signals: sink, now: () => new Date(clock.ms)
    });
    const transport = new CredentialTransport();
    const reads: string[] = [];
    const gw = new ToolGateway(kit.db.app, policy, { name: "spy", get: async (ref: string) => { reads.push(ref); return "legacy-value"; } }, undefined, undefined, { connections: gate });
    gw.register(def({ tool_id: "slack", action: "read", transport }));
    for (let i = 0; i < 25; i += 1) expect(await gw.execute({ identity: identity(t), tool_id: "slack", action: "read", parameters: {} }), `kall ${i}`).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(transport.credentials).toEqual([]);
    expect(reads).toEqual([]);
    expect(await deniedRows(t)).toHaveLength(1);
    expect(await kit.auditCount(t, "tool.denied")).toBe(25);
    expect(sink.ofKind("denied")).toHaveLength(1);

    clock.ms += 60_000;
    expect(await gw.execute({ identity: identity(t), tool_id: "slack", action: "read", parameters: {} })).toEqual({ ok: false, reason: "connection_unavailable" });
    const rows = await deniedRows(t);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.payload).not.toHaveProperty("suppressed_count");
    expect(rows[1]).toMatchObject({ reason: "connection_revoked", payload: { connection_id: row.connection_id, suppressed_count: 24 } });
    expect(sink.ofKind("denied")).toHaveLength(2);
    expect(sink.ofKind("denied")[1]).toMatchObject({ connection_id: row.connection_id, code: "connection_revoked", suppressed_count: 24 });
    expect(await kit.auditCount(t, "tool.denied")).toBe(26);
  });
});
