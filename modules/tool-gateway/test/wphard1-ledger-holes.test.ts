import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  LEDGER_FINALIZE_LOST, ToolGateway, sweepLedgerTenant,
  type ClassDNotification, type ClassDNotifier, type RequestDigestMode, type ResolveLedgerInput, type ToolDefinition, type ToolTransport
} from "../src/index.ts";
import { resolveNow } from "./support/ledger-tag.ts";

/**
 * WP-HARD1 (T1b DA-3 + B-N1): TESTHULL i ledger-bindingen som de to delta-reviewerne fant med mutanter som overlevde HELE T1-testsuiten. Hver test under er rød-først mot sin mutant (se `docs/runbooks/WPT1_REQUEST_DIGEST.md` §13):
 *  - G17 / G17b (B): `ON CONFLICT DO NOTHING${returning}` uten `${returning}` i INSERT-en MED digest: ABA-vernet (en sen fullføring av en eldre generasjon overskriver ikke en nyere reservasjon) forsvant stille i produksjonskonfigurasjonen
 *    `observe`/`enforce` + binding PÅ. Reviewer Bs egne ABA-prober (to og tre generasjoner, begge digest-modusene) er tatt inn som varige tester (H1).
 *  - G23 / G25 (A, B): helsen settes `degraded` (`ledger_finalize_lost`) når en ferdigstilling er tapt, og tilbake til `healthy` ved neste vellykkede kall (H1).
 *  - G07 (A): den TIDLIGE nøkkel-gjenbruk-avvisningen (`enforce`) skriver `policy_decision_id` i revisjonsraden, slik at avslaget kan korreleres mot Policy Gateway-avgjørelsen (H2).
 *  - G26 / G27 (A, B) og X01 (B): frigivelsen (`reserved -> failed`) etter at re-armens revalidering avviste er BUNDET til reservasjonens tidsstempel (`AND executed_at = $3::timestamptz`, tokenet fra selve re-armen) og setter
 *    `executed_at = now()` (avgjørelsens vindu, ikke reservasjonens); samme token binder før-tilstanden som skrives etter en vellykket revalidering; uten binding er SQL-en akkurat som før (H3).
 *  - J06 (A): kolonne-UPDATE på `request_digest` er gitt til `jarvis_app` og IKKE til PUBLIC (H4).
 * Ekte embedded Postgres + ekte `ToolGateway` + ekte `PolicyGateway`; kun transporten er en test-transport.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
const TENANT = "tenant-h1h";
const OWNER = "person-owner-h1h";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-h1h", device_id: "dev-h1h", channel: "api", auth_strength: "active" };
const stepped: IdentityContext = { ...identity, channel: "web", auth_strength: "signed" };
const ownerGate = (who: IdentityContext): boolean => who.person_id === OWNER;
const secrets = { name: "t", get: async () => "cred" };
const CFG = { reservedTtlMinutes: 60, unverifiedTtlHours: 24 };
const ISO_TOKEN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const TOKEN_SQL = `to_char(executed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-h1h-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const baseCfg = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...baseCfg, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_h1h LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_h1h");
  await admin.query("CREATE ROLE jarvis_h1h_nobody NOLOGIN");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','H1H','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...baseCfg, user: "jarvis_h1h", password: "pw2" });
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [TENANT] } });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

afterEach(() => vi.unstubAllEnvs());

interface Gate { promise: Promise<void>; open: () => void }
const mkGate = (): Gate => {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
};
/** Transport som holder hvert mutasjonskall åpent til testen slipper det (nr. n = n-te kall): lar flere generasjoner av samme nøkkel være i flukt samtidig. */
class Gated implements ToolTransport {
  calls = 0;
  readonly gates: Gate[] = [mkGate(), mkGate(), mkGate(), mkGate()];
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "preflight") return { data: { ok: true } };
    const n = (this.calls += 1);
    await this.gates[n - 1]!.promise;
    return { external_id: `ext-call-${n}` };
  }
}
class Counter implements ToolTransport {
  mutations = 0;
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "preflight") return { data: { ok: true } };
    this.mutations += 1;
    return { external_id: `ext-${this.mutations}` };
  }
}
/** Klasse D-transport med lesing (`read`) og mutasjon (`mutate`), som i WP-F1-testene. */
class ScriptTransport implements ToolTransport {
  calls: string[] = [];
  state: JsonValue = { phase: "before" };
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls.push(action);
    if (action === "read") return { data: this.state };
    if (action === "mutate") { this.state = { phase: "after" }; return { external_id: "ext-1" }; }
    throw new Error(`unknown_action:${action}`);
  }
  get mutations(): number { return this.calls.filter((c) => c === "mutate").length; }
}
class FakeNotifier implements ClassDNotifier {
  sent: ClassDNotification[] = [];
  ready() { return true; }
  async notify(n: ClassDNotification) { this.sent.push(n); }
}

type Overrides = { [K in keyof ToolDefinition]?: ToolDefinition[K] | undefined };
const SCHEMA = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
function def(overrides: Overrides, transport: ToolTransport): ToolDefinition {
  const base: ToolDefinition = {
    tool_id: "h1h", action: "mutate", description: "test", input_schema: SCHEMA, capability_class: "C", scopes: [], reversible: true, rollback_procedure: "sjekk hos leverandoeren", idempotent_external: false,
    timeout_ms: 120_000, rate_limit_per_minute: 100_000, credential_ref: "H1H_TOKEN", output_trust: "internal", transport
  };
  const merged: Record<string, unknown> = { ...base, ...overrides };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged as unknown as ToolDefinition;
}
function defD(overrides: Overrides, transport: ToolTransport): ToolDefinition {
  return def({
    tool_id: "h1h-d", capability_class: "D", reversible: false, rollback_procedure: "manuell rutine", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600,
    preflight_action: "read", preflight_requires_target: true, postcondition_predicate: (after) => (after as { phase?: string }).phase === "after", ...overrides
  }, transport);
}

interface GwOptions { mode?: RequestDigestMode; binding?: boolean; pool?: pg.Pool; notifier?: ClassDNotifier }
function gateway(defs: ToolDefinition[], o: GwOptions = {}): ToolGateway {
  const g = new ToolGateway(o.pool ?? app, policy, secrets, undefined, undefined, {
    ...(o.mode !== undefined ? { requestDigestMode: o.mode } : {}),
    ...(o.binding !== undefined ? { ledgerReservationBinding: o.binding } : {}),
    ...(o.notifier !== undefined ? { classDPipeline: { enforce: true, notifier: o.notifier } } : {})
  });
  for (const d of defs) g.register(d);
  return g;
}
const newKey = (): string => `k-${randomUUID()}`;
const run = (g: ToolGateway, key: string | undefined, parameters: Record<string, JsonValue>, who: IdentityContext = identity, tool = "h1h") =>
  g.execute({ identity: who, tool_id: tool, action: "mutate", parameters, ...(key !== undefined ? { idempotency_key: key } : {}) });
interface Row { status: string; request_digest: string | null; external_id: string | null; postcondition_reason: string | null; executed_at: Date; token: string }
const rowOf = async (key: string): Promise<Row | undefined> =>
  (await admin.query(`SELECT status, request_digest, external_id, postcondition_reason, executed_at, ${TOKEN_SQL} AS token FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2`, [TENANT, key])).rows[0] as Row | undefined;
const auditTypesFor = async (extId: string): Promise<string[]> =>
  ((await admin.query("SELECT type FROM audit_events WHERE tenant_id = $1 AND payload->>'external_id' = $2 ORDER BY audit_id", [TENANT, extId])).rows as Array<{ type: string }>).map((r) => r.type);
async function waitFor(fn: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor_timeout");
}
const deps = (g: ToolGateway) => ({ pool: app, gateway: g, ownerGate });
const rin = (key: string, r: "executed" | "not_executed" = "not_executed", over: Partial<ResolveLedgerInput> = {}): Omit<ResolveLedgerInput, "state_tag"> => ({ idempotency_key: key, resolution: r, provider_checked: true, ...over });
/** Reservasjonen får en «gammel» executed_at via kolonnens default (en ekte INSERT; tokenet fra RETURNING er gyldig). */
async function withAgedDefault<T>(fn: () => Promise<T>): Promise<T> {
  await admin.query("ALTER TABLE tool_executions ALTER COLUMN executed_at SET DEFAULT now() - interval '2 hours'");
  try { return await fn(); } finally { await admin.query("ALTER TABLE tool_executions ALTER COLUMN executed_at SET DEFAULT now()"); }
}

interface Logged { text: string; values: unknown[]; rows: unknown[] }
/** En pool som logger hver spørring (normalisert tekst, parametre og returnerte rader) og ellers delegerer til den ekte poolen. */
function spyPool(real: pg.Pool, log: Logged[]): pg.Pool {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          const original = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
          (client as unknown as { query: unknown }).query = async (...a: unknown[]) => {
            const result = await original(...a);
            if (typeof a[0] === "string") log.push({ text: a[0].replace(/\s+/g, " ").trim(), values: (a[1] as unknown[] | undefined) ?? [], rows: (result as { rows?: unknown[] }).rows ?? [] });
            return result;
          };
          return client;
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  }) as pg.Pool;
}

describe("H1 (G17/G17b, G23/G25): ABA og reservasjonstoken i digest-modusene (observe/enforce) med binding PÅ - produksjonskonfigurasjonen", () => {
  for (const mode of ["observe", "enforce"] as const) {
    it(`${mode}: X (fersk INSERT med digest) -> sveip -> not_executed -> Y (re-arm med digest) -> X fullfører etter Y: X er tapt (helse degraded, \`tool.ledger_finalize_lost\`), raden er Ys og helsen er \`healthy\` når Y fullfører`, async () => {
      const t = new Gated();
      const g = gateway([def({}, t)], { binding: true, mode });
      const key = newKey();
      let px!: Promise<unknown>;
      await withAgedDefault(async () => {
        px = run(g, key, { a: 1 });
        await waitFor(async () => (await rowOf(key))?.status === "reserved" && t.calls === 1);
      });
      expect((await rowOf(key))?.request_digest).toMatch(/^[0-9a-f]{64}$/);
      await sweepLedgerTenant(app, TENANT, CFG);
      expect(await resolveNow(admin, deps(g), stepped, rin(key, "not_executed"))).toMatchObject({ ok: true, to_status: "failed" });
      const py = run(g, key, { a: 1 });
      await waitFor(async () => t.calls === 2 && (await rowOf(key))?.status === "reserved");
      t.gates[0]!.open();
      const rx = await px;
      expect(rx).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
      expect(await rowOf(key)).toMatchObject({ status: "reserved", external_id: null });
      // G23/G25: tapet er synlig i helsen (detaljen er den faste koden, aldri tekst fra raden), og revisjonsraden finnes for den tapte utførelsen.
      expect(g.health.get("h1h")).toMatchObject({ state: "degraded", detail: LEDGER_FINALIZE_LOST });
      expect(await auditTypesFor("ext-call-1")).toContain("tool.ledger_finalize_lost");
      t.gates[1]!.open();
      expect(await py).toMatchObject({ ok: true, external_id: "ext-call-2" });
      expect(await rowOf(key)).toMatchObject({ status: "succeeded", external_id: "ext-call-2" });
      expect(g.health.get("h1h")?.state).toBe("healthy");
    });

    it(`${mode}: tre generasjoner (X -> Y -> Z): Y (re-arm med digest) fullfører etter at Z har re-armert: Y er tapt, Z beholder raden`, async () => {
      const t = new Gated();
      const g = gateway([def({}, t)], { binding: true, mode });
      const key = newKey();
      let px!: Promise<unknown>;
      await withAgedDefault(async () => {
        px = run(g, key, { a: 2 });
        await waitFor(async () => (await rowOf(key))?.status === "reserved" && t.calls === 1);
      });
      await sweepLedgerTenant(app, TENANT, CFG);
      expect(await resolveNow(admin, deps(g), stepped, rin(key, "not_executed"))).toMatchObject({ ok: true });
      const py = run(g, key, { a: 2 });
      await waitFor(async () => t.calls === 2 && (await rowOf(key))?.status === "reserved");
      // Y sin reservasjon eldes (tid går): da kan sveipet flytte den, og eieren frigi den.
      await admin.query("UPDATE tool_executions SET executed_at = now() - interval '2 hours' WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, key]);
      await sweepLedgerTenant(app, TENANT, CFG);
      expect(await resolveNow(admin, deps(g), stepped, rin(key, "not_executed"))).toMatchObject({ ok: true });
      const pz = run(g, key, { a: 2 });
      await waitFor(async () => t.calls === 3 && (await rowOf(key))?.status === "reserved");
      t.gates[1]!.open(); // Y fullfører mens Z pågår
      const ry = await py;
      expect(ry).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
      expect(await rowOf(key)).toMatchObject({ status: "reserved", external_id: null });
      expect(g.health.get("h1h")).toMatchObject({ state: "degraded", detail: LEDGER_FINALIZE_LOST });
      t.gates[0]!.open(); // X (første generasjon) fullfører også, enda senere
      expect(await px).toMatchObject({ ok: false });
      expect(await rowOf(key)).toMatchObject({ status: "reserved", external_id: null });
      t.gates[2]!.open();
      expect(await pz).toMatchObject({ ok: true, external_id: "ext-call-3" });
      expect(await rowOf(key)).toMatchObject({ status: "succeeded", external_id: "ext-call-3" });
      expect(t.calls).toBe(3);
    });
  }

  it("enforce: grunnlinje: en fersk reservasjon i enforce ferdigstilles (token fra INSERT ... RETURNING), uten tool.ledger_finalize_lost, og helsen er `healthy`", async () => {
    const g = gateway([def({}, new Counter())], { binding: true, mode: "enforce" });
    const key = newKey();
    expect(await run(g, key, { base: 1 })).toMatchObject({ ok: true, deduplicated: false });
    expect(await rowOf(key)).toMatchObject({ status: "succeeded" });
    expect((await rowOf(key))?.token).toMatch(ISO_TOKEN);
    expect(await auditTypesFor("ext-1")).not.toContain("tool.ledger_finalize_lost");
    expect(g.health.get("h1h")?.state).toBe("healthy");
  });

  it("INSERT-en med digest gir tokenet tilbake (`RETURNING`): `observe`/`enforce` x binding PÅ binder ferdigstillingen til reservasjonen (SQL-spion), og binding AV gjør det ikke", async () => {
    for (const binding of [true, false]) {
      const log: Logged[] = [];
      const g = gateway([def({}, new Counter())], { binding, mode: "enforce", pool: spyPool(app, log) });
      const key = newKey();
      expect(await run(g, key, { spy: 1 })).toMatchObject({ ok: true });
      const insert = log.find((x) => x.text.startsWith("INSERT INTO tool_executions"))!;
      const finalize = log.find((x) => x.text.startsWith("UPDATE tool_executions SET status = $2, external_id = $3"))!;
      expect(insert.text).toContain("request_digest");
      if (binding) {
        expect(insert.text).toMatch(/ON CONFLICT DO NOTHING RETURNING to_char\(/);
        const token = (insert.rows[0] as { reserved_at?: string } | undefined)?.reserved_at;
        expect(token).toMatch(ISO_TOKEN);
        expect(finalize.text).toMatch(/AND executed_at = \$\d+::timestamptz$/);
        expect(finalize.values).toContain(token);
      } else {
        expect(insert.text).toMatch(/ON CONFLICT DO NOTHING$/);
        expect(finalize.text).not.toContain("executed_at = $");
      }
    }
  });
});

describe("H2 (G07): den tidlige nøkkel-gjenbruk-avvisningen (enforce) bærer policy_decision_id", () => {
  it("samme nøkkel + annen nyttelast avvises før noe kjøres, og revisjonsraden `tool.idempotency_key_reuse_mismatch` har `payload.policy_decision_id` (korrelasjon mot Policy Gateway-avgjørelsen)", async () => {
    const t = new Counter();
    const g = gateway([def({}, t)], { mode: "enforce", binding: true });
    const key = newKey();
    expect(await run(g, key, { a: 1 })).toMatchObject({ ok: true });
    expect(await run(g, key, { a: 2 })).toEqual({ ok: false, reason: "idempotency_key_reuse_mismatch" });
    expect(t.mutations).toBe(1);
    const rows = (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'tool.idempotency_key_reuse_mismatch' ORDER BY audit_id DESC LIMIT 1", [TENANT])).rows as Array<{ payload: Record<string, unknown> }>;
    expect(rows).toHaveLength(1);
    expect(typeof rows[0]!.payload["policy_decision_id"]).toBe("string");
    expect((rows[0]!.payload["policy_decision_id"] as string).length).toBeGreaterThan(8);
  });
});

describe("H3 (G26/G27, X01): frigivelse og før-tilstand etter re-armens revalidering er bundet til reservasjonens token", () => {
  /** Simulerer at et samtidig kall med samme nøkkel feiler MELLOM vår replay-peek og ledger-porten (som i WP-F1 F6): peeken svarer med den ekte statusen (`reserved`), og raden settes så til `failed`. */
  function flipToFailedAfterPeek(g: ToolGateway): void {
    const target = g as unknown as { peekLedgerStatus: (tenantId: string, key: string) => Promise<string | null> };
    const original = target.peekLedgerStatus.bind(g);
    target.peekLedgerStatus = async (tenantId, key) => {
      const status = await original(tenantId, key);
      await admin.query("UPDATE tool_executions SET status = 'failed' WHERE idempotency_key = $1", [key]);
      return status;
    };
  }
  const seedReserved = async (key: string): Promise<void> => {
    await admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, before_state) VALUES ($1, $2, 'h1h-d', 'mutate', 'reserved', '{}'::jsonb)", [TENANT, key]);
  };
  const validator = (_data: JsonValue, params: Record<string, JsonValue>): string | null => (params["bind"] === "wrong" ? "bound_amount_mismatch" : null);
  const runD = (g: ToolGateway, key: string, params: Record<string, JsonValue>) => run(g, key, params, identity, "h1h-d");
  const RELEASE_PREFIX = "UPDATE tool_executions SET status = 'failed', postcondition_reason = $2, executed_at = now() WHERE idempotency_key = $1 AND status = 'reserved'";
  const BEFORE_PREFIX = "UPDATE tool_executions SET before_state = $2 WHERE idempotency_key = $1 AND status = 'reserved'";

  it("validatoren avviser ved re-arm: frigivelsen bærer re-armens token (`AND executed_at = $3::timestamptz`), setter executed_at = now() (X01) og raden er `failed` med årsaken; binding AV = SQL som før", async () => {
    for (const binding of [true, false]) {
      const log: Logged[] = [];
      const t = new ScriptTransport();
      const g = gateway([defD({ preflight_validator: validator }, t)], { binding, mode: "off", notifier: new FakeNotifier(), pool: spyPool(app, log) });
      flipToFailedAfterPeek(g);
      const key = newKey();
      await seedReserved(key);
      expect(await runD(g, key, { bind: "wrong" })).toEqual({ ok: false, reason: "preflight_invalid:bound_amount_mismatch" });
      expect(t.mutations).toBe(0);
      const rearm = log.find((x) => x.text.startsWith("UPDATE tool_executions SET status = 'reserved'"))!;
      const release = log.find((x) => x.text.startsWith(RELEASE_PREFIX))!;
      expect(rearm).toBeDefined();
      expect(release).toBeDefined();
      const row = (await rowOf(key))!;
      expect(row).toMatchObject({ status: "failed", postcondition_reason: "rearm_preflight_invalid:bound_amount_mismatch" });
      if (binding) {
        const token = (rearm.rows[0] as { reserved_at?: string } | undefined)?.reserved_at;
        expect(token).toMatch(ISO_TOKEN);
        expect(release.text).toBe(`${RELEASE_PREFIX} AND executed_at = $3::timestamptz`);
        expect(release.values).toEqual([key, "rearm_preflight_invalid:bound_amount_mismatch", token]);
        // X01: avgjørelsens tidspunkt ligger STRENGT etter re-armens (frigivelsen setter `executed_at = now()`; ISO-UTC-tokens sammenlignes leksikografisk = kronologisk).
        expect(row.token > token!).toBe(true);
      } else {
        expect(rearm.text).not.toContain("RETURNING");
        expect(release.text).toBe(RELEASE_PREFIX);
        expect(release.values).toEqual([key, "rearm_preflight_invalid:bound_amount_mismatch"]);
      }
    }
  });

  it("gyldig tilstand ved re-arm: før-tilstanden skrives bundet til samme token (`updateLedgerBeforeState`), og uten binding er SQL-en som før", async () => {
    for (const binding of [true, false]) {
      const log: Logged[] = [];
      const t = new ScriptTransport();
      const g = gateway([defD({ preflight_validator: validator }, t)], { binding, mode: "off", notifier: new FakeNotifier(), pool: spyPool(app, log) });
      flipToFailedAfterPeek(g);
      const key = newKey();
      await seedReserved(key);
      expect(await runD(g, key, { bind: "right" })).toMatchObject({ ok: true });
      const rearm = log.find((x) => x.text.startsWith("UPDATE tool_executions SET status = 'reserved'"))!;
      const before = log.find((x) => x.text.startsWith(BEFORE_PREFIX))!;
      expect(before).toBeDefined();
      if (binding) {
        const token = (rearm.rows[0] as { reserved_at?: string } | undefined)?.reserved_at;
        expect(before.text).toBe(`${BEFORE_PREFIX} AND executed_at = $3::timestamptz`);
        expect(before.values[2]).toBe(token);
      } else {
        expect(before.text).toBe(BEFORE_PREFIX);
        expect(before.values).toHaveLength(2);
      }
      expect(await rowOf(key)).toMatchObject({ status: "succeeded" });
    }
  });

  it("selve frigivelsen er bundet: et utdatert token frigir IKKE en nyere reservasjon, riktig token gjør det (og setter executed_at = now()), uten token frigis raden som før", async () => {
    type Releaser = { releaseLedgerReservation(tenantId: string, key: string, reason: string, reservedAt?: string): Promise<void> };
    const g = gateway([def({}, new Counter())], { binding: true });
    const release = (key: string, reason: string, token?: string): Promise<void> => (g as unknown as Releaser).releaseLedgerReservation(TENANT, key, reason, token);
    const key = newKey();
    await admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, before_state, executed_at) VALUES ($1, $2, 'h1h', 'mutate', 'reserved', '{}'::jsonb, now() - interval '3 hours')", [TENANT, key]);
    const seeded = (await rowOf(key))!;
    expect(seeded.token).toMatch(ISO_TOKEN);
    // Utdatert token (en eldre generasjon): raden er uendret.
    await release(key, "recheck_stale", "2000-01-01T00:00:00.000000Z");
    expect(await rowOf(key)).toMatchObject({ status: "reserved", token: seeded.token, postcondition_reason: null });
    // Riktig token: frigitt, med avgjørelsens tidspunkt.
    await release(key, "recheck_ok", seeded.token);
    const released = (await rowOf(key))!;
    expect(released).toMatchObject({ status: "failed", postcondition_reason: "recheck_ok" });
    expect(released.token > seeded.token).toBe(true);
    // Uten token (binding AV): som main, frigis uten vakt.
    const key2 = newKey();
    await admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, before_state) VALUES ($1, $2, 'h1h', 'mutate', 'reserved', '{}'::jsonb)", [TENANT, key2]);
    await release(key2, "class_c_preflight_missing");
    expect(await rowOf(key2)).toMatchObject({ status: "failed", postcondition_reason: "class_c_preflight_missing" });
  });
});

describe("H4 (J06): kolonne-UPDATE på request_digest er gitt til jarvis_app og ikke til PUBLIC", () => {
  it("`jarvis_app` (og et medlem) har UPDATE på `request_digest`; en rolle uten medlemskap har det IKKE (en PUBLIC-GRANT ville gitt den det)", async () => {
    const can = async (role: string): Promise<boolean> =>
      ((await admin.query("SELECT has_column_privilege($1, 'tool_executions', 'request_digest', 'UPDATE') AS ok", [role])).rows[0] as { ok: boolean }).ok;
    expect(await can("jarvis_app")).toBe(true);
    expect(await can("jarvis_h1h")).toBe(true);
    expect(await can("jarvis_h1h_nobody")).toBe(false);
  });

  it("identitetskolonnene på `tool_executions` har INGEN UPDATE for appen (kun `request_digest` og de eksisterende ferdigstillingskolonnene), og PUBLIC har ingen UPDATE på tabellen", async () => {
    const can = async (role: string, column: string): Promise<boolean> =>
      ((await admin.query("SELECT has_column_privilege($1, 'tool_executions', $2, 'UPDATE') AS ok", [role, column])).rows[0] as { ok: boolean }).ok;
    for (const column of ["tenant_id", "idempotency_key", "tool_id", "action"]) expect(await can("jarvis_h1h", column), `UPDATE(${column})`).toBe(false);
    for (const column of ["request_digest", "status", "executed_at"]) expect(await can("jarvis_h1h_nobody", column), `PUBLIC UPDATE(${column})`).toBe(false);
  });
});

describe("H5 (DA-8/N3): en ikke-streng nøkkel gir aldri et kast i gatewayen: avvist i enforce, revisjonsført i observe, uendret i off", () => {
  // Typen sier `string`, men kjøretiden håndhever den ikke (JS-kaller, JSON-kropp). `null`/`undefined`/`""` er «ingen nøkkel» og hører ikke hit.
  const BAD: unknown[] = [12345, {}, ["a"], true];
  const asKey = (value: unknown): string => value as string;

  it("enforce: avvist FØR noe kjøres (`idempotency_key_invalid:not_string`), ingen mutasjon og ingen ledger-rad", async () => {
    const t = new Counter();
    const g = gateway([def({}, t)], { mode: "enforce", binding: true });
    for (const bad of BAD) expect(await run(g, asKey(bad), { n: 1 }), JSON.stringify(bad)).toEqual({ ok: false, reason: "idempotency_key_invalid:not_string" });
    expect(t.mutations).toBe(0);
  });

  it("observe: kallet avvises ikke (som main), og hver ikke-streng nøkkel gir revisjonsraden `tool.idempotency_key_invalid_observed` med koden - uten at gatewayen kaster", async () => {
    const before = ((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'tool.idempotency_key_invalid_observed'", [TENANT])).rows[0] as { n: number }).n;
    const g = gateway([def({}, new Counter())], { mode: "observe", binding: false });
    for (const bad of BAD) await expect(run(g, asKey(bad), { n: 2 }), JSON.stringify(bad)).resolves.toBeDefined();
    const rows = (await admin.query("SELECT reason FROM audit_events WHERE tenant_id = $1 AND type = 'tool.idempotency_key_invalid_observed' ORDER BY audit_id", [TENANT])).rows as Array<{ reason: string }>;
    expect(rows.length - before).toBe(BAD.length);
    for (const r of rows.slice(before)) expect(r.reason).toBe("idempotency_key_invalid:not_string");
  });

  it("off (standard): ingen avvisning og ingen ny revisjonsrad (som main); gatewayen kaster aldri", async () => {
    const g = gateway([def({}, new Counter())], { mode: "off", binding: false });
    const before = ((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'tool.idempotency_key_invalid_observed'", [TENANT])).rows[0] as { n: number }).n;
    for (const bad of BAD) await expect(run(g, asKey(bad), { n: 3 }), JSON.stringify(bad)).resolves.toBeDefined();
    const after = ((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'tool.idempotency_key_invalid_observed'", [TENANT])).rows[0] as { n: number }).n;
    expect(after).toBe(before);
  });
});
