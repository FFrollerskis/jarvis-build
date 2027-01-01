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
import { canonicalizeManifest, publicKeyFingerprint } from "@jarvis/self-modification";
import { draftManifest } from "../../../modules/self-modification/test/ev0-draft-fixture.ts";
import { successTaskReaderFromEnv } from "../src/outcome-ledger-wiring.ts";
import { runReleaseCli, type ReleaseCliContext } from "../src/release-cli.ts";
import { seedOwner } from "../src/seed.ts";
import { createConfiguredSloReportProvider } from "../src/slo-source.ts";
import { setObservationSelect } from "./support/wpev11-db.ts";
import { BUCKET, insertBeatBucket, insertCost, insertTool, replica } from "./support/wpev2-seed.ts";

/**
 * WP-EV8 del a / WP-EV2: eierens utgivelses-CLI (den EKTE prosessen `release-main.ts`) fryser på de SAMME tjenestemålene som api-et og Evolusjon-senteret (`main.ts` som egen prosess), mot ekte Postgres
 * (alle migrasjoner, runtime-rolle uten RLS-omgåelse):
 *  - brudd på et utvidet mål (hjerteslag, integrasjon): `advance` avslås med `freeze:slo_breached` med `JARVIS_EV_SLO_EXTENDED=on`, og ikke med flagget av for de samme dataene;
 *  - bare utvidede mål målt (alle innfridd): fortsatt `observability_missing` (et nytt flagg løser aldri en frys);
 *  - en lesing som feiler (kolonne- eller tabellrettighet fjernet, også en grunnserie): aldri «ingen brudd og observerbar», heller ikke i verdikretsløpet (`/value/query`); med flagget av gjøres ingen utvidede lesninger og svaret er som før;
 *  - CLI-en og senteret (utgivelsesdelen) gir nøyaktig de samme frysårsakene for de samme dataene, og porten «Endringsgrenser og frys» sier ikke «observerbar» når den utvidede rapporten ikke gjør det;
 *  - med signert TESTkonstitusjon og samme SLO-komponering som `release-main.ts`: trinnet går med flagget av og avslås KUN av frysen med flagget på.
 * Ingen nettverkskall utenfor loopback, ingen docker eller utrulling; ingen verdi her ligner en hemmelighet (alt settes sammen ved kjøring).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_ev8s_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const T = "tenant-ev8s-main";
const PERSON = "person-ev8s-owner";
const SHA_BASE = "c".repeat(40);
const SHA_CANDIDATE = "d".repeat(40);
const MANIFEST_JSON = JSON.stringify({ images: { api: `sha256:${"1".repeat(64)}`, worker: `sha256:${"2".repeat(64)}` }, config_hash: "3".repeat(64), migration_head: "288_release_plane.sql" });
const DB_NAME = "jarvis_ev8s_main";
const DAY_MS = 86_400_000;

/** Flaggene api-et og CLI-en får likt: alt på, eller ingen av de tre. */
const EXTENDED_ON = { JARVIS_EV_SLO_EXTENDED: "on", JARVIS_WORKER_REGISTRY: "on", JARVIS_EV_OUTCOME_LEDGER: "on" } as const;
const EXTENDED_OFF = {} as const;
type Flags = Readonly<Record<string, string>>;

let stopPg: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let runtime: pg.Pool;
let pgPort = 0;
let releaseId = "";
const children: ChildProcess[] = [];
const device = { id: "dev-ev8s-owner", keys: generateKeyPairSync("ed25519") };

const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();

const baseEnv = (flags: Flags): NodeJS.ProcessEnv => ({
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
  JARVIS_TENANT_ID: T,
  JARVIS_OWNER_PERSON_ID: PERSON,
  JARVIS_OWNER_NAME: "Owner",
  JARVIS_EV_RELEASE_PLANE: "on",
  ...flags
});

interface CliRun { code: number | null; out: string; err: string }
/** Eierens CLI som egen prosess, slik `ops/nas/release.sh` kjører den i `migrate`-containeren. */
async function cli(argv: readonly string[], flags: Flags, stdin?: string): Promise<CliRun> {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "release-main.ts"), ...argv], { env: baseEnv(flags), cwd: await mkdtemp(join(tmpdir(), "jarvis-ev8s-")), stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr.on("data", (b: Buffer) => (err += b.toString()));
  child.stdin.end(stdin ?? "");
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, out, err };
}

/** Frysårsakene CLI-ens `status` viser (samme signaler som `advance` bruker), og det prosessen skrev til stderr. */
async function cliFreeze(flags: Flags): Promise<{ reasons: string[]; err: string }> {
  const run = await cli(["status"], flags);
  expect(run.code, run.err).toBe(0);
  const line = /endringsfrys: PÅ \(([^)]*)\)/.exec(run.out);
  if (!line) expect(run.out).toContain("endringsfrys: av");
  return { reasons: line ? line[1]!.split(", ") : [], err: run.err };
}

/** `advance` fra den ekte prosessen: avslagsårsakene. */
async function cliAdvance(flags: Flags): Promise<{ code: number | null; reasons: string[] }> {
  const run = await cli(["advance", "--release", releaseId, "--to", "staging", "--confirm", T], flags);
  const line = /er AVSLÅTT: ([^\n]*)/.exec(run.out);
  expect(line, `${run.out}\n${run.err}`).not.toBeNull();
  return { code: run.code, reasons: line![1]!.split(", ") };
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

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

async function post(url: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => ({ unparsed: true }))) as Record<string, unknown> };
}

interface CenterView {
  /** Frysårsakene i EV-8-seksjonen (utgivelser). */
  reasons: string[];
  /** Sammendraget til porten «Endringsgrenser og frys» (evolusjonsrapporten): sier «tjenestemål (SLO)» når observerbarheten ikke kan utelukke en frys. */
  boundaries: string;
  /** Verdikretsløpets beredskapskrav «Change freeze er av» (`/value/query`, verdirapporten) er oppfylt. */
  value_freeze_off: boolean;
}

/** Evolusjon-senteret fra `main.ts` som egen prosess (ekte HTTP og enhetsbevis), med de samme flaggene som CLI-en. */
async function centerView(flags: Flags): Promise<CenterView> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...baseEnv(flags), JARVIS_CONTROL_CENTER_EVOLUTION: "on", JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_VOICE_GATEWAY_HOSTS: "voice.ev8s.example:3020", JARVIS_API_PORT: port };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-ev8s-api-")), stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  child.stdout?.on("data", (b: Buffer) => (log += b.toString()));
  child.stderr?.on("data", (b: Buffer) => (log += b.toString()));
  try {
    const url = `http://127.0.0.1:${port}`;
    const started = Date.now();
    while (!log.includes("jarvis-api listening") && child.exitCode === null && Date.now() - started < 200_000) await new Promise((r) => setTimeout(r, 250));
    expect(log, log.slice(-2000)).toContain("jarvis-api listening");
    const issued = await post(url, "/devices/challenge", { device_id: device.id, purpose: "session" });
    const challenge = issued.body["challenge"] as string;
    const device_proof = { challenge, signature: signDeviceProof(device.keys.privateKey, { purpose: "session", challenge }) };
    const reply = await post(url, "/session/authorize", { channel: "web", person_id: PERSON, tenant_id: T, device_id: device.id, memory_space: "personal", device_proof });
    const grant_token = (reply.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
    const res = await post(url, "/control/center", { grant_token, center: "evolution" });
    expect(res.status, JSON.stringify(res.body).slice(0, 600)).toBe(200);
    const report = (res.body["data"] as { report: { sections: Array<{ id: string; items: Array<{ id: string; detail_no?: string; facts?: Record<string, unknown> }> }> } }).report;
    const item = (section: string, id: string) => report.sections.find((s) => s.id === section)?.items.find((i) => i.id === id);
    const facts = item("releases", "freeze")?.facts;
    expect(facts, JSON.stringify(report.sections.map((s) => s.id))).toBeDefined();
    const reasons = String(facts!["reasons"]);
    const boundaries = item("ports", "port:ev0_ev8")?.detail_no ?? "";
    expect(boundaries, JSON.stringify(report.sections.map((s) => s.id))).not.toBe("");
    const value = await post(url, "/value/query", { grant_token });
    const builder = (value.body["data"] as { builder_loop?: { requirements?: Array<{ id: string; met: boolean }> } } | undefined)?.builder_loop;
    const freezeOff = builder?.requirements?.find((q) => q.id === "change_freeze_off");
    expect(freezeOff, JSON.stringify(value.body).slice(0, 600)).toBeDefined();
    return { reasons: reasons === "" ? [] : reasons.split(","), boundaries, value_freeze_off: freezeOff!.met };
  } finally {
    await stop(child);
  }
}

interface World {
  /** Friske chat-kall (grunnmålene er målt og innfridd). */
  base: boolean;
  /** Hjerteslag: begge roller friske, worker-rollen mangler de 40 siste bøttene (86 %), eller ingen. */
  workers: "healthy" | "gap" | "none";
  /** Skrivehandlinger to døgn gamle (utenfor verktøymålets døgn, innenfor integrasjonsmålets uke). */
  integration: "ok" | "failed" | "none";
}

/** Bytter ut kildene til tjenestemålene for tenanten (tidspunkter relativt til nå: prosessene bruker den ekte klokka). */
async function seed(world: World): Promise<void> {
  const now = Date.now();
  const current = Math.floor(now / BUCKET) * BUCKET;
  await replica(admin, async (c) => {
    // `tasks` tømmes også: api-prosessene i testen kan ha startet egne jobber, og de skal ikke gjøre `jobs_success` målt.
    for (const table of ["cost_events", "tool_executions", "tasks", "worker_measurements", "worker_registry"]) await c.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]);
    if (world.base) for (let i = 1; i <= 12; i++) await insertCost(c, { tenant: T, at: new Date(now - i * 600_000).toISOString(), purpose: "CHAT", latency_ms: 1000, ttft_ms: 500 });
    if (world.workers !== "none") {
      for (const role of ["api", "worker"]) {
        // En bøtte to døgn gammel gjør at målingen dekker hele vinduet; bøttene framover teller først når de er fullført (testen kan krysse en 5-minutters grense).
        await insertBeatBucket(c, T, role, current - 2 * DAY_MS);
        for (let i = -12; i <= 290; i++) if (!(world.workers === "gap" && role === "worker" && i <= 40)) await insertBeatBucket(c, T, role, current - i * BUCKET);
      }
    }
    if (world.integration !== "none") {
      for (let i = 0; i < 6; i++) await insertTool(c, { tenant: T, tool_id: "github", status: world.integration === "ok" ? "succeeded" : "failed", at: new Date(now - 2 * DAY_MS - i * 60_000).toISOString(), key: `ev8s-${randomBytes(6).toString("hex")}` });
    }
  });
}

/** En signert konstitusjon i en egen katalog (testnøkkel generert her). */
async function signedConstitution(): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-ev8s-const-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = draftManifest();
  await writeFile(join(dir, "constitution.v1.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "constitution.v1.sig"), sign(null, Buffer.from(canonicalizeManifest(manifest), "utf8"), privateKey).toString("base64"));
  await writeFile(join(dir, "constitution.pub.pem"), pemOf(publicKey));
  return { dir, env: { JARVIS_CONSTITUTION_PUBKEY_SHA256: publicKeyFingerprint(publicKey) } };
}

/** Et bedømt eval-bevis: to fullførte kjøringer og en sammenligning med dom `pass`, kandidaten bundet til commiten. */
async function seedPassingComparison(gitSha: string): Promise<string> {
  const digest = "9".repeat(64);
  await admin.query(
    `INSERT INTO eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version, members, suite_digest, change_kind, changed_task_key, weakenings, weakening_approved, actor_person_id, session_id, source)
     VALUES ($1, 'business', 'golden', 1, '[]'::jsonb, $2, 'task_added', 't1', '[]'::jsonb, false, $3, 's-ev8s', 'owner_tool')`,
    [T, digest, PERSON]
  );
  const run = async (requestId: string): Promise<string> => {
    const runId = `evr_${randomBytes(16).toString("hex")}`;
    await admin.query(
      `INSERT INTO eval_runs (tenant_id, memory_space_id, run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, members, status, actor_person_id, session_id, source)
       VALUES ($1, 'business', $2, $3, 'golden', 1, $4, 'model', 'local_llm', 'modell', 'local', false, 16, '[]'::jsonb, 'completed', $5, 's-ev8s', 'owner_tool')`,
      [T, runId, requestId, digest, PERSON]
    );
    return runId;
  };
  const current = await run("baseline-run-ev8s");
  const candidate = await run(`rel:${gitSha}:slo`);
  const comparisonId = `evc_${randomBytes(16).toString("hex")}`;
  await admin.query(
    `INSERT INTO eval_comparisons (tenant_id, memory_space_id, comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, choices, conclusion, summary, judged_by, judged_at, actor_person_id, session_id, source)
     VALUES ($1, 'business', $2, $3, $4, 'external', $5, '[{"task_key":"t1"}]'::jsonb, '[]'::jsonb, 'pass', '{"candidate_metrics":{"quality":0.95}}'::jsonb, $6, now(), $6, 's-ev8s', 'owner_tool')`,
    [T, comparisonId, current, candidate, "0".repeat(32), PERSON]
  );
  return comparisonId;
}

/** CLI-logikken i prosessen, med SLO-rapporten komponert nøyaktig som i `release-main.ts` (samme to funksjoner, samme miljø). */
async function cliInProcess(argv: readonly string[], flags: Flags, constitution: { dir: string; env: Record<string, string> }): Promise<{ code: number; out: string; err: string }> {
  const env = { JARVIS_EV_RELEASE_PLANE: "on", ...constitution.env, ...flags };
  const out: string[] = [];
  const err: string[] = [];
  const ctx: ReleaseCliContext = {
    owner: { owner_person_id: PERSON, tenant_id: T }, pool: runtime, adminPool: () => admin, env, configDir: constitution.dir,
    slo: createConfiguredSloReportProvider(runtime, T, env, successTaskReaderFromEnv(runtime, env)),
    killSwitchActive: async () => false, io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    readFile: () => { throw new Error("no files in this test"); }, readStdin: async () => MANIFEST_JSON
  };
  const code = await runReleaseCli(argv, ctx);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev8s-"));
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
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','Main','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Owner') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}','${T}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-ev8s-a','${T}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: T, owner_person_id: PERSON, owner_display_name: "Owner" });
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
    [device.id, T, PERSON, pemOf(device.keys.publicKey)]
  );
  runtime = createPool({ host: "127.0.0.1", port: pgPort, database: DB_NAME, user: RT_USER, password: RT_PW });

  // Grunnlinjen (last-known-good) og en kandidat i shadow, registrert med den ekte CLI-prosessen.
  const baseline = await cli(["record", "manifest", "--sha", SHA_BASE, "--health", "healthy", "--lkg", "--manifest-stdin", "--confirm", T], EXTENDED_OFF, MANIFEST_JSON);
  expect(baseline.code, baseline.err).toBe(0);
  const planned = await cli(["plan", "--sha", SHA_CANDIDATE, "--class", "E0", "--kind", "config", "--confirm", T], EXTENDED_OFF);
  expect(planned.code, planned.err).toBe(0);
  releaseId = /registrert utgivelse ([0-9a-f-]{36}) i trinn shadow/.exec(planned.out)?.[1] ?? "";
  expect(releaseId, planned.out).not.toBe("");
}, 600_000);

afterAll(async () => {
  for (const child of children) await stop(child);
  await runtime?.end();
  await admin?.end();
  await stopPg?.();
}, 120_000);

describe("brudd på et utvidet mål fryser utgivelsen også i CLI-en", () => {
  it("hjerteslag-brudd (worker 86 %): `advance` avslås med `freeze:slo_breached` med flagget på; med flagget av er frysen uendret (kun konstitusjonen); senteret sier det samme som CLI-en i begge", async () => {
    await seed({ base: true, workers: "gap", integration: "none" });
    const on = await cliFreeze(EXTENDED_ON);
    const off = await cliFreeze(EXTENDED_OFF);
    expect(on.reasons).toEqual(["slo_breached", "constitution_unverified"]);
    expect(off.reasons).toEqual(["constitution_unverified"]);

    const before = Number((await admin.query("SELECT count(*) AS n FROM release_events")).rows[0]!["n"]);
    const refused = await cliAdvance(EXTENDED_ON);
    expect(refused.code).toBe(3);
    expect(refused.reasons).toContain("freeze:slo_breached");
    expect(refused.reasons).not.toContain("freeze:observability_missing");
    expect(Number((await admin.query("SELECT count(*) AS n FROM release_events")).rows[0]!["n"])).toBe(before + 1);
    const unchanged = await cliAdvance(EXTENDED_OFF);
    expect(unchanged.reasons.filter((r) => r.startsWith("freeze:"))).toEqual(["freeze:constitution_unverified"]);
    expect((await admin.query("SELECT stage FROM release_runs WHERE release_id = $1", [releaseId])).rows[0]!["stage"]).toBe("shadow");

    const centerOn = await centerView(EXTENDED_ON);
    expect(centerOn.reasons).toEqual(on.reasons);
    // Grunnmålene er målt: porten «Endringsgrenser og frys» har ikke manglende observerbarhet (bruddet vises der gjennom `slo_breached`).
    expect(centerOn.boundaries).not.toContain("tjenestemål (SLO)");
    expect((await centerView(EXTENDED_OFF)).reasons).toEqual(off.reasons);
  }, 600_000);

  it("hjerteslag-porten følger worker-registerets flagg (samme som api-et), mens et integrasjonsbrudd teller også uten registeret", async () => {
    await seed({ base: true, workers: "gap", integration: "none" });
    const withoutRegistry = await cliFreeze({ JARVIS_EV_SLO_EXTENDED: "on" });
    expect(withoutRegistry.reasons).toEqual(["constitution_unverified"]);
    await seed({ base: true, workers: "none", integration: "failed" });
    const integration = await cliFreeze({ JARVIS_EV_SLO_EXTENDED: "on" });
    expect(integration.reasons).toEqual(["slo_breached", "constitution_unverified"]);
    expect((await cliFreeze(EXTENDED_OFF)).reasons).toEqual(["constitution_unverified"]);
  }, 300_000);
});

describe("utvidede mål teller aldri alene som observerbarhet", () => {
  it("bare utvidede mål er målt (alle innfridd): fortsatt `observability_missing`, i CLI-en, i senterets utgivelsesdel og i porten «Endringsgrenser og frys»", async () => {
    await seed({ base: false, workers: "healthy", integration: "ok" });
    const on = await cliFreeze(EXTENDED_ON);
    expect(on.reasons).toEqual(["observability_missing", "constitution_unverified"]);
    expect((await cliFreeze(EXTENDED_OFF)).reasons).toEqual(on.reasons);
    const center = await centerView(EXTENDED_ON);
    expect(center.reasons).toEqual(on.reasons);
    expect(center.boundaries).toContain("tjenestemål (SLO)");
    expect(center.value_freeze_off).toBe(false);
    // Med flagget av er porten uendret: grunnrapporten teller som før som observerbarhet der (rapporten kunne leses), en eldre forskjell fra utgivelsesporten som ikke rettes her.
    expect((await centerView(EXTENDED_OFF)).boundaries).not.toContain("tjenestemål (SLO)");
  }, 600_000);
});

describe("en lesing som feiler gir aldri «ingen brudd og observerbar»", () => {
  const FROZEN = ["observability_missing", "constitution_unverified"];
  const CLEAR = ["constitution_unverified"];

  it("kontrollen: med alt friskt og lesbart er det ingen signalbasert frys, heller ikke i verdikretsløpet", async () => {
    await seed({ base: true, workers: "healthy", integration: "ok" });
    const on = await cliFreeze(EXTENDED_ON);
    expect(on.reasons).toEqual(CLEAR);
    expect(on.err).not.toContain("ev2_slo_read_failed");
    expect((await centerView(EXTENDED_ON)).value_freeze_off).toBe(true);
  }, 300_000);

  it("en grunnserie nektet (`tasks`): med flagget på fryser CLI-en, senteret og verdikretsløpet; med flagget av er alle tre som før", async () => {
    await seed({ base: true, workers: "healthy", integration: "ok" });
    await admin.query("REVOKE SELECT ON tasks FROM jarvis_app");
    try {
      const on = await cliFreeze(EXTENDED_ON);
      expect(on.reasons).toEqual(FROZEN);
      expect(on.err).toContain('"msg":"ev2_slo_read_failed","part":"series:jobs"');
      const center = await centerView(EXTENDED_ON);
      expect(center.reasons).toEqual(on.reasons);
      expect(center.boundaries).toContain("tjenestemål (SLO)");
      expect(center.value_freeze_off).toBe(false);
      const off = await cliFreeze(EXTENDED_OFF);
      expect(off.reasons).toEqual(CLEAR);
      const centerOff = await centerView(EXTENDED_OFF);
      expect(centerOff.reasons).toEqual(off.reasons);
      expect(centerOff.value_freeze_off).toBe(true);
    } finally {
      await admin.query("GRANT SELECT ON tasks TO jarvis_app");
    }
  }, 600_000);

  it("hjerteslag-tabellen nektet: frys med flagget på (kun delen og feilklassen logges); med flagget av gjøres ingen utvidede lesninger", async () => {
    await seed({ base: true, workers: "healthy", integration: "ok" });
    await admin.query("REVOKE SELECT ON worker_measurements FROM jarvis_app");
    try {
      const on = await cliFreeze(EXTENDED_ON);
      expect(on.reasons).toEqual(FROZEN);
      expect(on.err).toContain('"msg":"ev2_slo_read_failed","part":"series:workers"');
      expect(on.err).not.toContain("permission denied");
      expect((await centerView(EXTENDED_ON)).value_freeze_off).toBe(false);
      const off = await cliFreeze(EXTENDED_OFF);
      expect(off.reasons).toEqual(CLEAR);
      expect(off.err).not.toContain("ev2_slo_read_failed");
    } finally {
      await admin.query("GRANT SELECT ON worker_measurements TO jarvis_app");
    }
  }, 300_000);

  it("integrasjonslesingen nektet (kolonnene for verktøy-id og handling), mens verktøymålet fortsatt leses: frys", async () => {
    await seed({ base: true, workers: "healthy", integration: "ok" });
    await admin.query("REVOKE SELECT ON tool_executions FROM jarvis_app");
    await admin.query("GRANT SELECT (tenant_id, status, executed_at) ON tool_executions TO jarvis_app");
    try {
      const on = await cliFreeze(EXTENDED_ON);
      expect(on.reasons).toEqual(FROZEN);
      expect(on.err).toContain('"part":"integration"');
      expect(on.err).not.toContain('"part":"series:tools"');
      const center = await centerView(EXTENDED_ON);
      expect(center.reasons).toEqual(on.reasons);
      expect(center.boundaries).toContain("tjenestemål (SLO)");
    } finally {
      await admin.query("REVOKE SELECT (tenant_id, status, executed_at) ON tool_executions FROM jarvis_app");
      await admin.query("GRANT SELECT ON tool_executions TO jarvis_app");
    }
  }, 300_000);

  it("utfallsporten leses som i api-et (kun med utfallslageret på); den påvirker aldri frysen", async () => {
    await seed({ base: true, workers: "healthy", integration: "ok" });
    await setObservationSelect(admin, false);
    try {
      const on = await cliFreeze(EXTENDED_ON);
      expect(on.reasons).toEqual(CLEAR);
      expect(on.err).toContain('"msg":"ev2_slo_read_failed","part":"outcomes"');
      const without = await cliFreeze({ JARVIS_EV_SLO_EXTENDED: "on", JARVIS_WORKER_REGISTRY: "on" });
      expect(without.reasons).toEqual(CLEAR);
      expect(without.err).not.toContain("ev2_slo_read_failed");
    } finally {
      await setObservationSelect(admin, true);
    }
  }, 300_000);
});

describe("frysen er det eneste som stopper trinnet (signert testkonstitusjon, samme SLO-komponering som release-main.ts)", () => {
  it("utvidet brudd: avslått kun med `freeze:slo_breached` med flagget på; med flagget av går trinnet", async () => {
    await seed({ base: true, workers: "gap", integration: "none" });
    const constitution = await signedConstitution();
    const comparison = await seedPassingComparison(SHA_CANDIDATE);
    const argv = ["advance", "--release", releaseId, "--to", "staging", "--eval", comparison, "--confirm", T];
    const refused = await cliInProcess(argv, EXTENDED_ON, constitution);
    expect(refused.code, `${refused.out}\n${refused.err}`).toBe(3);
    expect(/er AVSLÅTT: ([^\n]*)/.exec(refused.out)?.[1]?.split(", ")).toEqual(["freeze:slo_breached"]);
    const allowed = await cliInProcess(argv, EXTENDED_OFF, constitution);
    expect(allowed.code, `${allowed.out}\n${allowed.err}`).toBe(0);
    expect(allowed.out).toContain("står nå i trinn staging");
  }, 300_000);
});
