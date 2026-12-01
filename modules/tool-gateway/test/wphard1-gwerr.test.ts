import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type ToolDefinition, type ToolTransport } from "../src/index.ts";
import type { ClassDNotifier } from "../src/class-d-pipeline.ts";
import { NON_ERROR_THROWN, errorText, settle, thrownMessage } from "../src/thrown-text.ts";

/**
 * WP-HARD1 (GWERR, AUTH2a DEFERRED punkt 2): `ToolGateway.execute()` skal aldri AVVISES fordi transporten kastet en verdi som ikke er en `Error`. Før lå `(err as Error).message` i catch-grenen rundt selve mutasjonen: en kastet `null`/`undefined`/
 * kastende getter/Proxy gav et `TypeError` INNE I catch (en avvist `execute()`, ledger-raden stående `reserved`, ingen revisjonsrad), og en kastet streng gav `undefined` som melding videre til skanneren.
 *
 * (1) Hjelperen `thrown-text.ts` er TOTAL for alle former. (2) Ekte embedded Postgres, alle fire klasser (A, B, C, D): hver kastet form gir `{ ok:false, reason: "tool_failed:…" }`, en `tool.failed`-revisjonsrad, og for nøklede mutasjoner en `failed`-rad
 * i ledgeren (aldri `reserved`) som en retry med SAMME nøkkel kan ta over. Kontrollen: en vanlig `Error` gir uendret tekst (flagg-AV-differensialene dekker resten).
 */
const GH = ["gh", "p_", "Q".repeat(36)].join("");
const identity: IdentityContext = {
  person_id: "person-tobias", tenant_id: "tenant-gwerr", memory_space_id: "personal",
  session_id: "sess-gwerr", device_id: "dev-pc", channel: "api", auth_strength: "active"
};
const secrets = { name: "t", get: async () => "fake-token-for-test" };

const SHAPES: Array<[string, () => unknown]> = [
  ["streng", () => "boom"],
  ["streng med hemmelighet", () => `token ${GH} was rejected`],
  ["null", () => null],
  ["undefined", () => undefined],
  ["tall", () => 42],
  ["boolean", () => false],
  ["bigint", () => 10n],
  ["objekt uten message", () => ({ code: "X" })],
  ["objekt der message er et tall", () => ({ message: 42 })],
  ["objekt der message er null", () => ({ message: null })],
  ["objekt med kastende message-getter", () => ({ get message(): string { throw new Error("getter"); } })],
  ["Proxy der alle feller kaster", () => new Proxy({}, { get() { throw new Error("trap"); }, has() { throw new Error("trap"); }, getPrototypeOf() { throw new Error("trap"); }, ownKeys() { throw new Error("trap"); } })],
  ["Object.create(null)", () => Object.create(null) as unknown],
  ["Symbol", () => Symbol("s")],
  ["funksjon", () => () => 1],
  ["Error med kastende message-getter", () => Object.defineProperty(new Error("x"), "message", { get(): string { throw new Error("getter"); } })],
  ["Error med message som ikke er en streng", () => Object.assign(new Error("x"), { message: 7 })],
  ["Error med kastende cause-getter", () => Object.defineProperty(new Error("calendar_failed"), "cause", { get(): never { throw new Error("cause-getter"); } })]
];

describe("(1) thrown-text.ts er total (aldri et kast, aldri uskannet tekst fra en verdi som ikke er en feil)", () => {
  it("thrownMessage: en Error og et objekt med streng-message gir meldingen uendret; alt annet gir den faste koden", () => {
    expect(thrownMessage(new Error("calendar_api_error_400:bad_request"))).toBe("calendar_api_error_400:bad_request");
    expect(thrownMessage(new TypeError("t"))).toBe("t");
    expect(thrownMessage({ message: "plain" })).toBe("plain");
    expect(thrownMessage(new DOMException("avbrutt", "AbortError"))).toBe("avbrutt");
    expect(thrownMessage(new Error(""))).toBe("");
    for (const [label, make] of SHAPES) {
      if (/Error med kastende cause/.test(label)) continue;
      expect(() => thrownMessage(make()), label).not.toThrow();
      expect(thrownMessage(make()), label).toBe(NON_ERROR_THROWN);
    }
    expect(thrownMessage(Object.defineProperty(new Error("calendar_failed"), "cause", { get(): never { throw new Error("c"); } }))).toBe("calendar_failed");
  });

  it("errorText: skann FØRST, kutt etterpå; en kastet streng bærer aldri teksten sin; total for alle former", () => {
    const text = errorText(new Error(`upstream said token ${GH} and more words`), 60);
    expect(text).not.toContain(GH);
    expect(text.length).toBeLessThanOrEqual(60);
    expect(errorText(`token ${GH}`, 200)).toBe(NON_ERROR_THROWN);
    for (const [label, make] of SHAPES) expect(() => errorText(make(), 80), label).not.toThrow();
    expect(errorText(null, 80)).toBe(NON_ERROR_THROWN);
    expect(errorText(new Error("ok"), 0)).toBe("");
  });

  it("settle: en klassifiserer som kaster gir fallback; en som ikke kaster gir sitt eget svar", () => {
    expect(settle(() => { throw new Error("x"); }, "fallback")).toBe("fallback");
    expect(settle(() => 3, 0)).toBe(3);
    expect(settle(() => (new Proxy({}, { getPrototypeOf() { throw new Error("trap"); } }) instanceof Error), false)).toBe(false);
  });
});

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let policy: PolicyGateway;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-hard1-gwerr-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_hard1_gwerr LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_hard1_gwerr");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-gwerr','GWERR','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-tobias','Tobias');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-tobias','tenant-gwerr');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_hard1_gwerr", password: "pw2" });
  policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-tobias", owner_tenants: ["tenant-gwerr"] }
  });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const anySchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
type Overrides = { [K in keyof ToolDefinition]?: ToolDefinition[K] | undefined };
function def(overrides: Overrides, transport: ToolTransport): ToolDefinition {
  const base: ToolDefinition = {
    tool_id: "gen", action: "mutate", description: "test", input_schema: anySchema, capability_class: "D", scopes: [], reversible: true, rollback_procedure: "rull tilbake manuelt",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 6000, credential_ref: "GEN_TOKEN", output_trust: "internal", transport,
    preflight_action: "preflight", preflight_requires_target: true, postcondition_predicate: (after) => (after as { ok?: boolean }).ok === true
  };
  const merged: Record<string, unknown> = { ...base, ...overrides };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged as unknown as ToolDefinition;
}

/** Preflight/readback svarer ok; selve mutasjonen KASTER den oppgitte verdien (`first` ganger, deretter lykkes den). */
class Throwing implements ToolTransport {
  mutations = 0;
  constructor(private readonly thrown: () => unknown, private readonly failFirst = Number.POSITIVE_INFINITY) {}
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "preflight") return { data: { ok: true } };
    this.mutations += 1;
    if (this.mutations <= this.failFirst) throw this.thrown();
    return { external_id: "ext-ok", data: { ok: true } };
  }
}

const CLASSES: Array<[string, Overrides]> = [
  ["A (les)", { capability_class: "A", preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined, reversible: undefined, rollback_procedure: undefined }],
  ["B", { capability_class: "B", preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined }],
  ["C", { capability_class: "C", preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined }],
  ["C ikke-idempotent (utfall ukjent-klassifiseringen kjører)", { capability_class: "C", idempotent_external: false, preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined }],
  ["D (kritisk, preflight + etterbetingelse)", {}],
  ["D ikke-idempotent", { idempotent_external: false }]
];

let seq = 0;
const ledger = async (key: string): Promise<{ status: string; postcondition_reason: string | null } | undefined> =>
  (await adminPool.query("SELECT status, postcondition_reason FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as { status: string; postcondition_reason: string | null } | undefined;
const failedAudits = async (toolId: string): Promise<number> => (await adminPool.query("SELECT 1 FROM audit_events WHERE type = 'tool.failed' AND tool_id = $1", [toolId])).rowCount ?? 0;

describe("(2) ToolGateway.execute() overlever enhver kastet verdi (klasse A, B, C og D)", () => {
  for (const [classLabel, overrides] of CLASSES) {
    for (const [shape, make] of SHAPES) {
      it(`${classLabel} x ${shape}: execute() løses med tool_failed (ikke et avvist løfte), revisjon skrives, ledgeren ferdigstilles`, async () => {
        seq += 1;
        const toolId = `gen-${seq}`;
        const transport = new Throwing(make, 1);
        const gateway = new ToolGateway(appPool, policy, secrets);
        gateway.register(def({ ...overrides, tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN` }, transport));
        const keyed = overrides["capability_class"] !== "A";
        const key = `k-gwerr-${seq}`;
        const auditsBefore = await failedAudits(toolId);
        const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, ...(keyed ? { idempotency_key: key } : {}) });
        expect(result.ok).toBe(false);
        const reason = String((result as { reason?: string }).reason);
        expect(reason).toMatch(/^tool_failed:/);
        expect(reason).not.toContain(GH);
        if (shape === "Error med kastende cause-getter") expect(reason).toContain("calendar_failed");
        else expect(reason).toContain(NON_ERROR_THROWN);
        expect(await failedAudits(toolId), "tool.failed-revisjonsraden").toBe(auditsBefore + 1);
        if (keyed) {
          const row = await ledger(key);
          expect(row?.status, "ledger-raden er ferdigstilt som failed, aldri reserved").toBe("failed");
          // en retry med SAMME nøkkel kan ta over (transporten lykkes nå): bevis på at ledgeren ikke sto fast
          const retry = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
          expect(retry.ok, "retry etter failed").toBe(true);
          expect((await ledger(key))?.status).toBe("succeeded");
          expect(transport.mutations).toBe(2);
        }
      }, 60_000);
    }
  }

  it("kontroll: en vanlig Error gir uendret tekst (`tool_failed:<melding>`), ikke `non_error_thrown`", async () => {
    seq += 1;
    const toolId = `gen-${seq}`;
    const gateway = new ToolGateway(appPool, policy, secrets);
    gateway.register(def({ capability_class: "C", tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN`, preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined }, new Throwing(() => new Error("calendar_api_error_400:bad_request"), 1)));
    const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: `k-gwerr-ctl-${seq}` });
    expect(result).toMatchObject({ ok: false, reason: "tool_failed:calendar_api_error_400:bad_request" });
  });

  it("en kastet verdi røper aldri teksten sin i revisjon eller ledger (streng med hemmelighet: kun den faste koden)", async () => {
    seq += 1;
    const toolId = `gen-${seq}`;
    const gateway = new ToolGateway(appPool, policy, secrets);
    gateway.register(def({ capability_class: "C", tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN`, preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined }, new Throwing(() => `token ${GH} was rejected`, 1)));
    const key = `k-gwerr-leak-${seq}`;
    await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
    const audit = JSON.stringify((await adminPool.query("SELECT reason, payload FROM audit_events WHERE tool_id = $1", [toolId])).rows);
    expect(audit).not.toContain(GH);
    expect(audit).toContain(NON_ERROR_THROWN);
    expect(JSON.stringify(await ledger(key))).not.toContain(GH);
  });
});

/** Preflight/readback KASTER form nr. `throwOn` (1 = før mutasjonen, 2 = readback etter); resten svarer ok. */
class ThrowingPreflight implements ToolTransport {
  preflights = 0;
  mutations = 0;
  constructor(private readonly thrown: () => unknown, private readonly throwOn: number) {}
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "preflight") {
      this.preflights += 1;
      if (this.preflights === this.throwOn) throw this.thrown();
      return { data: { ok: true } };
    }
    this.mutations += 1;
    return { external_id: "ext-ok", data: { ok: true } };
  }
}

describe("(3) de øvrige catch-grenene i ToolGateway: preflight, readback, ledger-ferdigstilling og klasse D-varsling", () => {
  for (const [shape, make] of SHAPES) {
    it(`preflight (klasse D) kaster: ${shape} -> preflight_failed:… (ingen mutasjon, ledgeren frigis), execute() løses`, async () => {
      seq += 1;
      const toolId = `gen-${seq}`;
      const transport = new ThrowingPreflight(make, 1);
      const gateway = new ToolGateway(appPool, policy, secrets);
      gateway.register(def({ tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN` }, transport));
      const key = `k-gwerr-pf-${seq}`;
      const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
      expect(result.ok).toBe(false);
      expect(String((result as { reason?: string }).reason)).toMatch(/^preflight_failed:/);
      expect(String((result as { reason?: string }).reason)).not.toContain(GH);
      expect(transport.mutations).toBe(0);
      expect((await ledger(key))?.status ?? "failed").not.toBe("reserved");
    }, 60_000);

    it(`readback etter mutasjonen kaster (klasse D, slette-etterbetingelse): ${shape} -> løses, mutasjonen er utført og etterbetingelsen er uverifisert`, async () => {
      seq += 1;
      const toolId = `gen-${seq}`;
      const transport = new ThrowingPreflight(make, 2);
      const gateway = new ToolGateway(appPool, policy, secrets);
      gateway.register(def({ tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN`, postcondition_target_absent: true, postcondition_predicate: undefined }, transport));
      const key = `k-gwerr-rb-${seq}`;
      const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
      expect(transport.mutations).toBe(1);
      expect(result.ok).toBe(false);
      expect(String((result as { reason?: string }).reason)).toMatch(/postcondition_unverified|postcondition_mismatch/);
      expect((await ledger(key))?.status).not.toBe("reserved");
    }, 60_000);

    it(`varsleren kaster (klasse D): ${shape} -> handlingen lykkes, notified:false, revisjon uten feilteksten`, async () => {
      seq += 1;
      const toolId = `gen-${seq}`;
      const notifier: ClassDNotifier = { ready: () => true, notify: async () => { throw make(); } };
      const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier } });
      gateway.register(def({ tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN` }, new Throwing(make, 0)));
      const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: `k-gwerr-nt-${seq}` });
      expect(result.ok).toBe(true);
      const audit = JSON.stringify((await adminPool.query("SELECT reason, payload FROM audit_events WHERE tool_id = $1 AND type = 'tool.class_d_notification_failed'", [toolId])).rows);
      expect(audit).toMatch(shape === "Error med kastende cause-getter" ? /calendar_failed/ : new RegExp(NON_ERROR_THROWN));
      expect(audit).not.toContain(GH);
    }, 60_000);
  }

  for (const [shape, make] of SHAPES) {
    it(`revalidering etter re-arm (WP-F1 F6) når preflight kaster: ${shape} -> en avslagsårsak preflight_failed:…, aldri et kast`, async () => {
      seq += 1;
      const gateway = new ToolGateway(appPool, policy, secrets);
      const definition = def({ tool_id: `gen-${seq}`, credential_ref: `GEN_${seq}_TOKEN` }, new ThrowingPreflight(make, 1));
      const revalidate = (gateway as unknown as { revalidateAfterRearm: (d: ToolDefinition, r: { parameters: Record<string, JsonValue> }, c: string, ctx: unknown) => Promise<{ reason: string | null; beforeState: JsonValue | null }> }).revalidateAfterRearm.bind(gateway);
      const out = await revalidate(definition, { parameters: {} }, "cred", { identity });
      expect(out.reason).toMatch(/^preflight_failed:/);
      expect(out.reason).not.toContain(GH);
      expect(out.beforeState).toBeNull();
    });
  }

  it("ledger-ferdigstillingen kaster en ikke-Error (begge forsøk): execute() løses (ikke et avvist løfte) og feilen logges med den faste koden", async () => {
    seq += 1;
    const toolId = `gen-${seq}`;
    let armed = false;
    class FaultPool extends pg.Pool {
      override async connect(...args: unknown[]): Promise<never> {
        const client = (await (super.connect as (...a: unknown[]) => Promise<pg.PoolClient>)(...args)) as pg.PoolClient;
        const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        (client as unknown as { query: (...a: unknown[]) => Promise<unknown> }).query = async (...a: unknown[]) => {
          const sql = typeof a[0] === "string" ? a[0] : (a[0] as { text?: string } | undefined)?.text ?? "";
          if (armed && /UPDATE tool_executions SET status = \$2, external_id = \$3/.test(sql)) throw null;
          return query(...a);
        };
        return client as never;
      }
    }
    const faulty = new FaultPool({ host: "127.0.0.1", port: (appPool.options as { port?: number }).port!, database: "jarvis_test", user: "jarvis_hard1_gwerr", password: "pw2" });
    faulty.on("error", () => undefined);
    const logs: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      const gateway = new ToolGateway(faulty, policy, secrets);
      gateway.register(def({ capability_class: "C", tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN`, preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined }, new Throwing(() => new Error("never"), 0)));
      armed = true;
      const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: `k-gwerr-fin-${seq}` });
      expect(typeof result.ok).toBe("boolean");
    } finally {
      console.error = original;
      armed = false;
      await faulty.end();
    }
    expect(logs.some((l) => l.includes("tool_ledger_finalize_failed") && l.includes(NON_ERROR_THROWN))).toBe(true);
  }, 60_000);
});
