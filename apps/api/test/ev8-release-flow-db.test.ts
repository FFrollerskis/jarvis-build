import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import type { SloReport } from "@jarvis/executive";
import { KillSwitch } from "@jarvis/policy";
import { canonicalizeManifest, publicKeyFingerprint, verifyReleaseChain } from "@jarvis/self-modification";
import { draftManifest } from "../../../modules/self-modification/test/ev0-draft-fixture.ts";
import { runReleaseCli, type ReleaseCliContext } from "../src/release-cli.ts";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-EV8 del a - FLYT: plan -> advance -> avslag -> status -> Evolusjon-senteret, gjennom EKTE prosesser mot ekte Postgres (alle migrasjoner, runtime-rolle uten RLS-omgåelse):
 *  - `release-main.ts` som egen prosess (eierens CLI): flagg AV = ingen spor; flagg PÅ = grunnlinje, plan, avslag (repoets konstitusjon er usignert) og status;
 *  - samme CLI-logikk in-process med en signert TESTkonstitusjon og et eval-bevis i databasen: shadow -> staging -> canary, registrert utrulling, full stoppet av timebudsjettet;
 *  - `main.ts` som egen prosess (ekte HTTP og enhetsbevis): `/control/center {center: "evolution"}` viser utgivelsen, budsjettet, LKG og kjeden; uten flagget finnes seksjonen ikke; et ugyldig flagg stopper oppstarten;
 *  - ekte kill switch (durable) og uten tjenestemål: CLI-prosessen og senteret sier `kill_switch_active` og `observability_missing` (signalene leses fra den ekte databasen, ikke fra noe testen har satt inn).
 * Ingen nettverkskall utenfor loopback, ingen docker eller utrulling; ingen verdi her ligner en hemmelighet (alt settes sammen ved kjøring).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_ev8f_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const T_MAIN = "tenant-ev8f-main";
const P_OWNER = "person-ev8f-owner";
const SHA_BASE = "a".repeat(40);
const SHA_CANDIDATE = "b".repeat(40);
const MANIFEST_JSON = JSON.stringify({ images: { api: `sha256:${"1".repeat(64)}`, worker: `sha256:${"2".repeat(64)}` }, config_hash: "3".repeat(64), migration_head: "288_release_plane.sql" });

let stopPg: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let runtime: pg.Pool;
let pgPort = 0;
const DB_NAME = "jarvis_ev8f_main";
const children: ChildProcess[] = [];
const device = { id: "dev-ev8f-owner", keys: generateKeyPairSync("ed25519") };
let releaseId = "";

const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();

const baseEnv = (flag: string | undefined): NodeJS.ProcessEnv => ({
  PATH: process.env["PATH"] ?? "",
  HOME: process.env["HOME"] ?? tmpdir(),
  JARVIS_ENV: "dev",
  JARVIS_DB_HOST: "127.0.0.1",
  JARVIS_DB_PORT: String(pgPort),
  JARVIS_DB_NAME: DB_NAME,
  JARVIS_DB_USER: RT_USER,
  JARVIS_DB_PASSWORD: RT_PW,
  JARVIS_DB_ADMIN_USER: "postgres",
  JARVIS_DB_ADMIN_PASSWORD: PG_PW,
  JARVIS_TENANT_ID: T_MAIN,
  JARVIS_OWNER_PERSON_ID: P_OWNER,
  JARVIS_OWNER_NAME: "Owner",
  ...(flag !== undefined ? { JARVIS_EV_RELEASE_PLANE: flag } : {})
});

interface CliRun { code: number | null; out: string; err: string }
/** Eierens CLI som egen prosess, slik `ops/nas/release.sh` kjører den. */
async function cliProcess(argv: readonly string[], flag: string | undefined, stdin?: string): Promise<CliRun> {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "release-main.ts"), ...argv], { env: baseEnv(flag), cwd: await mkdtemp(join(tmpdir(), "jarvis-ev8f-")), stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr.on("data", (b: Buffer) => (err += b.toString()));
  child.stdin.end(stdin ?? "");
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, out, err };
}

const rows = async (table: "release_runs" | "release_events" | "release_manifests"): Promise<number> => Number((await admin.query(`SELECT count(*) AS n FROM ${table}`)).rows[0]!["n"]);
const counts = async (): Promise<number[]> => [await rows("release_runs"), await rows("release_events"), await rows("release_manifests")];

/** En signert konstitusjon i en egen katalog (testnøkkel generert her), med repoets regler og utkastets budsjett: 1 utrulling i timen, 3 i døgnet. */
async function signedConstitution(): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-ev8f-const-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = draftManifest();
  await writeFile(join(dir, "constitution.v1.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "constitution.v1.sig"), sign(null, Buffer.from(canonicalizeManifest(manifest), "utf8"), privateKey).toString("base64"));
  await writeFile(join(dir, "constitution.pub.pem"), pemOf(publicKey));
  return { dir, env: { JARVIS_CONSTITUTION_PUBKEY_SHA256: publicKeyFingerprint(publicKey) } };
}

const HEALTHY_SLO = { as_of: new Date().toISOString(), not_measured: [], drift: null, data_quality: null, summary_no: "", slos: [{ id: "chat-success", label: "Chat", status: "OK", value: 1, target: 0.99, unit: "ratio", samples: 10, window_days: 7 }] } as unknown as SloReport;

async function cliInProcess(argv: readonly string[], constitution: { dir: string; env: Record<string, string> }): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: ReleaseCliContext = {
    owner: { owner_person_id: P_OWNER, tenant_id: T_MAIN }, pool: runtime, adminPool: () => admin, env: { JARVIS_EV_RELEASE_PLANE: "on", ...constitution.env }, configDir: constitution.dir,
    slo: async () => HEALTHY_SLO, killSwitchActive: async () => false, io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    readFile: () => { throw new Error("no files in this test"); }, readStdin: async () => MANIFEST_JSON
  };
  const code = await runReleaseCli(argv, ctx);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Et bedømt eval-bevis: to fullførte kjøringer og en sammenligning med dom `pass`, kandidaten bundet til commiten (`request_id` = `rel:<sha>:…`). */
async function seedPassingComparison(gitSha: string): Promise<string> {
  const digest = "9".repeat(64);
  await admin.query(
    `INSERT INTO eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version, members, suite_digest, change_kind, changed_task_key, weakenings, weakening_approved, actor_person_id, session_id, source)
     VALUES ($1, 'business', 'golden', 1, '[]'::jsonb, $2, 'task_added', 't1', '[]'::jsonb, false, $3, 's-ev8f', 'owner_tool')`,
    [T_MAIN, digest, P_OWNER]
  );
  const run = async (requestId: string): Promise<string> => {
    const runId = `evr_${randomBytes(16).toString("hex")}`;
    await admin.query(
      `INSERT INTO eval_runs (tenant_id, memory_space_id, run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, members, status, actor_person_id, session_id, source)
       VALUES ($1, 'business', $2, $3, 'golden', 1, $4, 'model', 'local_llm', 'modell', 'local', false, 16, '[]'::jsonb, 'completed', $5, 's-ev8f', 'owner_tool')`,
      [T_MAIN, runId, requestId, digest, P_OWNER]
    );
    return runId;
  };
  const current = await run("baseline-run-ev8f");
  const candidate = await run(`rel:${gitSha}:flow`);
  const comparisonId = `evc_${randomBytes(16).toString("hex")}`;
  await admin.query(
    `INSERT INTO eval_comparisons (tenant_id, memory_space_id, comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, choices, conclusion, summary, judged_by, judged_at, actor_person_id, session_id, source)
     VALUES ($1, 'business', $2, $3, $4, 'external', $5, '[{"task_key":"t1"}]'::jsonb, '[]'::jsonb, 'pass', '{"candidate_metrics":{"quality":0.95}}'::jsonb, $6, now(), $6, 's-ev8f', 'owner_tool')`,
    [T_MAIN, comparisonId, current, candidate, "0".repeat(32), P_OWNER]
  );
  return comparisonId;
}

async function freePort(): Promise<string> {
  return new Promise((done, fail) => {
    const server = createNetServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const chosen = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(String(chosen)));
    });
  });
}

interface Api { url: string; log: () => string; exited: () => number | null | undefined }
async function startApi(flag: string | undefined): Promise<Api> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...baseEnv(flag), JARVIS_CONTROL_CENTER_EVOLUTION: "on", JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_VOICE_GATEWAY_HOSTS: "voice.ev8f.example:3020", JARVIS_API_PORT: port };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-ev8f-api-")), stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  child.stdout?.on("data", (b: Buffer) => (log += b.toString()));
  child.stderr?.on("data", (b: Buffer) => (log += b.toString()));
  let exited: number | null | undefined;
  child.on("exit", (code) => (exited = code));
  const started = Date.now();
  while (!log.includes("jarvis-api listening") && exited === undefined && Date.now() - started < 200_000) await new Promise((r) => setTimeout(r, 250));
  return { url: `http://127.0.0.1:${port}`, log: () => log, exited: () => exited };
}
async function post(url: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => ({ unparsed: true }))) as Record<string, unknown> };
}
async function ownerToken(url: string): Promise<string> {
  const issued = await post(url, "/devices/challenge", { device_id: device.id, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const device_proof = { challenge, signature: signDeviceProof(device.keys.privateKey, { purpose: "session", challenge }) };
  const reply = await post(url, "/session/authorize", { channel: "web", person_id: P_OWNER, tenant_id: T_MAIN, device_id: device.id, memory_space: "personal", device_proof });
  return (reply.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
}
interface Item { id: string; status: string; detail_no?: string; facts?: Record<string, unknown> }
interface Section { id: string; status: string; summary_no: string; items: Item[] }
async function evolutionReport(api: Api): Promise<{ sections: Section[]; actions: unknown[] }> {
  const token = await ownerToken(api.url);
  const res = await post(api.url, "/control/center", { grant_token: token, center: "evolution" });
  expect(res.status, JSON.stringify(res.body).slice(0, 600)).toBe(200);
  const report = (res.body["data"] as { report?: { sections: Section[]; actions: unknown[] } }).report;
  expect(report, JSON.stringify(res.body).slice(0, 600)).toBeDefined();
  return report!;
}
const evolutionSections = async (api: Api): Promise<Section[]> => (await evolutionReport(api)).sections;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev8f-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: DB_NAME, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_MAIN}','Main','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${T_MAIN}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-ev8f-a','${T_MAIN}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: T_MAIN, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
    [device.id, T_MAIN, P_OWNER, pemOf(device.keys.publicKey)]
  );
  runtime = createPool({ host: "127.0.0.1", port: pgPort, database: DB_NAME, user: RT_USER, password: RT_PW });
}, 420_000);

afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((done) => {
        child.once("exit", () => done());
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      });
    }
  }
  await runtime?.end();
  await admin?.end();
  await stopPg?.();
}, 120_000);

describe("flagg AV: ingen spor", () => {
  it("skrivende kommandoer nektes uten at en rad oppstår (usatt eller «off»: exit 3 release_plane_off; «true»/«ON»: exit 2), status virker og sier av", async () => {
    const write = [
      ["record", "manifest", "--sha", SHA_BASE, "--health", "healthy", "--lkg", "--manifest-stdin", "--confirm", T_MAIN],
      ["plan", "--sha", SHA_CANDIDATE, "--class", "E0", "--kind", "config", "--confirm", T_MAIN]
    ];
    for (const argv of write) {
      for (const value of [undefined, "off"]) {
        const off = await cliProcess(argv, value, MANIFEST_JSON);
        expect({ code: off.code, out: off.out }, `${argv.join(" ")} ${String(value)}`).toEqual({ code: 3, out: "" });
        expect(off.err).toContain("release_plane_off");
      }
    }
    for (const value of ["true", "ON"]) {
      const bad = await cliProcess(write[1]!, value);
      expect({ code: bad.code, out: bad.out }, value).toEqual({ code: 2, out: "" });
      expect(bad.err).toContain("release_plane_flag_invalid");
    }
    const status = await cliProcess(["status"], undefined);
    expect(status.code, status.err).toBe(0);
    expect(status.out).toContain("er av");
    expect(await counts()).toEqual([0, 0, 0]);
  }, 300_000);
});

describe("flagg PÅ: den ekte CLI-prosessen - grunnlinje, plan, avslag, status", () => {
  it("tørrkjøring skriver ingenting; --confirm registrerer grunnlinjen og utgivelsen i shadow; et trinnskifte avslås (usignert konstitusjon, intet eval-bevis) og står i kjeden", async () => {
    const manifest = ["record", "manifest", "--sha", SHA_BASE, "--health", "healthy", "--lkg", "--manifest-stdin"];
    const dry = await cliProcess(manifest, "on", MANIFEST_JSON);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("tørrkjøring");
    expect(await counts()).toEqual([0, 0, 0]);
    const baseline = await cliProcess([...manifest, "--confirm", T_MAIN], "on", MANIFEST_JSON);
    expect(baseline.code, baseline.err).toBe(0);
    expect(baseline.out).toContain("registrert: manifest");

    const plan = ["plan", "--sha", SHA_CANDIDATE, "--class", "E0", "--kind", "config"];
    const planDry = await cliProcess(plan, "on");
    expect(planDry.code, planDry.err).toBe(0);
    expect(await rows("release_runs")).toBe(0);
    const planned = await cliProcess([...plan, "--confirm", T_MAIN], "on");
    expect(planned.code, planned.err).toBe(0);
    releaseId = /registrert utgivelse ([0-9a-f-]{36}) i trinn shadow/.exec(planned.out)?.[1] ?? "";
    expect(releaseId, planned.out).not.toBe("");

    // Kandidaten kan ikke merkes LKG som grunnlinje mens utgivelsen er under vei - heller ikke i tørrkjøringen.
    const candidateAsLkg = await cliProcess(["record", "manifest", "--sha", SHA_CANDIDATE, "--health", "healthy", "--lkg", "--manifest-stdin"], "on", MANIFEST_JSON);
    expect({ code: candidateAsLkg.code, out: candidateAsLkg.out }).toEqual({ code: 3, out: "" });
    expect(candidateAsLkg.err).toContain("lkg_sha_has_open_release");

    const before = await rows("release_events");
    const refused = await cliProcess(["advance", "--release", releaseId, "--to", "staging", "--confirm", T_MAIN], "on");
    expect(refused.code, refused.err).toBe(3);
    // `observability_missing` og `kill_switch_active` kommer fra den EKTE prosessens egne lesninger: uten tjenestemål i databasen er observerbarheten ikke målt.
    for (const reason of ["AVSLÅTT", "freeze:constitution_unverified", "freeze:observability_missing", "deploy_budget_exhausted", "eval_evidence_missing"]) expect(refused.out, reason).toContain(reason);
    expect(refused.out).not.toContain("kill_switch_active");
    expect(refused.out).toContain("avslaget er registrert i kjeden");
    expect(await rows("release_events")).toBe(before + 1);
    expect((await admin.query("SELECT stage FROM release_runs WHERE release_id = $1", [releaseId])).rows[0]!["stage"]).toBe("shadow");

    const status = await cliProcess(["status"], "on");
    expect(status.code, status.err).toBe(0);
    expect(status.out).toContain("konstitusjon: IKKE verifisert");
    expect(status.out).toMatch(/endringsfrys: PÅ \([^)]*observability_missing/);
    expect(status.out).toContain(`utgivelse ${releaseId}: ${SHA_CANDIDATE.slice(0, 12)} E0 config, trinn shadow, siste hendelse refused`);
    expect(status.out).toContain("kjeden: intakt");
    expect(status.out).toContain(`last-known-good: commit ${SHA_BASE.slice(0, 12)}`);
    expect((await verifyReleaseChain(runtime)).ok).toBe(true);
    // Hver hendelse er merket med person, tenant, økt og kilde (regel 4).
    const events = (await admin.query("SELECT actor, evidence::jsonb AS e FROM release_events ORDER BY seq")).rows as Array<{ actor: string; e: Record<string, unknown> }>;
    for (const event of events) {
      expect(event.actor).toBe(`person:${P_OWNER}`);
      expect(event.e["tenant_id"]).toBe(T_MAIN);
      expect(String(event.e["session_id"])).toMatch(/^cli-release-/);
      expect(event.e["source"]).toBe("release_cli");
    }
  }, 300_000);
});

describe("signert konstitusjon og eval-bevis: trinnene går, budsjettet stopper", () => {
  it("shadow -> staging (eval-bevis) -> registrert utrulling -> canary; full avslås av timebudsjettet (1/1)", async () => {
    const constitution = await signedConstitution();
    const comparison = await seedPassingComparison(SHA_CANDIDATE);
    const staging = await cliInProcess(["advance", "--release", releaseId, "--to", "staging", "--eval", comparison, "--confirm", T_MAIN], constitution);
    expect(staging.code, `${staging.out}\n${staging.err}`).toBe(0);
    expect(staging.out).toContain("står nå i trinn staging");
    const deploy = await cliInProcess(["record", "deploy", "--release", releaseId, "--stage", "staging", "--confirm", T_MAIN], constitution);
    expect(deploy.code, deploy.err).toBe(0);
    expect(deploy.out).toContain("registrert: utrulling staging");
    const hour = new Date().getUTCHours();
    const canary = await cliInProcess(["advance", "--release", releaseId, "--to", "canary", "--confirm", T_MAIN], constitution);
    expect(canary.code, `${canary.out}\n${canary.err}`).toBe(0);
    expect(canary.out).toContain("står nå i trinn canary");
    const full = await cliInProcess(["advance", "--release", releaseId, "--to", "full", "--confirm", T_MAIN], constitution);
    // Kun et klokkeslettskifte midt i testen åpner et nytt timevindu; ellers er timebudsjettet brukt opp av canary-trinnet.
    if (new Date().getUTCHours() === hour) {
      expect(full.code, full.out).toBe(3);
      expect(full.out).toContain("deploy_hour_budget_exhausted");
    }
    expect((await verifyReleaseChain(runtime)).ok).toBe(true);
  }, 120_000);
});

describe("ekte main.ts: Evolusjon-senteret (kun lesing)", () => {
  it("flagg PÅ: EV-8-seksjonen viser utgivelsen, trinnet, budsjettet, LKG, kjeden og endringsfrysen; ingen knapper, ingen skriving", async () => {
    const api = await startApi("on");
    expect(api.log(), api.log().slice(-2000)).toContain("jarvis-api listening");
    const before = await counts();
    const { sections, actions } = await evolutionReport(api);
    const releases = sections.find((s) => s.id === "releases");
    expect(releases, JSON.stringify(sections.map((s) => s.id))).toBeDefined();
    const item = (id: string): Item => releases!.items.find((i) => i.id === id)!;
    expect(item("freeze").facts).toMatchObject({ frozen: true });
    expect(String(item("freeze").facts!["reasons"])).toContain("constitution_unverified");
    // Senterets signaler er prosessens egne lesninger: uten målte tjenestemål i databasen er observerbarheten ikke målt.
    expect(String(item("freeze").facts!["reasons"]).split(",")).toContain("observability_missing");
    expect(item("budget").facts).toMatchObject({ deploys_today: 1, deploys_this_hour: expect.any(Number) });
    expect(item("budget").status).toBe("WARN");
    expect(item("lkg").facts).toMatchObject({ lkg: SHA_BASE.slice(0, 12) });
    expect(item("release_chain").status).toBe("OK");
    expect(item(`release:${releaseId}`).facts).toMatchObject({ stage: expect.stringMatching(/^(canary|full)$/), change_class: "E0", kind: "config", eval_bound: true });
    expect(actions).toEqual([]); // ingen knapper i senteret (godkjenningsflagget er av i denne prosessen)
    expect(releases!.summary_no).toContain("Kun lesing");
    expect(await counts()).toEqual(before);
  }, 300_000);

  it("flagg AV: ingen utgivelsesseksjon - resten av senteret har nøyaktig de samme seksjonene og elementene", async () => {
    const shape = (sections: readonly Section[]): string[] => sections.flatMap((s) => [s.id, ...s.items.map((i) => `${s.id}/${i.id}`)]);
    const on = await evolutionSections(await startApi("on"));
    const off = await evolutionSections(await startApi(undefined));
    expect(shape(off)).toEqual(shape(on.filter((s) => s.id !== "releases")));
    expect(off.map((s) => s.id)).not.toContain("releases");
    expect(JSON.stringify(off)).not.toMatch(/Utgivelser \(EV-8\)|release_chain|release_runs|"release:/);
  }, 400_000);

  it("ugyldig flagg: api-prosessen nekter å starte med en fast kode", async () => {
    const api = await startApi("true");
    expect(api.exited(), api.log().slice(-1500)).toBe(1);
    expect(api.log()).toContain("release_plane_flag_invalid_refusing_to_start");
  }, 300_000);
});

describe("ekte kill switch: både CLI-prosessen og senteret leser den fra databasen", () => {
  const control = (): KillSwitch => new KillSwitch(runtime, { owner_person_id: P_OWNER });

  it("status og `advance` fra den ekte CLI-prosessen sier `kill_switch_active` (avslaget står i kjeden); senteret kan ikke leses mens den er på (så det viser aldri «ingen frys»)", async () => {
    const before = await cliProcess(["status"], "on");
    expect(before.out).not.toContain("kill_switch_active");
    await control().activateDurable("ev8f", P_OWNER);
    try {
      const status = await cliProcess(["status"], "on");
      expect(status.code, status.err).toBe(0);
      expect(status.out).toMatch(/endringsfrys: PÅ \([^)]*kill_switch_active/);
      const events = await rows("release_events");
      const refused = await cliProcess(["advance", "--release", releaseId, "--to", "full", "--confirm", T_MAIN], "on");
      expect(refused.code, refused.err).toBe(3);
      expect(refused.out).toContain("freeze:kill_switch_active");
      expect(await rows("release_events")).toBe(events + 1);

      // Senterruten er selv et verktøykall gjennom Policy Gateway, og kill switchen nekter ALLE: senteret svarer med avslaget (samme årsakskode) i stedet for en rapport.
      const api = await startApi("on");
      const token = await ownerToken(api.url);
      const center = await post(api.url, "/control/center", { grant_token: token, center: "evolution" });
      expect(center.status, JSON.stringify(center.body).slice(0, 400)).toBe(403);
      expect(center.body).toMatchObject({ error: "tool_denied", reason: "kill_switch_active" });
    } finally {
      await control().deactivateDurable(P_OWNER);
    }
  }, 300_000);
});
