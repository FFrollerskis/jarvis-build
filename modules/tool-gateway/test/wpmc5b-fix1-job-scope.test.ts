import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JobContract, JsonValue, SecretRefRow, VaultJobClass } from "@jarvis/contracts";
import { OrgSecretResolver, createPool, runMigrations, type OrgCredentialOutcome, type OrgCredentialRequest, type OrgCredentialResolver } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { FakeOrgVaultReader, FakeSecretRefReader, InMemoryMachineIdentityProvider, MemoryVaultAuditSink, RecordingVaultSignalSink } from "../../core/test/support/vault-v2-fakes.ts";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import * as toolGatewayApi from "@jarvis/tool-gateway";
import { DailyScheduler, ToolGateway, activateScheduledJobScopes, currentJobScope, scheduledJobScopesActive, type ToolDefinition, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import { runScheduledJob, runWithJobScope, scheduledJobId } from "../src/job-scope.ts";

/**
 * WP-MC5b fiksrunde 1 (B-M1): jobbklassen (resolverens regel d) er et AMBIENT scope (`job-scope.ts`, AsyncLocalStorage) som settes av `ToolGateway.execute()` (jobbkontrakt) og `DailyScheduler` (planlagt sveip) - og arves av NOESTEDE kall.
 *  A. scope-enheten: ytterste vinner, aldri bredere, isolert mellom kjeder, frosset, ugyldig klasse kaster, jobbnavn blir en gyldig id.
 *  B. ende til ende med den ekte `OrgSecretResolver`: ref som KUN tillater `interactive` nektes for en jobb baade direkte og NOESTET fra samme jobb; en `scheduled`-ref loeses fra et planlagt sveip og nektes fra en interaktiv okt.
 *  C. flagg AV (ingen resolver / ingen aktivering) er main: ingen scope settes noe sted.
 *  D. strukturvakt: setterne brukes kun av gatewayen og planleggeren; de er ikke offentlig API.
 * Rod-forst: mot 4581553a (jobbklassen fulgte ikke med noestede kall, `scheduled` ble aldri tildelt i api) feiler B og scope-delene. Alle verdier er sammensatt ved kjoring.
 */
const OWNER = "person-fix1-scope-owner";
const T = "tenant-fix1-scope";
const identity = (tenant = T): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: "sess-fix1", device_id: "dev-pc", channel: "api", auth_strength: "active" });
const FIXTURE = `vault-${Date.now().toString(36)}-fix1`;
const LEGACY = `legacy-${Date.now().toString(36)}-fix1`;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5b-fix1-scope-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_fix1_scope LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_fix1_scope");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [T]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, T]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_fix1_scope", password: "pw2" });
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T] } });
}, 240_000);
afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const schema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
const def = (over: Partial<ToolDefinition> & { transport: ToolTransport; tool_id: string; action: string }): ToolDefinition => ({
  description: "t", input_schema: schema, capability_class: "A", scopes: [], reversible: true, rollback_procedure: "manuell", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 6000, credential_ref: "OUTER_API_KEY", output_trust: "internal", ...over
} as ToolDefinition);
const contract = (taskId: string, tools: string[]): JobContract => ({ task_id: taskId, owner_person_id: OWNER, tenant_id: T, allowed_tools: tools, allowed_memory_spaces: ["business"] } as unknown as JobContract);

let refSeq = 0;
const rowOf = (credentialRef: string, classes: readonly VaultJobClass[]): SecretRefRow => {
  refSeq += 1;
  return {
    secret_ref_id: `sref_${"a".repeat(24)}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(refSeq / 26) % 26]}${"abcdefghijklmnopqrstuvwxyz"[refSeq % 26]}`, tenant_id: T, environment: "prod", purpose: "payments", connector_id: null, credential_ref: credentialRef,
    vault_locator: `orgs/${T}/prod/${credentialRef}`, risk_class: "D", rotation_max_age_days: 30, status: "active", allowed_job_classes: classes, created_at: "2026-12-01T00:00:00.000Z", last_rotated_at: "2026-12-01T00:00:00.000Z", last_used_at: null,
    status_changed_at: "2026-12-01T00:00:00.000Z"
  };
};

interface World { gw: ToolGateway; audit: MemoryVaultAuditSink; vault: FakeOrgVaultReader; scopes: Array<ReturnType<typeof currentJobScope>>; nested: Array<{ ok: boolean; reason?: string }>; delivered: string[] }

/** Ytre verktoy (`outer`) kaller det indre (`inner`) via `gateway.execute()`, som i en transport som selv bruker gatewayen. */
function world(refs: Array<[string, readonly VaultJobClass[]]>, options: { defaultJobClass?: VaultJobClass; withResolver?: boolean } = {}): World {
  const registry = new FakeSecretRefReader();
  const vault = new FakeOrgVaultReader("prod");
  for (const [name, classes] of refs) {
    registry.put(rowOf(name, classes));
    vault.set(`orgs/${T}/prod/${name}`, FIXTURE);
  }
  const audit = new MemoryVaultAuditSink();
  const resolver = new OrgSecretResolver({
    mode: "enforce", environment: "prod", defaultJobClass: options.defaultJobClass ?? "interactive", registry, audit, signals: new RecordingVaultSignalSink(), identity: new InMemoryMachineIdentityProvider(), vault
  });
  const scopes: World["scopes"] = [];
  const nested: World["nested"] = [];
  const delivered: string[] = [];
  const secrets = { name: "spy", get: async () => LEGACY };
  const holder: { gw: ToolGateway | undefined } = { gw: undefined };
  const inner: ToolTransport = { invoke: async (_a, _p, credential) => { delivered.push(`inner:${credential}`); scopes.push(currentJobScope()); return { data: { ok: true } }; } };
  const outer: ToolTransport = {
    invoke: async (_a, _p, credential, ctx) => {
      delivered.push(`outer:${credential}`);
      scopes.push(currentJobScope());
      const c = ctx as ToolInvocationContext;
      const res = await (holder.gw as ToolGateway).execute({ identity: { ...c.identity, person_id: OWNER }, tool_id: "inner", action: "read", parameters: {} });
      nested.push(res.ok ? { ok: true } : { ok: false, reason: res.reason });
      return { data: { ok: true } };
    }
  };
  const gw = new ToolGateway(app, policy, secrets, undefined, undefined, options.withResolver === false ? {} : { orgSecrets: resolver });
  holder.gw = gw;
  gw.register(def({ tool_id: "outer", action: "read", transport: outer, credential_ref: "OUTER_API_KEY" }));
  gw.register(def({ tool_id: "inner", action: "read", transport: inner, credential_ref: "INNER_API_KEY" }));
  gw.register(def({ tool_id: "sched", action: "read", transport: inner, credential_ref: "SCHED_API_KEY" }));
  return { gw, audit, vault, scopes, nested, delivered };
}
const asJob = (w: World, taskId: string, tool = "outer") => w.gw.execute({ identity: identity(), tool_id: tool, action: "read", parameters: {}, jobContract: contract(taskId, ["outer", "inner", "sched"]) });
const asSession = (w: World, tool = "outer") => w.gw.execute({ identity: identity(), tool_id: tool, action: "read", parameters: {} });
const denied = { ok: false, reason: "credential_unavailable" };

describe("A: scope-enheten (job-scope.ts)", () => {
  it("ingen skop utenfor en kjede; ytterste skop vinner og kan aldri loses eller utvides av et noestet kall (ogsaa over await og timere)", async () => {
    expect(currentJobScope()).toBeUndefined();
    const seen: Array<ReturnType<typeof currentJobScope>> = [];
    await runWithJobScope({ job_class: "background_job", job_id: "job-1" }, async () => {
      seen.push(currentJobScope());
      // et noestet forsoek paa en bredere klasse (interactive) og paa en annen jobb endrer ingenting
      await runWithJobScope({ job_class: "interactive" }, async () => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(currentJobScope());
      });
      runWithJobScope({ job_class: "scheduled", job_id: "annet" }, () => seen.push(currentJobScope()));
      await Promise.all([Promise.resolve().then(() => seen.push(currentJobScope())), new Promise<void>((r) => setImmediate(() => { seen.push(currentJobScope()); r(); }))]);
    });
    expect(seen.every((s) => s?.job_class === "background_job" && s.job_id === "job-1")).toBe(true);
    expect(seen.length).toBe(5);
    expect(currentJobScope()).toBeUndefined();
  });

  it("kjeder er isolert fra hverandre (to samtidige jobber ser aldri hverandres klasse)", async () => {
    const seen: string[] = [];
    await Promise.all(
      (["background_job", "scheduled", "code_job", "ci"] as const).map((job_class, i) =>
        runWithJobScope({ job_class, job_id: `j${i}` }, async () => {
          await new Promise((r) => setTimeout(r, 10 - i));
          seen.push(`${job_class}:${currentJobScope()?.job_class}:${currentJobScope()?.job_id}`);
        })
      )
    );
    expect(seen.sort()).toEqual(["background_job:background_job:j0", "ci:ci:j3", "code_job:code_job:j2", "scheduled:scheduled:j1"]);
  });

  it("skopet er frosset; en ugyldig klasse kaster (fn kjoeres ikke); en ugyldig jobb-id ligger urort i skopet (resolveren avviser den)", () => {
    runWithJobScope({ job_class: "ci", job_id: "bygg-1" }, () => {
      const s = currentJobScope()!;
      expect(Object.isFrozen(s)).toBe(true);
      expect(() => { (s as { job_class: string }).job_class = "interactive"; }).toThrow();
    });
    const body = vi.fn();
    expect(() => runWithJobScope({ job_class: "root" as never }, body)).toThrow("job_scope_invalid");
    expect(() => runWithJobScope({ job_class: undefined as never }, body)).toThrow("job_scope_invalid");
    expect(body).not.toHaveBeenCalled();
    runWithJobScope({ job_class: "background_job", job_id: "a b" }, () => expect(currentJobScope()).toEqual({ job_class: "background_job", job_id: "a b" }));
    runWithJobScope({ job_class: "scheduled" }, () => expect(currentJobScope()).toEqual({ job_class: "scheduled" }));
  });

  it("jobbnavn blir en gyldig jobb-id (tegn utenfor [A-Za-z0-9_.:-] -> _, kuttet til 128); ugyldig/tomt gir ingen id", () => {
    expect(scheduledJobId("connector-health-sweep")).toBe("connector-health-sweep");
    expect(scheduledJobId("a b/c")).toBe("a_b_c");
    expect(scheduledJobId("x".repeat(300))).toBe("x".repeat(128));
    expect(scheduledJobId("")).toBeUndefined();
    expect(scheduledJobId("-start-med-bindestrek")).toBeUndefined();
    expect(scheduledJobId("_start")).toBeUndefined();
    expect(scheduledJobId("ø")).toBeUndefined();
    expect(scheduledJobId("1")).toBe("1");
  });

  it("aktiveringen teller og kan frigis (idempotent); uten aktivering er runScheduledJob en ren gjennomkjoering, med aktivering gir den scheduled + jobbnavn", () => {
    expect(scheduledJobScopesActive()).toBe(false);
    expect(runScheduledJob("sweep-1", () => currentJobScope())).toBeUndefined();
    const a = activateScheduledJobScopes();
    const b = activateScheduledJobScopes();
    expect(scheduledJobScopesActive()).toBe(true);
    expect(runScheduledJob("sweep-1", () => currentJobScope())).toEqual({ job_class: "scheduled", job_id: "sweep-1" });
    expect(runScheduledJob("a b", () => currentJobScope())).toEqual({ job_class: "scheduled", job_id: "a_b" });
    expect(runScheduledJob("-", () => currentJobScope())).toEqual({ job_class: "scheduled" });
    a();
    a(); // idempotent: teller ikke ned to ganger
    expect(scheduledJobScopesActive()).toBe(true);
    b();
    expect(scheduledJobScopesActive()).toBe(false);
    expect(runScheduledJob("sweep-1", () => currentJobScope())).toBeUndefined();
    // returverdien (ogsaa et loefte) gaar uendret gjennom
    const release = activateScheduledJobScopes();
    try {
      const p = runScheduledJob("sweep-2", () => Promise.resolve(42));
      expect(p).toBeInstanceOf(Promise);
    } finally {
      release();
    }
  });
});

describe("B: ende til ende (ekte OrgSecretResolver, enforce): jobbklassen foelger med noestede kall og sveip", () => {
  it("et ref som KUN tillater interactive: direkte kall fra en jobb nektes OG noestet kall fra SAMME jobb nektes (B-M1)", async () => {
    const w = world([["OUTER_API_KEY", ["background_job"]], ["INNER_API_KEY", ["interactive"]]]);
    // direkte: jobben kaller det indre verktoeyet selv
    expect(await asJob(w, "job-direct", "inner")).toEqual(denied);
    // noestet: jobben kaller det ytre (tillatt for background_job), som selv kaller det indre (interactive-ref)
    expect((await asJob(w, "job-nested")).ok).toBe(true);
    expect(w.nested).toEqual([{ ok: false, reason: "credential_unavailable" }]);
    expect(w.delivered).toEqual([`outer:${FIXTURE}`]); // det indre verktoeyet fikk aldri en credential
    const deniedEntries = w.audit.ofType("vault.denied");
    expect(deniedEntries.length).toBe(2);
    for (const entry of deniedEntries) expect(entry.payload).toMatchObject({ code: "job_class_not_allowed", job_class: "background_job" });
    expect(deniedEntries.map((e) => e.payload["job_id"]).sort()).toEqual(["job-direct", "job-nested"]);
  });

  it("noestet kall ARVER klassen og jobb-id-en (ogsaa uten egen jobbkontrakt) og loeses naar refet tillater background_job", async () => {
    const w = world([["OUTER_API_KEY", ["background_job"]], ["INNER_API_KEY", ["background_job"]]]);
    expect((await asJob(w, "job-inherit")).ok).toBe(true);
    expect(w.nested).toEqual([{ ok: true }]);
    expect(w.delivered).toEqual([`outer:${FIXTURE}`, `inner:${FIXTURE}`]);
    expect(w.scopes).toEqual([{ job_class: "background_job", job_id: "job-inherit" }, { job_class: "background_job", job_id: "job-inherit" }]);
    // identiteten fikk ETT scope (job-inherit) for begge kall: ikke ett for det indre kallet med en annen klasse
    expect(w.audit.ofType("vault.resolved").map((e) => e.payload["job_id"])).toEqual(["job-inherit", "job-inherit"]);
  });

  it("en scheduled-ref loeses fra et planlagt sveip og nektes fra en interaktiv okt (og fra en jobb)", async () => {
    const release = activateScheduledJobScopes();
    try {
      const w = world([["SCHED_API_KEY", ["scheduled"]]]);
      const sweep = await runScheduledJob("connector-health-sweep", () => asSession(w, "sched"));
      expect(sweep.ok).toBe(true);
      expect(w.delivered).toEqual([`inner:${FIXTURE}`]);
      expect(w.scopes).toEqual([{ job_class: "scheduled", job_id: "connector-health-sweep" }]);
      expect(w.audit.ofType("vault.resolved").map((e) => [e.payload["job_class"], e.payload["job_id"]])).toEqual([["scheduled", "connector-health-sweep"]]);
      // en interaktiv okt (api-prosessens standard) og en jobb faar den ikke
      expect(await asSession(w, "sched")).toEqual(denied);
      expect(await asJob(w, "job-x", "sched")).toEqual(denied);
      expect(w.audit.ofType("vault.denied").map((e) => e.payload["job_class"])).toEqual(["interactive", "background_job"]);
    } finally {
      release();
    }
  });

  it("aldri en BREDERE klasse enn skopet: en jobbkontrakt inne i et sveip endrer ikke klassen, og et kall uten kontrakt inne i en jobb blir ikke interactive", async () => {
    const release = activateScheduledJobScopes();
    try {
      const w = world([["OUTER_API_KEY", ["scheduled"]], ["INNER_API_KEY", ["scheduled"]], ["SCHED_API_KEY", ["background_job"]]]);
      // sveip -> verktoey MED jobbkontrakt: ytterste (scheduled) vinner; det indre kallet arver scheduled
      expect((await runScheduledJob("sweep-ytre", () => asJob(w, "job-inni-sveip"))).ok).toBe(true);
      expect(w.scopes).toEqual([{ job_class: "scheduled", job_id: "sweep-ytre" }, { job_class: "scheduled", job_id: "sweep-ytre" }]);
      expect(w.nested).toEqual([{ ok: true }]);
      // en background_job-ref er IKKE tilgjengelig for en jobbkontrakt inne i et sveip (klassen er scheduled)
      expect(await runScheduledJob("sweep-ytre", () => asJob(w, "job-inni-sveip", "sched"))).toEqual(denied);
    } finally {
      release();
    }
  });

  it("en jobb-id som ikke validerer (kontraktens task_id) er et avslag (scope_unavailable), aldri en delvis korreksjon", async () => {
    const w = world([["OUTER_API_KEY", ["background_job"]], ["INNER_API_KEY", ["background_job"]]]);
    expect(await asJob(w, "ugyldig id")).toEqual(denied);
    expect(w.audit.ofType("vault.denied").map((e) => e.payload["code"])).toEqual(["scope_unavailable"]);
    expect(w.delivered).toEqual([]);
  });

  it("uten jobb og uten sveip er klassen prosessens standard (api = interactive, worker = scheduled): uendret", async () => {
    const api = world([["OUTER_API_KEY", ["interactive"]], ["INNER_API_KEY", ["interactive"]]]);
    expect((await asSession(api)).ok).toBe(true);
    expect(api.nested).toEqual([{ ok: true }]);
    expect(api.scopes).toEqual([undefined, undefined]);
    const worker = world([["OUTER_API_KEY", ["scheduled"]], ["INNER_API_KEY", ["scheduled"]]], { defaultJobClass: "scheduled" });
    expect((await asSession(worker)).ok).toBe(true);
    expect(worker.nested).toEqual([{ ok: true }]);
  });
});

describe("B2: resolver-foresporselen (SpyResolver)", () => {
  class Spy implements OrgCredentialResolver {
    readonly requests: OrgCredentialRequest[] = [];
    readonly mode = "observe" as const;
    resolve(request: OrgCredentialRequest): Promise<OrgCredentialOutcome> {
      this.requests.push(request);
      return Promise.resolve({ kind: "legacy" });
    }
  }
  it("jobScope bæres for ytre og noestede kall; job (eldre form) kun for kall med egen kontrakt; ingen jobScope uten jobb/sveip", async () => {
    const spy = new Spy();
    const holder: { gw: ToolGateway | undefined } = { gw: undefined };
    const secrets = { name: "spy", get: async () => LEGACY };
    const inner: ToolTransport = { invoke: async () => ({ data: { ok: true } }) };
    const outer: ToolTransport = { invoke: async (_a, _p, _c, ctx) => { await (holder.gw as ToolGateway).execute({ identity: (ctx as ToolInvocationContext).identity, tool_id: "inner", action: "read", parameters: {} }); return { data: { ok: true } }; } };
    const gw = new ToolGateway(app, policy, secrets, undefined, undefined, { orgSecrets: spy });
    holder.gw = gw;
    gw.register(def({ tool_id: "outer", action: "read", transport: outer }));
    gw.register(def({ tool_id: "inner", action: "read", transport: inner, credential_ref: "INNER_API_KEY" }));
    await gw.execute({ identity: identity(), tool_id: "outer", action: "read", parameters: {}, jobContract: contract("job-spy", ["outer", "inner"]) });
    expect(spy.requests.map((r) => [r.credentialRef, r.job, r.jobScope])).toEqual([
      ["OUTER_API_KEY", { task_id: "job-spy" }, { job_class: "background_job", job_id: "job-spy" }], ["INNER_API_KEY", undefined, { job_class: "background_job", job_id: "job-spy" }]
    ]);
    spy.requests.length = 0;
    await gw.execute({ identity: identity(), tool_id: "outer", action: "read", parameters: {} });
    expect(spy.requests.map((r) => [r.credentialRef, r.job, r.jobScope])).toEqual([["OUTER_API_KEY", undefined, undefined], ["INNER_API_KEY", undefined, undefined]]);
  });
});

describe("C: flagg AV er main (ingen resolver og ingen aktivering: ingen scope settes noe sted)", () => {
  it("uten orgSecrets setter execute() aldri et skop, selv med en jobbkontrakt; transporten og det noestede kallet ser undefined", async () => {
    const w = world([["OUTER_API_KEY", ["background_job"]]], { withResolver: false });
    expect((await asJob(w, "job-off")).ok).toBe(true);
    expect(w.scopes).toEqual([undefined, undefined]);
    expect(w.nested).toEqual([{ ok: true }]);
    expect(w.delivered).toEqual([`outer:${LEGACY}`, `inner:${LEGACY}`]); // den eldre stien, uendret
  });

  it("med resolver men uten jobbkontrakt og uten sveip settes intet skop; en lost-revet execute (uten this) er fortsatt en avvisning, aldri et synkront kast", async () => {
    const w = world([["OUTER_API_KEY", ["interactive"]], ["INNER_API_KEY", ["interactive"]]]);
    expect((await asSession(w)).ok).toBe(true);
    expect(w.scopes).toEqual([undefined, undefined]);
    const detached = w.gw.execute;
    let thrown: unknown;
    let result: Promise<unknown> | undefined;
    try {
      result = detached({ identity: identity(), tool_id: "outer", action: "read", parameters: {}, jobContract: contract("job-detached", ["outer"]) });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeUndefined();
    await expect(result).rejects.toBeInstanceOf(Error);
  });

  /** Kjorer `body` som sveipet til en EKTE `DailyScheduler` (claim i scheduler_state) og stopper timeren ved forste kjoring. */
  function runAsSweep<T>(jobName: string, body: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolveBody, rejectBody) => {
      const timer: NodeJS.Timeout = new DailyScheduler(admin, jobName, 0).start(async () => {
        clearInterval(timer);
        try {
          resolveBody(await body());
        } catch (err) {
          rejectBody(err);
          throw err;
        }
      }, 20, 1000);
    });
  }

  it("DailyScheduler uten aktivering: sveipet ser ingen jobbscope (identisk med main); med aktivering: scheduled + jobbnavn", async () => {
    expect(scheduledJobScopesActive()).toBe(false);
    expect(await runAsSweep("fix1-sched-off", async () => currentJobScope())).toBeUndefined();
    const release = activateScheduledJobScopes();
    try {
      expect(await runAsSweep("fix1-sched-on", async () => currentJobScope())).toEqual({ job_class: "scheduled", job_id: "fix1-sched-on" });
    } finally {
      release();
    }
  });

  it("DailyScheduler: et verktoeykall i sveipet (via gatewayen) loeser en scheduled-ref; feilen i et sveip svelges ikke av skopet (markFailed-banen er uendret)", async () => {
    const release = activateScheduledJobScopes();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const w = world([["SCHED_API_KEY", ["scheduled"]]]);
      expect((await runAsSweep("fix1-sched-gw", () => asSession(w, "sched"))).ok).toBe(true);
      expect(w.delivered).toEqual([`inner:${FIXTURE}`]);
      // et kast fra sveipet gir fortsatt en `markFailed` (retry_after + last_error), som for
      await expect(runAsSweep("fix1-sched-throw", async () => { throw new Error("sveip_feil"); })).rejects.toThrow("sveip_feil");
      await vi.waitFor(async () => {
        const row = (await admin.query("SELECT last_error, completed_at, retry_after FROM scheduler_state WHERE job_name = 'fix1-sched-throw'")).rows[0] as { last_error: string | null; completed_at: Date | null; retry_after: Date | null } | undefined;
        expect(row?.last_error ?? "").toContain("sveip_feil");
        expect(row?.completed_at).toBeNull();
        expect(row?.retry_after).toBeInstanceOf(Date);
      }, { timeout: 5_000, interval: 50 });
    } finally {
      errors.mockRestore();
      release();
    }
  });
});

describe("D: strukturvakt (setterne er ikke offentlig API og brukes kun av gatewayen og planleggeren)", () => {
  const REPO = resolve(import.meta.dirname, "../../..");
  it("index eksporterer kun leseren, aktiveringen og typen", () => {
    for (const hidden of ["runWithJobScope", "runScheduledJob", "scheduledJobId"]) expect(toolGatewayApi, hidden).not.toHaveProperty(hidden);
    for (const open of ["currentJobScope", "activateScheduledJobScopes", "scheduledJobScopesActive"]) expect(toolGatewayApi, open).toHaveProperty(open);
  });

  it("runWithJobScope( kalles kun fra gateway.ts og job-scope.ts; runScheduledJob( kun fra scheduler.ts (og definisjonen)", async () => {
    const hits: Record<string, string[]> = { runWithJobScope: [], runScheduledJob: [] };
    const walk = async (dir: string): Promise<void> => {
      for (const name of await readdir(dir)) {
        if (name === "node_modules" || name === "test" || name === ".git" || name === "dist") continue;
        const path = join(dir, name);
        if ((await stat(path)).isDirectory()) await walk(path);
        else if (/\.(ts|mjs)$/.test(name)) {
          const code = (await readFile(path, "utf8")).split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/**")).join("\n");
          for (const fn of Object.keys(hits)) if (new RegExp(`\\b${fn}\\s*[(<]`).test(code)) hits[fn]!.push(path.replace(`${REPO}/`, ""));
        }
      }
    };
    for (const root of ["apps", "modules", "packages"]) await walk(resolve(REPO, root));
    expect(hits["runWithJobScope"]!.sort()).toEqual(["modules/tool-gateway/src/gateway.ts", "modules/tool-gateway/src/job-scope.ts"]);
    expect(hits["runScheduledJob"]!.sort()).toEqual(["modules/tool-gateway/src/job-scope.ts", "modules/tool-gateway/src/scheduler.ts"]);
  });
});
