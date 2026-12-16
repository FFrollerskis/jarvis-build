import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract, JsonValue } from "@jarvis/contracts";
import { ConnectionAccessGate, PgConnectionAuditSink, PgConnectionReader, type ConnectionGate, type ConnectionGateOutcome, type ConnectionGateRequest } from "@jarvis/core";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, connectionDenial, explainToolFailure, type ToolDefinition, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import { ACTOR, ConnectionsKit } from "../../core/test/support/connections-db.ts";
import { RecordingConnectionSignalSink, testCatalog } from "../../core/test/support/connections-fakes.ts";

/**
 * WP-MC6a (K4): kroken `ToolGatewayOptions.connections` i `ToolGateway.execute` mot ekte Postgres (runtime-rollen; registeret og revisjonen) og den ekte `ConnectionAccessGate`:
 *  A. kroken UTELATT (flagg AV) er main: registeret leses ALDRI (ingen spørring mot tilkoblingstabellene), og en tilbakekalt tilkobling påvirker ingenting.
 *  B. `observe`: atferden er UENDRET (kallet går gjennom, samme credential), og `connection.would_deny` skrives.
 *  C. `enforce`: suspendert/tilbakekalt/avviklet (og pending for skriving) nektes med ÉN kode (`connection_unavailable`) uten at noen hemmelighet leses og uten at transporten kalles; uregistrert, annen tenant og annet miljø er legacy.
 *  D. REKKEFØLGEN bevist: eier-binding, `credential_ref_resolver` og den GLOBALE fryseren/tilbakekallingen avgjøres FØR porten (porten spørres ikke), og porten avgjøres FØR hemmelighetsoppløsning (`secrets.get`, MC5b-resolveren) og godkjenningens nonce; ingen vei der en org-revoke omgår den globale, og omvendt.
 *  E. delegerte tilkoblinger og jobber: neste kall etter en tilbakekalling/suspendering er nektet (ingen stille fortsettelse); medlemskap og organisasjon per kall.
 *  F. klasse C/D: kontrollen kjøres på nytt rett før leverandørkallet (reservasjonen frigis, `recheck_connection_unavailable`); Finance Gateway/policy er uendret (godkjenning kreves fortsatt).
 *  G. unntak (sikkerhetsbrytere/selvgjenoppretting), fail-closed ved feil, modellens forklaring uten orakel.
 */
class CredentialTransport implements ToolTransport {
  readonly credentials: string[] = [];
  readonly actions: string[] = [];
  readonly contexts: ToolInvocationContext[] = [];
  onInvoke: ((action: string) => Promise<void>) | null = null;
  /** Tilstanden klasse D-kjeden leser før og etter (en mutasjon flytter den). */
  private phase: "before" | "after" = "before";
  async invoke(action: string, _parameters: Record<string, JsonValue>, credential: string, context: ToolInvocationContext): Promise<{ external_id?: string; data?: JsonValue }> {
    this.actions.push(action);
    this.credentials.push(credential);
    this.contexts.push(context);
    if (this.onInvoke !== null) {
      const hook = this.onInvoke;
      this.onInvoke = null;
      await hook(action);
    }
    if (action === "read") return { data: { phase: this.phase } };
    if (action === "mutate") this.phase = "after";
    return { external_id: "ext-1", data: { phase: this.phase } };
  }
  get mutations(): number {
    return this.actions.filter((a) => a === "mutate").length;
  }
}

type Overrides = { [K in keyof ToolDefinition]?: ToolDefinition[K] | undefined };
/** Tilleggsdefinisjoner i en rigg: verktøyet og transporten settes av riggen, kun handlingen er påkrevd. */
type ExtraDef = Omit<Overrides, "action" | "tool_id" | "transport"> & { action: string };
function def(over: Overrides & { tool_id: string; action: string; transport: ToolTransport }): ToolDefinition {
  const base = {
    description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"], capability_class: "A", scopes: [], reversible: true, rollback_procedure: "manuell rutine",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "JARVIS_SLACK_BOT_TOKEN", output_trust: "internal"
  };
  const merged: Record<string, unknown> = { ...base, ...over };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged as unknown as ToolDefinition;
}

const T = "tenant-mc6a-gw";
const OTHER = "tenant-mc6a-gw-other";
const identity = (tenant = T, person = OWNER): IdentityContext => ({ person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: "sess-mc6a", device_id: "dev-pc", channel: "api", auth_strength: "active" });

let OWNER = "person-mc6a-owner";
let kit: ConnectionsKit;
let policy: PolicyGateway;
const SECRET = `secret-${Date.now().toString(36)}-aaaa`;
const signals = new RecordingConnectionSignalSink();

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-gw", [T, OTHER]);
  OWNER = `person-mc6a-owner-${Date.now().toString(36)}`;
  await kit.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const tenant of [T, OTHER]) await kit.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T, OTHER] } });
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

const realGate = (mode: "observe" | "enforce", environment: "prod" | "staging" = "prod"): ConnectionAccessGate =>
  new ConnectionAccessGate({ mode, environment, catalog: testCatalog(), reader: new PgConnectionReader(kit.db.app), audit: new PgConnectionAuditSink(kit.db.app), signals });

class SpyGate implements ConnectionGate {
  readonly requests: ConnectionGateRequest[] = [];
  constructor(readonly mode: "observe" | "enforce", private readonly outcome: ConnectionGateOutcome | "throw") {}
  evaluate(request: ConnectionGateRequest): Promise<ConnectionGateOutcome> {
    this.requests.push(request);
    return this.outcome === "throw" ? Promise.reject(new Error("gate boom")) : Promise.resolve(this.outcome);
  }
}

interface Rig { gw: ToolGateway; transport: CredentialTransport; gets: string[] }
function rig(options: ConstructorParameters<typeof ToolGateway>[5], extra: { controls?: OwnerControls; defs?: ExtraDef[]; pool?: ConstructorParameters<typeof ToolGateway>[0]; policy?: PolicyGateway } = {}): Rig {
  const gets: string[] = [];
  const secrets = { name: "spy", get: async (ref: string) => { gets.push(ref); return SECRET; } };
  const transport = new CredentialTransport();
  const gw = new ToolGateway(extra.pool ?? kit.db.app, extra.policy ?? policy, secrets, extra.controls, undefined, options);
  gw.register(def({ tool_id: "slack", action: "read", transport }));
  gw.register(def({ tool_id: "slack", action: "send", transport, capability_class: "B", reversible: false }));
  for (const d of extra.defs ?? []) gw.register(def({ tool_id: "slack", transport, ...d }));
  return { gw, transport, gets };
}
const call = (gw: ToolGateway, over: Record<string, unknown> = {}) => gw.execute({ identity: identity(), tool_id: "slack", action: "read", parameters: {}, ...over } as Parameters<ToolGateway["execute"]>[0]);
const auditCount = async (tenant: string, type: string, reason?: string): Promise<number> =>
  Number((await kit.db.admin.query(`SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = $2${reason !== undefined ? " AND reason = $3" : ""}`, reason !== undefined ? [tenant, type, reason] : [tenant, type])).rows[0]!.n);

let tenantSeq = 0;
/** En fersk tenant (eieren er medlem og policy-eier), så radene fra ulike tester aldri blandes. */
async function freshTenant(): Promise<string> {
  const tenant = `tenant-mc6a-gw-${++tenantSeq}`;
  await kit.addTenant(tenant);
  await kit.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  fresh.push(tenant);
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T, OTHER, ...fresh] } });
  return tenant;
}
const fresh: string[] = [];

describe("A: kroken utelatt (flagg AV) er main", () => {
  it("registeret leses aldri: en tilbakekalt tilkobling påvirker ingenting, og ingen spørring nevner tilkoblingstabellene", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const statements: string[] = [];
    const recording = new Proxy(kit.db.app, {
      get(target, prop, receiver) {
        if (prop === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, { get(c, p, r) { return p === "query" ? (...args: unknown[]) => { statements.push(String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "")); return (c.query as (...a: unknown[]) => unknown)(...args); } : Reflect.get(c, p, r); } });
          };
        }
        if (prop === "query") return (...args: unknown[]) => { statements.push(String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "")); return (target.query as (...a: unknown[]) => unknown)(...args); };
        return Reflect.get(target, prop, receiver);
      }
    });
    const r = rig({}, { pool: recording as unknown as ConstructorParameters<typeof ToolGateway>[0] });
    for (const action of ["read", "send"]) expect((await call(r.gw, { identity: identity(t), action })).ok, action).toBe(true);
    expect(r.gets).toEqual(["JARVIS_SLACK_BOT_TOKEN", "JARVIS_SLACK_BOT_TOKEN"]);
    expect(r.transport.credentials).toEqual([SECRET, SECRET]);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter((s) => /service_connection|provider_verification/i.test(s))).toEqual([]);
    expect(await auditCount(t, "connection.denied")).toBe(0);
  });
});

describe("B: observe endrer aldri atferd", () => {
  it("en tilbakekalt tilkobling: kallet går gjennom med samme credential, og connection.would_deny skrives (ingen tool.denied)", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const off = rig({});
    const on = rig({ connections: realGate("observe") });
    const a = await call(off.gw, { identity: identity(t) });
    const b = await call(on.gw, { identity: identity(t) });
    expect(b).toEqual(a);
    expect(on.gets).toEqual(off.gets);
    expect(on.transport.credentials).toEqual(off.transport.credentials);
    expect(await auditCount(t, "connection.would_deny", "connection_revoked")).toBe(1);
    expect(await auditCount(t, "connection.denied")).toBe(0);
    expect(await auditCount(t, "tool.denied")).toBe(0);
  });

  it("en gate som kaster eller svarer deny i observe: ingen virkning (observe er aldri en sperre)", async () => {
    for (const gate of [new SpyGate("observe", "throw"), new SpyGate("observe", { kind: "deny", reason: "connection_unavailable" })]) {
      const r = rig({ connections: gate });
      expect((await call(r.gw)).ok).toBe(true);
      expect(gate.requests).toHaveLength(1);
      expect(r.gets).toEqual(["JARVIS_SLACK_BOT_TOKEN"]);
    }
  });
});

describe("C: enforce", () => {
  it("suspendert, tilbakekalt og avviklet nektes med ÉN kode; ingen hemmelighet leses, transporten kalles aldri; revisjon connection.denied + tool.denied", async () => {
    for (const stop of ["suspend", "revoke", "retire"] as const) {
      const t = await freshTenant();
      const row = await kit.active({ tenant_id: t });
      const r = rig({ connections: realGate("enforce") });
      expect((await call(r.gw, { identity: identity(t) })).ok, `before:${stop}`).toBe(true);
      const getsBefore = r.gets.length;
      const reason = { suspend: "owner_decision", revoke: "leak", retire: "owner_decision" }[stop] as "owner_decision" | "leak";
      await kit.registry[stop === "suspend" ? "suspend" : stop === "revoke" ? "revoke" : "retire"](t, row.connection_id, reason, ACTOR);
      for (const action of ["read", "send"]) expect(await call(r.gw, { identity: identity(t), action }), `${stop}:${action}`).toEqual({ ok: false, reason: "connection_unavailable" });
      expect(r.gets.length).toBe(getsBefore);
      expect(r.transport.actions).toEqual(["read"]);
      // F4 (fiks-runde 1) + F2 (fiksrunde 2): porten sin egen revisjon er dedupet per (tenant, tilkobling, kode, modus, handlingsklasse) og vindu; read (klasse A) og send (klasse B) er ulike klasser, så de er TO `connection.denied`-rader (en per klasse); Tool Gatewayens eget `tool.denied` er per kall og UENDRET (to).
      expect(await auditCount(t, "connection.denied")).toBe(2);
      expect((await kit.auditRows(t, "connection.denied")).map((x) => x.payload["action_class"])).toEqual(["A", "B"]);
      expect(await auditCount(t, "tool.denied", "connection_unavailable")).toBe(2);
    }
  });

  it("pending: kun ren lesing (klasse A); skriving nektes; aktiv og degradert er tillatt (degradert er en måling, aldri en sperre)", async () => {
    const t = await freshTenant();
    const row = await kit.register({ tenant_id: t });
    const r = rig({ connections: realGate("enforce") });
    expect((await call(r.gw, { identity: identity(t), action: "read" })).ok).toBe(true);
    expect(await call(r.gw, { identity: identity(t), action: "send" })).toEqual({ ok: false, reason: "connection_unavailable" });
    expect((await kit.auditRows(t, "connection.denied")).map((x) => x.reason)).toEqual(["connection_pending_write"]);
    const ref = await kit.secretRef(t, "prod", "slack");
    await kit.registry.link(t, row.connection_id, ref, ACTOR);
    await kit.registry.recordVerification(t, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await kit.registry.activate(t, row.connection_id, ACTOR);
    expect((await call(r.gw, { identity: identity(t), action: "send" })).ok).toBe(true);
    await kit.registry.markDegraded(t, row.connection_id, "rotation_overdue", ACTOR);
    expect((await call(r.gw, { identity: identity(t), action: "send" })).ok).toBe(true);
  });

  it("uregistrert connector, annen tenants tilkobling og annet miljø er legacy (eierens connectors er uendret): kallet går gjennom som uten kroken", async () => {
    const t = await freshTenant();
    const other = await freshTenant();
    const row = await kit.active({ tenant_id: other });
    await kit.registry.revoke(other, row.connection_id, "leak", ACTOR);
    const stg = await kit.active({ tenant_id: t, environment: "staging" });
    await kit.registry.revoke(t, stg.connection_id, "leak", ACTOR);
    const off = rig({});
    const on = rig({ connections: realGate("enforce") });
    for (const tenant of [t]) expect(await call(on.gw, { identity: identity(tenant) })).toEqual(await call(off.gw, { identity: identity(tenant) }));
    expect((await call(on.gw, { identity: identity(t), action: "send" })).ok).toBe(true);
    // en intern markør (ingen leverandør-secret) er legacy og leser ALDRI registeret
    let reads = 0;
    const real = new PgConnectionReader(kit.db.app);
    const counting = new ConnectionAccessGate({
      mode: "enforce", environment: "prod", catalog: testCatalog(), audit: new PgConnectionAuditSink(kit.db.app), signals,
      reader: { candidates: (q) => { reads += 1; return real.candidates(q); }, providerRows: (q) => { reads += 1; return real.providerRows(q); } }
    });
    const internal = rig({ connections: counting }, { defs: [{ action: "internal_op", credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN" }] });
    expect((await call(internal.gw, { identity: identity(other), action: "internal_op" })).ok).toBe(true);
    expect(reads).toBe(0);
    expect((await call(internal.gw, { identity: identity(other), action: "read" })).ok).toBe(false);
    expect(reads).toBe(1);
  });

  it("restricted_finance svekkes ikke: en aktiv finanstilkobling slipper IKKE forbi policy (klasse D uten godkjenning avslås av policy, ikke av porten), og en tilbakekalt nektes", async () => {
    const t = await freshTenant();
    const stripe = await kit.active({ tenant_id: t, connector_id: "stripe", mode: "restricted_finance", data_class: "SECRET_RESTRICTED" });
    const transport = new CredentialTransport();
    const strictPolicy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: "person-someone-else", owner_tenants: [t] } });
    const gw = new ToolGateway(kit.db.app, strictPolicy, { name: "s", get: async () => SECRET }, undefined, undefined, { connections: realGate("enforce") });
    gw.register(def({ tool_id: "finance_stripe", action: "refund", transport, capability_class: "D", reversible: false, credential_ref: "JARVIS_STRIPE_SECRET_KEY" }));
    const res = await gw.execute({ identity: identity(t), tool_id: "finance_stripe", action: "refund", parameters: {}, idempotency_key: "k-1" });
    expect(res.ok).toBe(false);
    expect((res as { reason: string }).reason).not.toBe("connection_unavailable");
    expect(transport.actions).toEqual([]);
    await kit.registry.revoke(t, stripe.connection_id, "leak", ACTOR);
    const ok = new ToolGateway(kit.db.app, policy, { name: "s", get: async () => SECRET }, undefined, undefined, { connections: realGate("enforce") });
    ok.register(def({ tool_id: "finance_stripe", action: "read", transport, credential_ref: "JARVIS_STRIPE_SECRET_KEY" }));
    expect(await ok.execute({ identity: identity(t), tool_id: "finance_stripe", action: "read", parameters: {} })).toEqual({ ok: false, reason: "connection_unavailable" });
  });

  it("delt credential (kalender/disk): en tilbakekalt kalender nekter kalender, ikke disk; forklaringen til modellen gir ingen orakel", async () => {
    const t = await freshTenant();
    const cal = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    await kit.registry.revoke(t, cal.connection_id, "leak", ACTOR);
    const transport = new CredentialTransport();
    const gw = new ToolGateway(kit.db.app, policy, { name: "s", get: async () => SECRET }, undefined, undefined, { connections: realGate("enforce") });
    gw.register(def({ tool_id: "calendar", action: "read", transport, credential_ref: "JARVIS_GOOGLE_TOKEN" }));
    gw.register(def({ tool_id: "drive", action: "read", transport, credential_ref: "JARVIS_GOOGLE_TOKEN" }));
    expect(await gw.execute({ identity: identity(t), tool_id: "calendar", action: "read", parameters: {} })).toEqual({ ok: false, reason: "connection_unavailable" });
    expect((await gw.execute({ identity: identity(t), tool_id: "drive", action: "read", parameters: {} })).ok).toBe(true);
    const explained = explainToolFailure("connection_unavailable", { tool_id: "calendar", action: "read" });
    expect(explained.retry).toBe("never");
    expect(explained.message).not.toMatch(/revok|tilbakekalt|suspend|avvikl|verifis|delegert|medlem/i);
  });
});

describe("D: rekkefølgen er bevist", () => {
  it("global frys og global tilbakekalling avgjøres FØR porten (porten spørres ikke); en aktiv org-tilkobling omgår aldri den globale, og en org-revoke omgår aldri den globale (begge retninger)", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const killSwitch = new KillSwitch();
    const controls = new OwnerControls(killSwitch);
    const spy = new SpyGate("enforce", { kind: "allow", connection_ids: [row.connection_id] });
    const r = rig({ connections: spy }, { controls });
    controls.freezeConnector("slack");
    expect(await call(r.gw, { identity: identity(t) })).toEqual({ ok: false, reason: "connector_frozen" });
    expect(spy.requests).toHaveLength(0);
    controls.unfreezeConnector("slack");
    controls.revokeCredential("JARVIS_SLACK_BOT_TOKEN");
    expect(await call(r.gw, { identity: identity(t) })).toEqual({ ok: false, reason: "credential_revoked" });
    expect(spy.requests).toHaveLength(0);
    controls.restoreCredential("JARVIS_SLACK_BOT_TOKEN");
    expect((await call(r.gw, { identity: identity(t) })).ok).toBe(true);
    expect(spy.requests).toHaveLength(1);
    // org-revoke (ekte port) slår når globalt er i orden; og global slår når org-tilkoblingen er aktiv
    const real = rig({ connections: realGate("enforce") }, { controls });
    expect((await call(real.gw, { identity: identity(t) })).ok).toBe(true);
    controls.freezeConnector("slack");
    expect(await call(real.gw, { identity: identity(t) })).toEqual({ ok: false, reason: "connector_frozen" });
    controls.unfreezeConnector("slack");
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect(await call(real.gw, { identity: identity(t) })).toEqual({ ok: false, reason: "connection_unavailable" });
    controls.freezeConnector("slack");
    expect(await call(real.gw, { identity: identity(t) })).toEqual({ ok: false, reason: "connector_frozen" });
  });

  it("eier-binding og credential_ref_resolver avgjøres FØR porten; porten får den LØSTE referansen; policy- og parameteravslag kommer også først", async () => {
    const spy = new SpyGate("enforce", { kind: "legacy" });
    const binding = { owner_person_id: OWNER, owner_tenants: [T], internalRefs: new Set<string>() };
    const bound = rig({ connections: spy, credentialBinding: binding });
    expect(await call(bound.gw, { identity: identity(T, "person-annen") })).toEqual({ ok: false, reason: "credential_not_bound_to_identity" });
    expect(spy.requests).toHaveLength(0);
    const resolving = rig({ connections: spy }, { defs: [{ action: "dyn", credential_ref_resolver: async () => "JARVIS_EMAIL_TOKEN" }, { action: "dyn_none", credential_ref_resolver: async () => null }] });
    expect((await call(resolving.gw, { action: "dyn" })).ok).toBe(true);
    expect(spy.requests.map((q) => q.credential_ref)).toEqual(["JARVIS_EMAIL_TOKEN"]);
    expect(await call(resolving.gw, { action: "dyn_none" })).toEqual({ ok: false, reason: "credential_ref_unresolved" });
    expect(spy.requests).toHaveLength(1);
    expect(await call(resolving.gw, { action: "unknown_action" })).toEqual({ ok: false, reason: "unknown_tool" });
    expect(await call(resolving.gw, { parameters: { tenant_id: "tenant-annen" } })).toEqual({ ok: false, reason: "scope_mismatch:tenant_id" });
    expect(spy.requests).toHaveLength(1);
    // forespørselen bærer den AUTENTISERTE identiteten, handling, klasse og korrelasjon (aldri parametere)
    await call(resolving.gw, { action: "send", task_id: "task-6", trace_id: "trace-6", parameters: { person_id: OWNER } });
    expect(spy.requests.at(-1)).toEqual({
      tenant_id: T, person_id: OWNER, session_id: "sess-mc6a", device_id: "dev-pc", tool_id: "slack", action: "send", action_class: "B", credential_ref: "JARVIS_SLACK_BOT_TOKEN",
      correlation: { task_id: "task-6", trace_id: "trace-6", policy_decision_id: expect.any(String) }
    });
  });

  it("porten avgjøres FØR hemmelighetsoppløsningen og FØR godkjenningens nonce: ved nektelse leses ingen hemmelighet (verken secrets.get eller MC5b-resolveren) og commit() kalles ikke; ved tillatelse kalles de i den rekkefølgen", async () => {
    const order: string[] = [];
    let commits = 0;
    const stubPolicy = {
      authorize: async () => {
        order.push("policy");
        return { decision: "ALLOW", reason: "ok", decision_id: "d-1", commit: async () => { commits += 1; order.push("commit"); return { ok: true }; } };
      }
    } as unknown as PolicyGateway;
    const resolver = { mode: "enforce" as const, resolve: async () => { order.push("orgSecrets"); return { kind: "value" as const, value: SECRET }; } };
    const gate: ConnectionGate = { mode: "enforce", evaluate: async () => { order.push("connections"); return gateOutcome; } };
    let gateOutcome: ConnectionGateOutcome = { kind: "deny", reason: "connection_unavailable" };
    const r = rig({ connections: gate, orgSecrets: resolver }, { policy: stubPolicy });
    expect(await call(r.gw, { action: "send" })).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(order).toEqual(["policy", "connections"]);
    expect(commits).toBe(0);
    expect(r.gets).toEqual([]);
    order.length = 0;
    gateOutcome = { kind: "allow", connection_ids: ["conn_" + "a".repeat(26)] };
    expect((await call(r.gw, { action: "send" })).ok).toBe(true);
    expect(order).toEqual(["policy", "connections", "orgSecrets", "commit"]);
    expect(commits).toBe(1);
  });
});

describe("E: delegerte tilkoblinger og jobber", () => {
  const mailTool = (): ExtraDef => ({ action: "read_mail", credential_ref: "JARVIS_EMAIL_TOKEN" });

  it("neste kall etter at medlemskapet er suspendert eller organisasjonen stoppet er nektet (per kall, uten sveip); gjeninnsatt gir tillatelse igjen", async () => {
    const t = await freshTenant();
    const p = await kit.member(t);
    await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: p, data_class: "PRIVATE" });
    await kit.passProvider(t, "gmail");
    const r = rig({ connections: realGate("enforce") }, { defs: [mailTool()] });
    const mail = (): ReturnType<typeof call> => call(r.gw, { identity: identity(t, p), action: "read_mail" });
    expect((await mail()).ok).toBe(true);
    await kit.setMember(p, t, { status: "suspended" });
    expect(await mail()).toEqual({ ok: false, reason: "connection_unavailable" });
    await kit.setMember(p, t, { status: "active" });
    expect((await mail()).ok).toBe(true);
    await kit.setOrgLifecycle(t, "suspended");
    expect(await mail()).toEqual({ ok: false, reason: "connection_unavailable" });
    await kit.setOrgLifecycle(t, "active");
    expect((await mail()).ok).toBe(true);
    expect((await kit.auditRows(t, "connection.denied")).map((x) => x.reason)).toEqual(["member_unusable", "org_not_active"]);
  });

  it("en delegert jobb (jobContract): første kall går, og NESTE kall etter en tilbakekalling er nektet; en annen persons kall er uberørt (legacy)", async () => {
    const t = await freshTenant();
    const p = await kit.member(t);
    const other = await kit.member(t);
    const row = await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: p, data_class: "PRIVATE" });
    await kit.passProvider(t, "gmail");
    const r = rig({ connections: realGate("enforce") }, { defs: [mailTool()] });
    const job = { task_id: "job-mc6a-1", owner_person_id: p, tenant_id: t, allowed_tools: ["slack"], allowed_memory_spaces: ["business"] } as unknown as JobContract;
    const jobCall = (): ReturnType<typeof call> => call(r.gw, { identity: identity(t, p), action: "read_mail", jobContract: job, task_id: "job-mc6a-1" });
    expect((await jobCall()).ok).toBe(true);
    const out = await kit.registry.revoke(t, row.connection_id, "offboarding", ACTOR);
    expect(out.changed).toBe(true);
    expect(await jobCall()).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(await jobCall()).toEqual({ ok: false, reason: "connection_unavailable" });
    const denied = await kit.auditRows(t, "connection.denied");
    expect(denied.at(-1)!.reason).toBe("connection_revoked");
    expect((await call(r.gw, { identity: identity(t, other), action: "read_mail" })).ok).toBe(true);
  });
});

describe("F: klasse C/D: kontrollen kjøres på nytt rett før leverandørkallet", () => {
  class FakeNotifier {
    sent: unknown[] = [];
    ready() { return true; }
    async notify(n: unknown) { this.sent.push(n); }
  }
  const dTool = (transport: ToolTransport): ToolDefinition => def({
    tool_id: "slack", action: "mutate", transport, capability_class: "D", reversible: false, preflight_action: "read", preflight_requires_target: true, postcondition_predicate: (after) => (after as { phase?: string }).phase === "after"
  });
  const ledger = async (key: string) => (await kit.db.admin.query("SELECT status, postcondition_reason FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as { status: string; postcondition_reason: string } | undefined;

  it("revoke ETTER startkontrollen (under preflight-lesingen): avslås før leverandørkallet, reservasjonen frigis (failed, ikke ukjent utfall), varsel sendes ikke; en ny aktiv tilkobling lar samme nøkkel prøves igjen", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const transport = new CredentialTransport();
    const notifier = new FakeNotifier();
    const gw = new ToolGateway(kit.db.app, policy, { name: "s", get: async () => SECRET }, undefined, undefined, { classDPipeline: { enforce: true, notifier }, connections: realGate("enforce") });
    gw.register(dTool(transport));
    transport.onInvoke = async () => {
      await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    };
    const key = `k-mc6a-${Date.now()}`;
    const res = await gw.execute({ identity: identity(t), tool_id: "slack", action: "mutate", parameters: {}, idempotency_key: key });
    expect(res).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(transport.mutations).toBe(0);
    expect(notifier.sent).toEqual([]);
    expect(await ledger(key)).toEqual({ status: "failed", postcondition_reason: "recheck_connection_unavailable" });
    expect((await kit.auditRows(t, "connection.denied")).map((x) => x.reason)).toEqual(["connection_revoked"]);
    // en tilbakekalt rad stopper connectoren til den er avviklet (deny-wins, F1): en ny aktiv rad alene gjenåpner ikke
    await kit.active({ tenant_id: t });
    expect(await gw.execute({ identity: identity(t), tool_id: "slack", action: "mutate", parameters: {}, idempotency_key: key })).toEqual({ ok: false, reason: "connection_unavailable" });
    await kit.registry.retire(t, row.connection_id, "owner_decision", ACTOR);
    expect((await gw.execute({ identity: identity(t), tool_id: "slack", action: "mutate", parameters: {}, idempotency_key: key })).ok).toBe(true);
    expect(transport.mutations).toBe(1);
  });

  it("revoke FØR kallet: avslås ved start (ingen ledger-rad, ingen preflight-lesing); porten spørres ikke to ganger når den allerede nektet", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const transport = new CredentialTransport();
    const gw = new ToolGateway(kit.db.app, policy, { name: "s", get: async () => SECRET }, undefined, undefined, { classDPipeline: { enforce: true, notifier: new FakeNotifier() }, connections: realGate("enforce") });
    gw.register(dTool(transport));
    const key = `k-mc6a-start-${Date.now()}`;
    expect(await gw.execute({ identity: identity(t), tool_id: "slack", action: "mutate", parameters: {}, idempotency_key: key })).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(transport.actions).toEqual([]);
    expect(await ledger(key)).toBeUndefined();
    expect(await auditCount(t, "connection.denied")).toBe(1);
  });

  it("tillatt tilkobling: klasse D kjører til ende og porten spørres to ganger (start og rett før leverandørkallet), og en klasse B uten pipeline spørres én gang", async () => {
    const t = await freshTenant();
    await kit.active({ tenant_id: t });
    const spy = new SpyGate("enforce", { kind: "allow", connection_ids: ["conn_" + "a".repeat(26)] });
    const transport = new CredentialTransport();
    const gw = new ToolGateway(kit.db.app, policy, { name: "s", get: async () => SECRET }, undefined, undefined, { classDPipeline: { enforce: true, notifier: new FakeNotifier() }, connections: spy });
    gw.register(dTool(transport));
    gw.register(def({ tool_id: "slack", action: "send", transport, capability_class: "B", reversible: false }));
    expect((await gw.execute({ identity: identity(t), tool_id: "slack", action: "mutate", parameters: {}, idempotency_key: `k-mc6a-ok-${Date.now()}` })).ok).toBe(true);
    expect(spy.requests).toHaveLength(2);
    expect(spy.requests.every((q) => q.action_class === "D")).toBe(true);
    spy.requests.length = 0;
    expect((await gw.execute({ identity: identity(t), tool_id: "slack", action: "send", parameters: {} })).ok).toBe(true);
    expect(spy.requests).toHaveLength(1);
  });
});

describe("G: unntak, feil og hjelperfunksjonen", () => {
  it("sikkerhetsbrytere og selvgjenoppretting spør aldri porten (eieren må alltid kunne stoppe og gjenopprette), også med en gate som nekter alt", async () => {
    const spy = new SpyGate("enforce", { kind: "deny", reason: "connection_unavailable" });
    const transport = new CredentialTransport();
    const gw = new ToolGateway(kit.db.app, policy, { name: "s", get: async () => SECRET }, undefined, undefined, { connections: spy });
    gw.register(def({ tool_id: "owner_controls", action: "restore_credential", transport, capability_class: "B", credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN" }));
    gw.register(def({ tool_id: "owner_controls", action: "get_control_state", transport, credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN" }));
    gw.register(def({ tool_id: "slack", action: "send", transport, capability_class: "B", reversible: false }));
    expect((await gw.execute({ identity: identity(T), tool_id: "owner_controls", action: "restore_credential", parameters: {} })).ok).toBe(true);
    expect((await gw.execute({ identity: identity(T), tool_id: "owner_controls", action: "get_control_state", parameters: {} })).ok).toBe(true);
    expect(spy.requests).toHaveLength(0);
    expect(await gw.execute({ identity: identity(T), tool_id: "slack", action: "send", parameters: {} })).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(spy.requests).toHaveLength(1);
  });

  it("en port som kaster: enforce nekter (fail closed, ingen hemmelighet leses), observe er uten virkning", async () => {
    const e = rig({ connections: new SpyGate("enforce", "throw") });
    expect(await call(e.gw)).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(e.gets).toEqual([]);
    const o = rig({ connections: new SpyGate("observe", "throw") });
    expect((await call(o.gw)).ok).toBe(true);
  });

  it("databasen utilgjengelig for porten: enforce nekter ved ekte lesefeil (gate_unavailable i revisjonen), og kallet når aldri en hemmelighet", async () => {
    const t = await freshTenant();
    await kit.active({ tenant_id: t });
    const failing = new ConnectionAccessGate({
      mode: "enforce", environment: "prod", catalog: testCatalog(), reader: { candidates: () => Promise.reject(new Error("db_down")), providerRows: () => Promise.reject(new Error("db_down")) },
      audit: new PgConnectionAuditSink(kit.db.app), signals
    });
    const r = rig({ connections: failing });
    expect(await call(r.gw, { identity: identity(t) })).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(r.gets).toEqual([]);
    expect((await kit.auditRows(t, "connection.denied")).at(-1)!.reason).toBe("gate_unavailable");
  });

  it("connectionDenial (hjelperen): bygger forespørselen uten valgfrie felt som mangler, og oversetter kun deny i enforce", async () => {
    const seen: ConnectionGateRequest[] = [];
    const gate = (mode: "observe" | "enforce", outcome: ConnectionGateOutcome): ConnectionGate => ({ mode, evaluate: async (q) => { seen.push(q); return outcome; } });
    const input = { identity: { tenant_id: "t", person_id: "p" }, tool_id: "slack", action: "send", capability_class: "B" as const, credential_ref: "JARVIS_SLACK_BOT_TOKEN", correlation: {} };
    expect(await connectionDenial(gate("enforce", { kind: "deny", reason: "connection_unavailable" }), input)).toBe("connection_unavailable");
    expect(seen[0]).toEqual({ tenant_id: "t", person_id: "p", tool_id: "slack", action: "send", action_class: "B", credential_ref: "JARVIS_SLACK_BOT_TOKEN", correlation: {} });
    expect(await connectionDenial(gate("enforce", { kind: "legacy" }), input)).toBeNull();
    expect(await connectionDenial(gate("enforce", { kind: "allow", connection_ids: [] }), input)).toBeNull();
    expect(await connectionDenial(gate("observe", { kind: "deny", reason: "connection_unavailable" }), input)).toBeNull();
    expect(await connectionDenial({ mode: "enforce", evaluate: () => { throw new Error("sync boom"); } }, input)).toBe("connection_unavailable");
    expect(await connectionDenial({ mode: "observe", evaluate: () => Promise.reject(new Error("boom")) }, input)).toBeNull();
  });
});
