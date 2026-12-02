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
import { AccessTokenCache } from "../src/oauth-refresh.ts";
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
  person_id: "person-owner", tenant_id: "tenant-gwerr", memory_space_id: "personal",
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
  ["objekt der message er en liste (valideringsfeil med message: string[])", () => ({ message: ["a", "b"] })],
  ["objekt med kastende message-getter", () => ({ get message(): string { throw new Error("getter"); } })],
  ["Proxy der alle feller kaster", () => new Proxy({}, { get() { throw new Error("trap"); }, has() { throw new Error("trap"); }, getPrototypeOf() { throw new Error("trap"); }, ownKeys() { throw new Error("trap"); } })],
  ["Object.create(null)", () => Object.create(null) as unknown],
  ["Symbol", () => Symbol("s")],
  ["funksjon", () => () => 1],
  ["Error med kastende message-getter", () => Object.defineProperty(new Error("x"), "message", { get(): string { throw new Error("getter"); } })],
  ["Error med message som ikke er en streng", () => Object.assign(new Error("x"), { message: 7 })],
  ["Error med message som er en liste (en liste har .includes/.startsWith-lignende metoder og må aldri leses som tekst)", () => Object.assign(new Error("x"), { message: ["a"] })],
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

  it("(review B, L4) NUL (U+0000) i meldingen fjernes (Postgres avviser NUL); et token med innsatt NUL blir sammenhengende og redigeres", () => {
    expect(thrownMessage(new Error("a\u0000b\u0000"))).toBe("ab");
    expect(thrownMessage({ message: "\u0000x" })).toBe("x");
    expect(thrownMessage(new Error("\u0000"))).toBe("");
    expect(errorText(new Error("tok\u0000en"), 20)).toBe("token");
    const split = ["gh", "p_", "Q".repeat(18), "\u0000", "Q".repeat(18)].join("");
    const text = errorText(new Error(`upstream said ${split}`), 200);
    expect(text).not.toContain("Q".repeat(8));
    expect(text).toMatch(/\[REDACTED:/);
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
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-gwerr');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_hard1_gwerr", password: "pw2" });
  policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-gwerr"] }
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
        // Review A (M1): en kastet verdi UTEN lesbar melding på en IKKE-idempotent klasse C/D-mutasjon kan ikke bevise «aldri sendt»: utfallet er UKJENT (som på main: raden ble stående ikke-retry-bar), ikke `failed`+retry-bar.
        const nonIdempotent = classLabel.includes("ikke-idempotent");
        const unreadable = shape !== "Error med kastende cause-getter" && keyed;
        const outcomeUnknown = nonIdempotent && unreadable;
        if (shape === "Error med kastende cause-getter") expect(reason).toContain("calendar_failed");
        else expect(reason).toContain(NON_ERROR_THROWN);
        if (outcomeUnknown) expect(reason).toBe(`tool_failed:outcome_unknown:${NON_ERROR_THROWN}`);
        expect(await failedAudits(toolId), "tool.failed-revisjonsraden").toBe(auditsBefore + 1);
        if (keyed) {
          const row = await ledger(key);
          if (outcomeUnknown) {
            expect(row?.status, "ukjent utfall: ledger-raden er unverified (aldri failed+retry-bar, aldri reserved)").toBe("unverified");
            const retry = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
            expect(retry.ok, "retry etter unverified er blokkert").toBe(false);
            expect(transport.mutations, "mutasjonen ble sendt NØYAKTIG én gang").toBe(1);
          } else {
            expect(row?.status, "ledger-raden er ferdigstilt som failed, aldri reserved").toBe("failed");
            // en retry med SAMME nøkkel kan ta over (transporten lykkes nå): bevis på at ledgeren ikke sto fast
            const retry = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
            expect(retry.ok, "retry etter failed").toBe(true);
            expect((await ledger(key))?.status).toBe("succeeded");
            expect(transport.mutations).toBe(2);
          }
        }
      }, 60_000);
    }
  }

  it("(review B, L4) en NUL i Error.message felte tidligere revisjonsraden og ledger-ferdigstillingen (Postgres avviser NUL): i ALLE klasser skrives nå revisjonsraden og ledgeren ferdigstilles", async () => {
    for (const [classLabel, overrides] of CLASSES) {
      seq += 1;
      const toolId = `gen-${seq}`;
      const gateway = new ToolGateway(appPool, policy, secrets);
      gateway.register(def({ ...overrides, tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN` }, new Throwing(() => new Error("boom\u0000tail"), 1)));
      const keyed = overrides["capability_class"] !== "A";
      const key = `k-gwerr-nul-${seq}`;
      const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, ...(keyed ? { idempotency_key: key } : {}) });
      expect(result, classLabel).toMatchObject({ ok: false, reason: "tool_failed:boomtail" });
      expect(await failedAudits(toolId), `${classLabel}: tool.failed-revisjonsraden finnes`).toBe(1);
      if (keyed) expect((await ledger(key))?.status, `${classLabel}: ledger-raden er ferdigstilt (aldri reserved)`).toBe("failed");
    }
  }, 120_000);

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

/**
 * (4) Review A (L4): catch-grenene og fallback-verdiene som (1)-(3) ikke nådde. Hver av dem kaster en ikke-Error (`null`) fra en feilinjisert pool/utveksling og sjekker at (a) intet kast slipper ut av grenen og (b) det logges med den FASTE koden (aldri teksten).
 */
function makeFaultPool(match: RegExp, thrown: () => unknown): { pool: pg.Pool; arm: () => void; disarm: () => void } {
  let armed = false;
  class FaultPool extends pg.Pool {
    override async connect(...args: unknown[]): Promise<never> {
      const client = (await (super.connect as (...a: unknown[]) => Promise<pg.PoolClient>)(...args)) as pg.PoolClient;
      const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      (client as unknown as { query: (...a: unknown[]) => Promise<unknown> }).query = async (...a: unknown[]) => {
        const sql = typeof a[0] === "string" ? a[0] : (a[0] as { text?: string } | undefined)?.text ?? "";
        if (armed && match.test(sql)) throw thrown();
        return query(...a);
      };
      return client as never;
    }
  }
  const pool = new FaultPool({ host: "127.0.0.1", port: (appPool.options as { port?: number }).port!, database: "jarvis_test", user: "jarvis_hard1_gwerr", password: "pw2" });
  pool.on("error", () => undefined);
  return { pool, arm: () => { armed = true; }, disarm: () => { armed = false; } };
}

async function captureConsoleError<T>(fn: () => Promise<T>): Promise<{ value: T; logs: string[] }> {
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    return { value: await fn(), logs };
  } finally {
    console.error = original;
  }
}

describe("(4) resterende catch-grener og fallback-verdier (review A, L4)", () => {
  it("den faste koden er bokstavelig `non_error_thrown` (runbooken og eksterne forbrukere navngir den)", () => {
    expect(NON_ERROR_THROWN).toBe("non_error_thrown");
  });

  it("releaseLedgerReservation: en kastet ikke-Error i UPDATE logges med den faste koden og kaster aldri", async () => {
    const f = makeFaultPool(/UPDATE tool_executions SET status = 'failed'/, () => null);
    try {
      const gateway = new ToolGateway(f.pool, policy, secrets);
      f.arm();
      const { logs } = await captureConsoleError(() => (gateway as unknown as { releaseLedgerReservation: (t: string, k: string, r: string) => Promise<void> }).releaseLedgerReservation("tenant-gwerr", "k-gwerr-rel", "x"));
      expect(logs.some((l) => l.includes("tool_ledger_release_failed") && l.includes(NON_ERROR_THROWN))).toBe(true);
    } finally {
      f.disarm();
      await f.pool.end();
    }
  }, 60_000);

  it("auditObservation (modus observe): en kastet ikke-Error i revisjonsskrivingen logges med den faste koden og bryter aldri kallet", async () => {
    const f = makeFaultPool(/INSERT INTO audit_events/, () => null);
    try {
      const gateway = new ToolGateway(f.pool, policy, secrets);
      const definition = def({ tool_id: "gen-obs" }, new Throwing(() => new Error("x"), 0));
      f.arm();
      const { logs } = await captureConsoleError(() => (gateway as unknown as { auditObservation: (...a: unknown[]) => Promise<void> }).auditObservation({ identity, tool_id: "gen-obs", action: "mutate", idempotency_key: "k-obs" }, definition, "tool.test_observation", "reason", {}, {}, undefined));
      expect(logs.some((l) => l.includes("tool_observation_audit_failed") && l.includes(NON_ERROR_THROWN))).toBe(true);
    } finally {
      f.disarm();
      await f.pool.end();
    }
  }, 60_000);

  it("deny(): revisjonsskrivingen for et avslag kaster en ikke-Error: avslaget returneres uendret og feilen logges med den faste koden", async () => {
    const f = makeFaultPool(/INSERT INTO audit_events/, () => null);
    try {
      const gateway = new ToolGateway(f.pool, policy, secrets);
      f.arm();
      const { value, logs } = await captureConsoleError(() => gateway.execute({ identity, tool_id: "no-such-tool", action: "mutate", parameters: {} }));
      expect(value).toMatchObject({ ok: false, reason: "unknown_tool" });
      expect(logs.some((l) => l.includes("tool_denied_audit_write_failed") && l.includes(NON_ERROR_THROWN))).toBe(true);
    } finally {
      f.disarm();
      await f.pool.end();
    }
  }, 60_000);

  it("OAuth-refresh: en persist som kaster en ikke-Error logges med den faste koden, og tokenet leveres likevel", async () => {
    const cache = new AccessTokenCache(
      { exchange: async () => ({ access_token: "access-1", expires_in: 3600, refresh_token: "rotated-refresh" }) },
      { persist: async () => { throw null; }, label: "gwerr" }
    );
    const { value, logs } = await captureConsoleError(() => cache.get("old-refresh"));
    expect(value).toBe("access-1");
    expect(logs.some((l) => l.includes("oauth_refresh_token_persist_failed") && l.includes(NON_ERROR_THROWN))).toBe(true);
  });

  it("fallback-verdien til isPolicyDenied er `false`: en kastet verdi der klassifisereren selv kaster er IKKE et policy-avslag, så connector-helsen settes til unavailable", async () => {
    seq += 1;
    const toolId = `gen-${seq}`;
    const trap = (): unknown => new Proxy({}, { get() { throw new Error("trap"); }, has() { throw new Error("trap"); }, getPrototypeOf() { throw new Error("trap"); } });
    const gateway = new ToolGateway(appPool, policy, secrets);
    gateway.register(def({ capability_class: "C", tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN`, preflight_action: undefined, preflight_requires_target: undefined, postcondition_predicate: undefined }, new Throwing(trap, 1)));
    const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: `k-gwerr-health-${seq}` });
    expect(result.ok).toBe(false);
    expect(gateway.health.get(toolId)?.state).toBe("unavailable");
  }, 60_000);

  it("fallback-verdien til isIndeterminateTransportError er `true` (fail-closed): en feil med lesbar melding der klassifisereren selv kaster er et UKJENT utfall på en ikke-idempotent klasse D-mutasjon (unverified, blokkert retry), aldri failed+retry-bar", async () => {
    seq += 1;
    const toolId = `gen-${seq}`;
    // `message` er lesbar (så `thrownMessage` gir en vanlig tekst), men alle andre felt kaster: klassifisereren (`isIndeterminateTransportError`) kaster.
    const readableButHostile = (): unknown => new Proxy({ message: "provider_said_no" }, {
      get(target, key) { if (key === "message") return "provider_said_no"; throw new Error("trap"); },
      has() { throw new Error("trap"); }, getPrototypeOf() { throw new Error("trap"); }, ownKeys() { throw new Error("trap"); }, getOwnPropertyDescriptor() { throw new Error("trap"); }
    });
    const transport = new Throwing(readableButHostile, 1);
    const gateway = new ToolGateway(appPool, policy, secrets);
    gateway.register(def({ idempotent_external: false, tool_id: toolId, credential_ref: `GEN_${seq}_TOKEN` }, transport));
    const key = `k-gwerr-hostile-${seq}`;
    const result = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
    expect(result.ok).toBe(false);
    expect(String((result as { reason?: string }).reason)).toMatch(/^tool_failed:outcome_unknown:transport_/);
    expect((await ledger(key))?.status).toBe("unverified");
    const retry = await gateway.execute({ identity, tool_id: toolId, action: "mutate", parameters: {}, idempotency_key: key });
    expect(retry.ok).toBe(false);
    expect(transport.mutations).toBe(1);
  }, 60_000);
});
