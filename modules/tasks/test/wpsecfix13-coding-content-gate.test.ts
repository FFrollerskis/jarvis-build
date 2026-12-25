import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { classifyContentSensitivity } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  InProcessWorker, PgTaskQueue, TaskService, createCodingHandler, type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type JobContext, type SandboxRunner
} from "@jarvis/tasks";

/**
 * WP-SECFIX13 (2): kodeagenten kjører i skyen og får jobbens mål. Jobber med begrenset innhold (samme nivåregel som executive: oppgitt nivå, tittel, prompt, minnerom) starter aldri - ingen policyavgjørelse, ingen
 * nøkkellesing, ingen sandbox og ingen agent - og feiler med en tydelig norsk melding. Ufarlige jobber er uendret. Alle data er syntetiske.
 */
const TENANT = "tenant-secfix13-kode";
const OWNER = "person-eier";
const REFUSED = "coding_job_restricted_content: Kodejobben ble ikke startet";

const contract = (goal: string, data: Record<string, unknown> = {}, spaces: string[] = ["project"]): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: TENANT, goal, acceptance_criteria: ["fullfører"],
  input: { data: { repo_url: "https://github.com/acme/widget", ...data }, trust_level: "internal", provenance: "test" },
  allowed_tools: ["github"], allowed_memory_spaces: spaces, allowed_network_targets: [], agent_profile: "coding",
  model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
});

/** Alt handleren kan røre før agenten. `create` kaster: kom handleren så langt, ble jobben IKKE stoppet. */
function spies() {
  const seen = { sandboxCreates: 0, agentRuns: 0, keyReads: 0, policyCalls: 0 };
  const runner: SandboxRunner = { name: "spy", create: async () => { seen.sandboxCreates += 1; throw new Error("sandbox_reached"); } };
  const agent: CodingAgentAdapter = { name: "spy-agent", modify: async () => { seen.agentRuns += 1; return ""; } };
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), mandates: new Set(["git:push_branch"]) });
  const authorize = policy.authorize.bind(policy);
  policy.authorize = (request) => { seen.policyCalls += 1; return authorize(request); };
  const handler = createCodingHandler({
    sandbox: runner,
    agent,
    artifacts: { save: async () => undefined, list: async () => [] } as unknown as ArtifactStore,
    policy,
    identityFor: (t) => ({ person_id: t.contract.owner_person_id, tenant_id: t.tenant_id, memory_space_id: "personal", session_id: "s-secfix13", device_id: "jarvis-core", channel: "system", auth_strength: "active" }),
    claudeCodeCredential: { secretProvider: { get: async () => { seen.keyReads += 1; return "fake-value-for-test"; } } }
  });
  return { seen, handler };
}

const ctx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };
const claimed = (job: JobContract): ClaimedTask => ({ task_id: job.task_id, tenant_id: TENANT, contract: job, attempts: 1, checkpoint: null });
const UNTOUCHED = { sandboxCreates: 0, agentRuns: 0, keyReads: 0, policyCalls: 0 };

/** [navn, jobb] - alle er lokal-only etter samme regel som executive. */
const RESTRICTED: ReadonlyArray<readonly [string, JobContract]> = [
  ["helse i målet", contract("Lag et skript som minner meg om diabetesmedisinen min.")],
  ["gjeld i målet", contract("Bygg en oversikt over gjelden min på 400 000 kr.")],
  ["helse kun i prompten", contract("Oppdater dokumentasjonen.", { prompt: "Legg inn resepten fra legen." })],
  ["prompt som liste av deler", contract("Oppdater dokumentasjonen.", { prompt: [{ type: "text", text: "Diagnosen min er ny." }] })],
  ["helse-rommet, ufarlig mål", contract("Rett en skrivefeil i README.", {}, ["health"])],
  ["oppgitt nivå er begrenset", contract("Rett en skrivefeil i README.", { sensitivity: "SECRET_RESTRICTED" })],
  ["oppgitt nivå kan ikke leses", contract("Rett en skrivefeil i README.", { sensitivity: "hemmelig" })],
  ["oppgitt lavere enn innholdet", contract("Rapport om diagnosen min.", { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" })]
];

describe("begrenset innhold når aldri skyagenten", () => {
  it.each(RESTRICTED)("%s: jobben nektes før policy, nøkkel, sandbox og agent", async (_name, job) => {
    const { seen, handler } = spies();
    const failure = await handler(claimed(job), ctx).then(() => undefined, (error: Error) => error);
    expect(failure?.message.startsWith(REFUSED)).toBe(true);
    expect(seen).toEqual(UNTOUCHED);
    // meldingen er norsk, lagres i jobbens feilfelt og kan leveres i chatten: den må ikke selv regnes som begrenset
    expect(failure!.message).toContain("lokal modell");
    expect(classifyContentSensitivity({ texts: [failure!.message] }).sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
  });

  it.each([
    ["ufarlig teknisk mål", contract("Rett en skrivefeil i README.")],
    ["forretningsrom", contract("Legg til en test for faktura-visningen.", {}, ["business"])],
    ["oppgitt PRIVATE", contract("Oppgrader TypeScript.", { sensitivity: "PRIVATE" })],
    ["uten minnerom", contract("Pin node-versjonen i CI.", {}, [])]
  ] as const)("kontroll, %s: uendret - når sandboxen", async (_name, job) => {
    const { seen, handler } = spies();
    await expect(handler(claimed(job), ctx)).rejects.toThrow("sandbox_reached");
    expect(seen.sandboxCreates).toBe(1);
    expect(seen.policyCalls).toBeGreaterThan(0);
  });
});

describe("hele veien: innsending, kø og worker", () => {
  let stop: (() => Promise<void>) | undefined;
  let admin: pg.Pool;
  let app: pg.Pool;

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix13kode-"));
    const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
    stop = leased.stop;
    await leased.postgres.createDatabase("jarvis_test");
    const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
    admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
    admin.on("error", () => undefined);
    await runMigrations(admin);
    await admin.query("CREATE ROLE jarvis_secfix13_kode LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix13_kode;");
    await admin.query(`
      INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX13','person');
      INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
      INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
    `);
    app = createPool({ ...base, user: "jarvis_secfix13_kode", password: "pw2" });
  }, 240_000);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await stop?.();
  }, 120_000);

  it("en innsendt kodejobb med begrenset mål ender som feilet med norsk melding; agenten kjøres aldri", async () => {
    const identity: IdentityContext = { tenant_id: TENANT, person_id: OWNER, memory_space_id: "project", session_id: "s", device_id: "d", channel: "api", auth_strength: "active" };
    const queue = new PgTaskQueue(app);
    const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [TENANT] } });
    const job = contract("Lag en plan for gjelden min på 400 000 kr.");
    expect(await new TaskService(app, queue, policy).submit(identity, job)).toEqual({ ok: true, value: { task_id: job.task_id } });
    const { seen, handler } = spies();
    const worker = new InProcessWorker(queue);
    worker.register("coding", handler);
    expect(await worker.tick()).toBe(job.task_id);
    const row = (await admin.query<{ status: string; last_error: string | null }>("SELECT status, last_error FROM tasks WHERE task_id = $1", [job.task_id])).rows[0]!;
    expect(row.status).toBe("failed");
    expect(row.last_error?.startsWith(REFUSED)).toBe(true);
    expect(seen).toEqual(UNTOUCHED);
  }, 60_000);
});

describe("kjøretidsavhengigheter", () => {
  it("hver verdi-import fra @jarvis/* i src står i dependencies (imagene installerer med --prod, så devDependencies finnes ikke der)", () => {
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    const declared = Object.keys((JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { dependencies: Record<string, string> }).dependencies);
    const imported = readdirSync(src).filter((file) => file.endsWith(".ts")).flatMap((file) =>
      [...readFileSync(join(src, file), "utf8").matchAll(/^(?:import|export) (?!type\b)[^;]*?from "(@jarvis\/[a-z0-9-]+)/gm)].map((match) => match[1]!)
    );
    expect(imported).toContain("@jarvis/model-gateway");
    expect(imported.filter((name) => !declared.includes(name))).toEqual([]);
  });
});
