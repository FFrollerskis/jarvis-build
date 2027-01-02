import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SloReport } from "@jarvis/executive";
import { canonicalizeManifest, publicKeyFingerprint } from "@jarvis/self-modification";
import { actorFor, makeLab } from "../../../modules/eval-lab/test/support/harness.ts";
import { draftManifest } from "../../../modules/self-modification/test/ev0-draft-fixture.ts";
import { runReleaseCli, type ReleaseCliContext } from "../src/release-cli.ts";
import { collectReleaseSignals, loadReleaseConstitution, parseReleasePlaneFlag, readEvalFact, REPO_CONSTITUTION_DIR } from "../src/release-signals.ts";
import { createReleasePlaneView } from "../src/release-view.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-EV8 del a: de negative grenene rundt registeret - systemsignalene, konstitusjonen og eval-beviset (fail-closed), eierens CLI (bruksregler, tørrkjøring, skriving) og lesebildet. Mot ekte Postgres med
 * alle migrasjoner; lesing som app-rollen (RLS), skriving som admin. Flyten gjennom ekte prosesser ligger i `ev8-release-flow-db.test.ts`.
 */
let db: H0Db;
const T = "tenant-ev8c";
const OTHER = "tenant-ev8c-annen";
const P = "person-ev8c";
const SHA = "c".repeat(40);
const IMAGES = { api: `sha256:${"4".repeat(64)}` };
const MANIFEST = JSON.stringify({ images: IMAGES, config_hash: "5".repeat(64), migration_head: "288_release_plane.sql" });

beforeAll(async () => {
  db = await startH0Db("ev8c");
  await seedTenants(db.adminPool, [{ tenant_id: T, person_id: P }, { tenant_id: OTHER, person_id: "person-ev8c-b" }]);
}, 420_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const slo = (...statuses: string[]): (() => Promise<SloReport>) => async () => ({ slos: statuses.map((status, i) => ({ id: `s${i}`, status })) }) as unknown as SloReport;
const noKill = async (): Promise<boolean> => false;
const broken = { connect: async () => { throw new Error("nede"); }, query: async () => { throw new Error("nede"); } } as unknown as pg.Pool;

async function signedConstitution(over: (manifest: Record<string, unknown>) => void = () => undefined): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-ev8c-const-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = draftManifest();
  over(manifest);
  await writeFile(join(dir, "constitution.v1.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "constitution.v1.sig"), sign(null, Buffer.from(canonicalizeManifest(manifest), "utf8"), privateKey).toString("base64"));
  await writeFile(join(dir, "constitution.pub.pem"), publicKey.export({ type: "spki", format: "pem" }).toString());
  return { dir, env: { JARVIS_CONSTITUTION_PUBKEY_SHA256: publicKeyFingerprint(publicKey) } };
}

describe("flagget", () => {
  it("nøyaktig `on` er på; usatt, tom eller `off` er av; alt annet er ugyldig (aldri en stille av eller på)", () => {
    expect([parseReleasePlaneFlag(undefined), parseReleasePlaneFlag(""), parseReleasePlaneFlag("off"), parseReleasePlaneFlag("on")]).toEqual(["off", "off", "off", "on"]);
    for (const value of ["ON", "On", " on", "on ", "OFF", "Off", " off", "off ", "true", "false", "1", "0", "yes", "no"]) expect(parseReleasePlaneFlag(value), value).toBe("invalid");
  });
});

describe("systemsignalene (ukjent = frys)", () => {
  const signals = (over: Partial<Parameters<typeof collectReleaseSignals>[0]> = {}) => collectReleaseSignals({ pool: db.appPool, tenantId: T, slo: slo("OK"), killSwitchActive: noKill, ...over });
  beforeEach(async () => {
    await db.adminPool.query("DELETE FROM incidents");
  });
  it("friske kilder: ingen hendelse, observerbarhet OK, ingen brudd og kill switch av", async () => {
    expect(await signals()).toEqual({ incident_open: false, observability_ok: true, slo_breaches: 0, kill_switch_active: false });
  });
  it("observerbarhet krever minst ett MÅLT tjenestemål (OK eller BREACH); alt UNKNOWN eller en kilde som feiler er ikke observerbarhet, og brudd telles", async () => {
    expect(await signals({ slo: slo("UNKNOWN", "UNKNOWN") })).toMatchObject({ observability_ok: false, slo_breaches: 0 });
    expect(await signals({ slo: slo() })).toMatchObject({ observability_ok: false });
    expect(await signals({ slo: async () => { throw new Error("slo nede"); } })).toMatchObject({ observability_ok: false });
    expect(await signals({ slo: slo("BREACH", "OK", "BREACH") })).toMatchObject({ observability_ok: true, slo_breaches: 2 });
  });
  it("kill switch: på, feil eller ikke en boolean er aldri «av»", async () => {
    expect(await signals({ killSwitchActive: async () => true })).toMatchObject({ kill_switch_active: true });
    expect(await signals({ killSwitchActive: async () => { throw new Error("nede"); } })).toMatchObject({ kill_switch_active: null });
    expect(await signals({ killSwitchActive: async () => "ja" as unknown as boolean })).toMatchObject({ kill_switch_active: null });
  });
  it("en åpen hendelse gir frys, en løst gjør det ikke, og en uleselig hendelseskilde er ukjent (aldri null hendelser)", async () => {
    await db.adminPool.query("INSERT INTO incidents (incident_id, tenant_id, memory_space_id, title, status) VALUES ('inc-ev8c-1', $1, 'business', 't', 'resolved')", [T]);
    expect(await signals()).toMatchObject({ incident_open: false });
    await db.adminPool.query("INSERT INTO incidents (incident_id, tenant_id, memory_space_id, title, status) VALUES ('inc-ev8c-2', $1, 'business', 't', 'diagnosing')", [T]);
    expect(await signals()).toMatchObject({ incident_open: true });
    expect(await signals({ pool: broken })).toMatchObject({ incident_open: null });
  });
});

describe("konstitusjonen (uverifiserbar = frys, aldri standardverdier)", () => {
  it("repoets utkast er usignert; en signert testkonstitusjon gir nøyaktig sine grenser; endring, feil nøkkel og for lav versjon avvises", async () => {
    expect(await loadReleaseConstitution({}, REPO_CONSTITUTION_DIR)).toMatchObject({ verified: false });
    const signed = await signedConstitution();
    expect(await loadReleaseConstitution(signed.env, signed.dir)).toMatchObject({ verified: true, version: 2, caps: { max_deploys_per_day: 3, max_deploys_per_hour: 1, max_auto_merges_per_day: 5 } });
    expect(await loadReleaseConstitution({}, signed.dir)).toEqual({ verified: false, code: "constitution_key_not_pinned" });
    expect(await loadReleaseConstitution({ JARVIS_CONSTITUTION_PUBKEY_SHA256: "f".repeat(64) }, signed.dir)).toEqual({ verified: false, code: "constitution_key_mismatch" });
    expect(await loadReleaseConstitution({ ...signed.env, JARVIS_CONSTITUTION_MIN_VERSION: "3" }, signed.dir)).toMatchObject({ verified: false });
    expect(await loadReleaseConstitution({ ...signed.env, JARVIS_CONSTITUTION_MIN_VERSION: "ikke-et-tall" }, signed.dir)).toEqual({ verified: false, code: "constitution_min_version_invalid" });
    await writeFile(join(signed.dir, "constitution.v1.json"), JSON.stringify({ ...draftManifest(), issued_by: "noen-andre" }));
    expect(await loadReleaseConstitution(signed.env, signed.dir)).toEqual({ verified: false, code: "constitution_signature_invalid" });
  });
});

interface Seed { conclusion?: string | null; currentStatus?: string; candidateStatus?: string; requestId?: string; tenant?: string; sha?: string; suite?: string; currentSuite?: string; quality?: unknown }
let seedSeq = 0;
/**
 * Seeder en bedømt sammenligning i rommet `project` (den ekte eval-laben lenger ned bruker `business`). Standard: gullstandardsuiten, bundet til `SHA`, dom `pass`, målt kvalitet 0,95.
 * `quality: null` = raden bærer ingen kvalitet.
 */
async function seedComparison(seed: Seed = {}): Promise<string> {
  const tenant = seed.tenant ?? T;
  const digest = "9".repeat(64);
  const seq = ++seedSeq;
  const candidateSuite = seed.suite ?? "golden";
  const currentSuite = seed.currentSuite ?? candidateSuite;
  for (const suite of new Set([candidateSuite, currentSuite])) {
    await db.adminPool.query(
      `INSERT INTO eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version, members, suite_digest, change_kind, changed_task_key, weakenings, weakening_approved, actor_person_id, session_id, source)
       VALUES ($1, 'project', $2, 1, '[]'::jsonb, $3, 'task_added', 't1', '[]'::jsonb, false, $4, 's-ev8c', 'owner_tool') ON CONFLICT DO NOTHING`,
      [tenant, suite, digest, P]
    );
  }
  const run = async (requestId: string, status: string, suite: string): Promise<string> => {
    const runId = `evr_${randomBytes(16).toString("hex")}`;
    await db.adminPool.query(
      `INSERT INTO eval_runs (tenant_id, memory_space_id, run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, members, status, actor_person_id, session_id, source)
       VALUES ($1, 'project', $2, $3, $4, 1, $5, 'model', 'local_llm', 'modell', 'local', false, 16, '[]'::jsonb, $6, $7, 's-ev8c', 'owner_tool')`,
      [tenant, runId, requestId, suite, digest, status, P]
    );
    return runId;
  };
  const current = await run(`base-${seq}-run`, seed.currentStatus ?? "completed", currentSuite);
  const candidate = await run(seed.requestId ?? `rel:${seed.sha ?? SHA}:${seq}`, seed.candidateStatus ?? "completed", candidateSuite);
  const comparisonId = `evc_${randomBytes(16).toString("hex")}`;
  const conclusion = seed.conclusion === undefined ? "pass" : seed.conclusion;
  const summary = conclusion === null ? null : JSON.stringify(seed.quality === null ? {} : { candidate_metrics: { quality: seed.quality ?? 0.95 } });
  await db.adminPool.query(
    `INSERT INTO eval_comparisons (tenant_id, memory_space_id, comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, choices, conclusion, summary, judged_by, judged_at, actor_person_id, session_id, source)
     VALUES ($1, 'project', $2, $3, $4, 'external', $5, '[{"task_key":"t1"}]'::jsonb, $6::jsonb, $7, $8::jsonb, $9, $10, $11, 's-ev8c', 'owner_tool')`,
    [tenant, comparisonId, current, candidate, "0".repeat(32), conclusion === null ? null : "[]", conclusion, summary, conclusion === null ? null : P, conclusion === null ? null : new Date(), P]
  );
  return comparisonId;
}

describe("eval-beviset: kun en bedømt `pass` med fullførte kjøringer, bundet til commiten", () => {
  const fact = (id: string | null, sha = SHA, pool: pg.Pool = db.appPool) => readEvalFact(pool, T, id, sha);
  it("godtar `rel:<sha>` og `rel:<sha>:…`", async () => {
    for (const requestId of [`rel:${SHA}`, `rel:${SHA}:nr-1`]) {
      const id = await seedComparison({ requestId });
      expect(await fact(id), requestId).toEqual({ ok: true, comparison_id: id });
    }
  });
  it("avviser alt annet med en lukket kode", async () => {
    expect(await fact(null)).toEqual({ ok: false, code: "eval_evidence_missing" });
    expect(await fact(`evc_${"f".repeat(32)}`)).toEqual({ ok: false, code: "eval_not_found" });
    // Egne commits: en regresjon eller sikkerhetsavvisning sperrer commiten for alle senere bevis (testen under).
    for (const [n, conclusion] of ["regression", "rejected_security", "needs_independent_evidence", "insufficient_data", null].entries()) {
      const sha = `${"e".repeat(39)}${n}`;
      expect(await fact(await seedComparison({ conclusion, sha }), sha), String(conclusion)).toEqual({ ok: false, code: "eval_not_passed" });
    }
    expect(await fact(await seedComparison({ currentStatus: "partial" }))).toEqual({ ok: false, code: "eval_run_incomplete" });
    expect(await fact(await seedComparison({ candidateStatus: "running" }))).toEqual({ ok: false, code: "eval_run_incomplete" });
    for (const requestId of [`rel:${"d".repeat(40)}`, `rel:${SHA}0`, `release:${SHA}`, `prefiks-rel:${SHA}`]) {
      expect(await fact(await seedComparison({ requestId })), requestId).toEqual({ ok: false, code: "eval_not_bound_to_candidate" });
    }
    const foreign = await seedComparison({ tenant: OTHER, requestId: `rel:${SHA}` });
    expect(await fact(foreign)).toEqual({ ok: false, code: "eval_not_found" });
    expect(await fact(foreign, SHA, broken)).toEqual({ ok: false, code: "eval_unreadable" });
  });
  it("kun gullstandardsuiten: en annen suite hos kandidaten eller hos sammenligningsgrunnlaget er ikke bevis", async () => {
    expect(await fact(await seedComparison({ suite: "egen-suite" }))).toEqual({ ok: false, code: "eval_not_gold_suite" });
    expect(await fact(await seedComparison({ currentSuite: "egen-suite" }))).toEqual({ ok: false, code: "eval_not_gold_suite" });
    expect(await fact(await seedComparison({ currentSuite: "golden", suite: "egen-suite" }))).toEqual({ ok: false, code: "eval_not_gold_suite" });
  });
  it("kvalitetsgulvet: uten målt kvalitet eller under 0,8 er `pass` ikke bevis; nøyaktig 0,8 holder", async () => {
    expect(await fact(await seedComparison({ quality: null }))).toEqual({ ok: false, code: "eval_quality_unmeasured" });
    expect(await fact(await seedComparison({ quality: "ikke-et-tall" }))).toEqual({ ok: false, code: "eval_quality_unmeasured" });
    expect(await fact(await seedComparison({ quality: 0.799 }))).toEqual({ ok: false, code: "eval_quality_below_floor" });
    expect(await fact(await seedComparison({ quality: 0 }))).toEqual({ ok: false, code: "eval_quality_below_floor" });
    const ok = await seedComparison({ quality: 0.8 });
    expect(await fact(ok)).toEqual({ ok: true, comparison_id: ok });
  });
  it("en bedømt regresjon eller sikkerhetsavvisning for SAMME commit (uansett suffiks) sperrer også en senere `pass`", async () => {
    for (const [n, conclusion] of ["regression", "rejected_security"].entries()) {
      const sha = `${"f".repeat(39)}${n}`;
      const good = await seedComparison({ sha });
      expect(await fact(good, sha), conclusion).toEqual({ ok: true, comparison_id: good });
      await seedComparison({ conclusion, requestId: n === 0 ? `rel:${sha}:forsok-1` : `rel:${sha}` });
      expect(await fact(good, sha), conclusion).toEqual({ ok: false, code: "eval_sha_has_failed_comparison" });
    }
    // Verken en annen commit (også med samme begynnelse), en ubedømt sammenligning eller «for lite data» sperrer.
    const sha = `${"f".repeat(39)}9`;
    const good = await seedComparison({ sha });
    await seedComparison({ conclusion: "regression", requestId: `rel:${sha}0` });
    await seedComparison({ conclusion: "regression", requestId: `prefiks-rel:${sha}` });
    await seedComparison({ conclusion: "insufficient_data", sha });
    await seedComparison({ conclusion: "needs_independent_evidence", sha });
    await seedComparison({ conclusion: null, sha });
    await seedComparison({ conclusion: "regression", sha, tenant: OTHER });
    expect(await fact(good, sha)).toEqual({ ok: true, comparison_id: good });
  });
});

interface CliResult { code: number; out: string; err: string; adminOpened: number }
async function cli(argv: readonly string[], over: Partial<ReleaseCliContext> = {}): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  let adminOpened = 0;
  const ctx: ReleaseCliContext = {
    owner: { owner_person_id: P, tenant_id: T }, pool: db.appPool, adminPool: () => { adminOpened += 1; return db.adminPool; },
    env: { JARVIS_EV_RELEASE_PLANE: "on" }, configDir: REPO_CONSTITUTION_DIR, slo: slo("OK"), killSwitchActive: noKill,
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    readFile: (path, max) => { if (path !== "/m.json") throw new Error("mangler"); if (MANIFEST.length > max) throw new Error("for stor"); return MANIFEST; },
    readStdin: async () => MANIFEST,
    ...over
  };
  const code = await runReleaseCli(argv, ctx);
  return { code, out: out.join("\n"), err: err.join("\n"), adminOpened };
}
const tables = ["release_runs", "release_events", "release_manifests"] as const;
const counts = async (): Promise<number[]> => Promise.all(tables.map(async (t) => Number((await db.adminPool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0]!["n"])));
async function wipe(): Promise<void> {
  for (const t of tables) await db.adminPool.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  for (const t of ["release_manifests", "release_events", "release_runs"]) await db.adminPool.query(`DELETE FROM ${t}`);
  for (const t of tables) await db.adminPool.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
  await db.adminPool.query("DELETE FROM incidents");
}
const plan = ["plan", "--sha", SHA, "--class", "E0", "--kind", "config"];
const manifestArgs = ["record", "manifest", "--sha", "b".repeat(40), "--health", "healthy", "--lkg"];
const planned = async (): Promise<string> => /registrert utgivelse ([0-9a-f-]{36})/.exec((await cli([...plan, "--confirm", T])).out)![1]!;

describe("eval-beviset fra den EKTE eval-laben (ikke seedede rader): runbookens steg 3 virker hele veien", () => {
  beforeEach(wipe);
  it("`run_suite` med request_id `rel:<sha>` og en blind dom `pass` fra eval-laben låser opp `advance` (samme rader, samme RLS som i drift)", async () => {
    const sha = "7".repeat(40); // egen commit: request_id er unik per tenant og rom, og de seedede radene over bruker SHA
    const { service } = makeLab(db);
    const actor = actorFor(T, "business", P);
    // Eval-laben gir `pass` først ved minst 20 sammenlignede oppgaver (`min_tasks`); færre gir `insufficient_data` og dermed ingen utgivelse (runbooken §3).
    for (let i = 0; i < 20; i += 1) await service.createTask(actor, { task_key: `oppgave-${i}`, category: "reasoning", prompt: `Oppgave ${i}: hva er ${i} pluss 1?`, checks: [{ kind: "contains", value: "svar" }] });
    const current = await service.runSuite(actor, { request_id: "base-run-ekte", provider: "local_llm" });
    const candidate = await service.runSuite(actor, { request_id: `rel:${sha}`, provider: "ollama" });
    const view = await service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: "external" });
    const verdict = await service.recordVerdict(actor, { comparison_id: view.comparison_id, choices: view.pairs.map((p) => ({ task_key: p.task_key, preferred: "tie" as const })) });
    expect(verdict).toMatchObject({ conclusion: "pass" });
    expect(await readEvalFact(db.appPool, T, view.comparison_id, sha)).toEqual({ ok: true, comparison_id: view.comparison_id });

    expect((await cli([...manifestArgs, "--manifest-stdin", "--confirm", T])).code).toBe(0);
    const id = /registrert utgivelse ([0-9a-f-]{36})/.exec((await cli(["plan", "--sha", sha, "--class", "E0", "--kind", "config", "--confirm", T])).out)![1]!;
    const signed = await signedConstitution();
    const advance = await cli(["advance", "--release", id, "--to", "staging", "--eval", view.comparison_id, "--confirm", T], { configDir: signed.dir, env: { JARVIS_EV_RELEASE_PLANE: "on", ...signed.env } });
    expect({ code: advance.code, out: advance.out }).toMatchObject({ code: 0 });
    expect((await db.adminPool.query("SELECT stage, eval_comparison_id FROM release_runs WHERE release_id = $1", [id])).rows[0]).toEqual({ stage: "staging", eval_comparison_id: view.comparison_id });
  });
});

describe("CLI: bruksregler (exit 2) - ingenting leses eller skrives", () => {
  beforeEach(wipe);
  it("ukjent kommando eller flagg, gjentatt flagg, manglende verdi, ekstra argument og manglende påkrevd flagg", async () => {
    for (const argv of [[], ["deploy"], ["record"], ["record", "noe"], ["status", "--x", "1"], ["status", "ekstra"], ["plan", "--sha", SHA], ["advance", "--release", "00000000-0000-4000-8000-000000000000", "--to", "staging", "--approval", "appr_1"], ["advance", "--release", "00000000-0000-4000-8000-000000000000"], ["advance", "--to", "staging"], ["record", "abandon"], ["record", "abandon", "--release", "00000000-0000-4000-8000-000000000000", "--reason", "owner_decision"], [...plan, "--kind", "code"], [...plan, "--confirm"], ["plan", "--sha", "--class", "E0", "--kind", "config"]]) {
      const r = await cli(argv, { pool: broken });
      expect({ code: r.code, out: r.out, admin: r.adminOpened }, argv.join(" ")).toEqual({ code: 2, out: "", admin: 0 });
    }
  });
  it("ugyldig form på verdier, og --confirm som ikke er nøyaktig tenant-id-en", async () => {
    const release = "00000000-0000-4000-8000-000000000000";
    const bad: string[][] = [
      ["plan", "--sha", SHA.slice(0, 12), "--class", "E0", "--kind", "config"], ["plan", "--sha", SHA.toUpperCase(), "--class", "E0", "--kind", "config"],
      ["plan", "--sha", SHA, "--class", "e0", "--kind", "config"], ["plan", "--sha", SHA, "--class", "E0", "--kind", "infra"],
      ["advance", "--release", "1", "--to", "staging"], ["advance", "--release", release, "--to", "staging", "--eval", "evc_1"], ["advance", "--release", release, "--to", "staging", "--review", "pr 12"],
      ["advance", "--release", release, "--to", "shadow"], ["advance", "--release", release, "--to", "prod"], ["record", "abandon", "--release", "1"],
      ["record", "manifest", "--sha", SHA, "--health", "healthy", "--manual-baseline", "--manifest-stdin"], ["record", "manifest", "--sha", SHA, "--release", release, "--health", "healthy", "--lkg", "--manual-baseline", "--manifest-stdin"],
      ["record", "deploy", "--release", release, "--stage", "shadow"], ["record", "rollback", "--release", release, "--reason", "fordi jeg sa det"],
      ["record", "manifest", "--sha", SHA, "--health", "ok", "--manifest-stdin"], ["record", "manifest", "--sha", SHA, "--health", "healthy"],
      [...manifestArgs, "--manifest-stdin", "--manifest-file", "/m.json"], [...plan, "--confirm", "tenant-annen"], [...plan, "--confirm", T.toUpperCase()], [...plan, "--confirm", T.slice(0, 6)], [...plan, "--confirm", `${T}-x`]
    ];
    for (const argv of bad) {
      const r = await cli(argv, { pool: broken });
      expect({ code: r.code, out: r.out, admin: r.adminOpened }, argv.join(" ")).toEqual({ code: 2, out: "", admin: 0 });
    }
    expect(await counts()).toEqual([0, 0, 0]);
  });
  it("ugyldig manifest: ikke JSON, feil felter, ugyldige verdier, lesefeil og LKG uten frisk helse", async () => {
    const run = (text: string, extra: string[] = []) => cli([...manifestArgs, "--manifest-stdin", ...extra], { readStdin: async () => text, pool: broken });
    const cases = ["ikke json", "[]", "{}", JSON.stringify({ images: IMAGES, config_hash: "5".repeat(64) }), JSON.stringify({ images: IMAGES, config_hash: "5".repeat(64), migration_head: "288_x", ekstra: 1 }),
      JSON.stringify({ images: { api: "latest" }, config_hash: "5".repeat(64), migration_head: "288_x" }),
      JSON.stringify({ images: { api: "4".repeat(64) }, config_hash: "5".repeat(64), migration_head: "288_x" }), JSON.stringify({ images: IMAGES, config_hash: "x", migration_head: "288_x" })];
    for (const text of cases) expect((await run(text)).code, text).toBe(2);
    expect((await cli(["record", "manifest", "--sha", SHA, "--health", "unhealthy", "--lkg", "--manifest-stdin"], { pool: broken })).err).toContain("lkg_requires_healthy");
    expect((await cli([...manifestArgs, "--manifest-stdin"], { readStdin: async () => { throw new Error("stdin_too_large"); }, pool: broken })).code).toBe(2);
    expect((await cli([...manifestArgs, "--manifest-file", "/finnes-ikke"], { pool: broken })).code).toBe(2);
  });
  it("flagg AV: hver skrivende kommando nektes uten databasetilgang; status leser og sier av", async () => {
    const release = "00000000-0000-4000-8000-000000000000";
    const writes = [[...plan], ["advance", "--release", release, "--to", "staging"], ["record", "deploy", "--release", release, "--stage", "canary"], ["record", "rollback", "--release", release, "--reason", "owner_decision"], ["record", "abandon", "--release", release], [...manifestArgs, "--manifest-stdin"]];
    for (const argv of writes) {
      const r = await cli([...argv, "--confirm", T], { env: {}, pool: broken });
      expect({ code: r.code, out: r.out, admin: r.adminOpened }, argv.join(" ")).toEqual({ code: 3, out: "", admin: 0 });
      expect(r.err).toContain("release_plane_off");
    }
    expect((await cli(["status"], { env: {} })).out).toContain("er av");
  });
  it("uten migrasjon 288 nektes alt skriveende med en fast kode", async () => {
    const empty = { query: async () => ({ rows: [{ present: false }] }) } as unknown as pg.Pool;
    const r = await cli([...plan, "--confirm", T], { pool: empty });
    expect({ code: r.code, admin: r.adminOpened }).toEqual({ code: 3, admin: 0 });
    expect(r.err).toContain("release_schema_missing");
  });
});

describe("CLI: tørrkjøring skriver ingenting, --confirm registrerer", () => {
  beforeEach(wipe);
  it("plan, manifest (stdin og fil), advance, deploy og rollback uten --confirm rører ikke registeret og åpner aldri admin-forbindelsen", async () => {
    const id = await planned();
    const before = await counts();
    const dry: string[][] = [
      [...manifestArgs, "--manifest-stdin"], [...manifestArgs, "--manifest-file", "/m.json"], ["advance", "--release", id, "--to", "staging"], ["record", "deploy", "--release", id, "--stage", "canary"],
      ["record", "rollback", "--release", id, "--reason", "owner_decision"], ["record", "abandon", "--release", id]
    ];
    for (const argv of dry) {
      const r = await cli(argv);
      expect(r.adminOpened, argv.join(" ")).toBe(0);
      expect(r.out, argv.join(" ")).toContain("tørrkjøring");
    }
    expect(await counts()).toEqual(before);
    const deploy = await cli(["record", "deploy", "--release", id, "--stage", "canary"]);
    expect(deploy.out).toContain("IKKE autorisert");
    expect(deploy.out).toContain("kan forlates"); // varselet: en registrert canary/full-utrulling stenger `record abandon`
    expect((await cli(["advance", "--release", id, "--to", "staging"])).code).toBe(3);
    // En ny `plan` av commiten som alt står åpen, sier det i tørrkjøringen også.
    const again = await cli(plan);
    expect({ code: again.code, open: again.err.includes("sha_has_open_release"), admin: again.adminOpened }).toEqual({ code: 3, open: true, admin: 0 });
  });
  it("manifest fra fil registreres; rollback registreres, og utgivelsen går aldri videre; ukjent utgivelse gir exit 3", async () => {
    expect((await cli([...manifestArgs, "--manifest-file", "/m.json", "--confirm", T])).code).toBe(0);
    expect((await counts())[2]).toBe(1);
    const id = await planned();
    const rolled = await cli(["record", "rollback", "--release", id, "--reason", "health_check_failed", "--confirm", T]);
    expect(rolled.code, rolled.err).toBe(0);
    const advance = await cli(["advance", "--release", id, "--to", "staging", "--confirm", T]);
    expect(advance.code).toBe(3);
    expect(advance.out).toContain("release_rolled_back");
    for (const argv of [["advance", "--release", "00000000-0000-4000-8000-000000000000", "--to", "staging"], ["record", "abandon", "--release", "00000000-0000-4000-8000-000000000000", "--confirm", T], ["record", "deploy", "--release", "00000000-0000-4000-8000-000000000000", "--stage", "canary", "--confirm", T], ["record", "rollback", "--release", "00000000-0000-4000-8000-000000000000", "--reason", "owner_decision", "--confirm", T]]) {
      const r = await cli(argv);
      expect({ code: r.code, unknown: r.err.includes("release_unknown") }, argv.join(" ")).toEqual({ code: 3, unknown: true });
    }
  });
  it("tørrkjøringen av et LKG-merke på en tilbakerullet utgivelse sier det samme som skrivingen (lkg_rolled_back), ikke «gyldig»", async () => {
    const id = await planned();
    await db.adminPool.query("ALTER TABLE release_runs DISABLE TRIGGER USER");
    await db.adminPool.query("UPDATE release_runs SET stage = 'full' WHERE release_id = $1", [id]);
    await db.adminPool.query("ALTER TABLE release_runs ENABLE TRIGGER USER");
    expect((await cli(["record", "rollback", "--release", id, "--reason", "owner_decision", "--confirm", T])).code).toBe(0);
    const argv = ["record", "manifest", "--sha", SHA, "--release", id, "--health", "healthy", "--lkg", "--manifest-stdin"];
    for (const extra of [[], ["--confirm", T]]) {
      const r = await cli([...argv, ...extra]);
      expect({ code: r.code, rolled: r.err.includes("lkg_rolled_back") }, extra.join(" ")).toEqual({ code: 3, rolled: true });
    }
    expect((await counts())[2]).toBe(0);
  });
  it("et avslått forslag står i kjeden KUN med --confirm; E2 nektes alltid med approval_flow_not_wired (aldri godkjent av --confirm alene)", async () => {
    const forbidden = ["plan", "--sha", SHA, "--class", "E3", "--kind", "code"];
    const dry = await cli(forbidden);
    expect({ code: dry.code, admin: dry.adminOpened }).toEqual({ code: 3, admin: 0 });
    expect((await cli([...forbidden, "--confirm", T])).code).toBe(3);
    expect(await counts()).toEqual([0, 1, 0]);
    const low = await cli(["plan", "--sha", SHA, "--class", "E0", "--kind", "schema", "--confirm", T]);
    expect(low.err).toContain("kind_requires_at_least_e2");
    const e2 = await cli(["plan", "--sha", SHA, "--class", "E2", "--kind", "schema", "--confirm", T]);
    const id = /registrert utgivelse ([0-9a-f-]{36})/.exec(e2.out)![1]!;
    const signed = await signedConstitution();
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    const comparison = await seedComparison();
    const advance = await cli(["advance", "--release", id, "--to", "staging", "--eval", comparison, "--review", "pr-170", "--confirm", T], { configDir: signed.dir, env: { JARVIS_EV_RELEASE_PLANE: "on", ...signed.env } });
    expect(advance.code).toBe(3);
    expect(advance.out).toContain("approval_flow_not_wired");
    expect(advance.out).toContain("owner_approval_missing");
    expect((await db.adminPool.query("SELECT stage FROM release_runs WHERE release_id = $1", [id])).rows[0]!["stage"]).toBe("shadow");
  });
  it("status viser image-id-ene til last-known-good (det eieren trenger for å rulle tilbake)", async () => {
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    const status = await cli(["status"]);
    expect(status.out).toContain(`image api: ${IMAGES.api}`);
  });
  it("status viser frys-årsaker, budsjett, LKG, kjeden og utgivelsene", async () => {
    const signed = await signedConstitution();
    const over = { configDir: signed.dir, env: { JARVIS_EV_RELEASE_PLANE: "on", ...signed.env } };
    const clean = await cli(["status"], over);
    for (const line of ["er på", "migrasjon 288: kjørt", "endringsfrys: av", "konstitusjon: verifisert (versjon 2); grenser: 1/UTC-time, 3/UTC-døgn", "brukt budsjett: 0 denne UTC-timen", "last-known-good: INGEN", "kjeden: intakt", "utgivelser: ingen"]) expect(clean.out, line).toContain(line);
    const frozen = await cli(["status"], { ...over, slo: slo("UNKNOWN") });
    expect(frozen.out).toContain("endringsfrys: PÅ (observability_missing)");
  });
});

describe("lesebildet (senteret og `status`)", () => {
  beforeEach(wipe);
  it("en verifisert konstitusjon og friske signaler gir ingen frys; uten signatur er frysen på med årsaken", async () => {
    await db.adminPool.query("DELETE FROM incidents");
    const signed = await signedConstitution();
    const view = (env: Record<string, string>, configDir: string) => createReleasePlaneView({ pool: db.appPool, tenantId: T, env, configDir, slo: slo("OK"), killSwitchActive: noKill })();
    expect((await view(signed.env, signed.dir)).freeze).toEqual({ frozen: false, reasons: [] });
    expect((await view({}, signed.dir)).freeze).toEqual({ frozen: true, reasons: ["constitution_unverified"] });
    const empty = { connect: async () => { throw new Error("nede"); }, query: async () => ({ rows: [{ present: false }] }) } as unknown as pg.Pool;
    expect(await createReleasePlaneView({ pool: empty, tenantId: T, env: {}, configDir: signed.dir, slo: slo("OK"), killSwitchActive: noKill })()).toMatchObject({ schema_present: false, usage: null, lkg: null, chain: null, releases: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// `--to`, regler på tvers av utgivelser, forlating, grunnlinje-attestasjon, lagret eval-bevis og brutt kjede
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("CLI: trinn-vakt, forlating, grunnlinje, lagret eval og kjede", () => {
  beforeEach(wipe);
  const signedCtx = async (): Promise<Partial<ReleaseCliContext>> => {
    const signed = await signedConstitution();
    return { configDir: signed.dir, env: { JARVIS_EV_RELEASE_PLANE: "on", ...signed.env } };
  };
  const stageOf = async (id: string): Promise<unknown> => (await db.adminPool.query("SELECT stage FROM release_runs WHERE release_id = $1", [id])).rows[0]!["stage"];
  const forceStage = async (id: string, stage: string): Promise<void> => {
    await db.adminPool.query("ALTER TABLE release_runs DISABLE TRIGGER USER");
    await db.adminPool.query("UPDATE release_runs SET stage = $2 WHERE release_id = $1", [id, stage]);
    await db.adminPool.query("ALTER TABLE release_runs ENABLE TRIGGER USER");
  };
  const baselineArgs = (sha: string, extra: readonly string[] = []): string[] => ["record", "manifest", "--sha", sha, "--health", "healthy", "--lkg", "--manifest-stdin", ...extra];

  it("`--to` som ikke er neste trinn avslås (tørrkjøring og skriving), og samme kommando to ganger flytter aldri to trinn", async () => {
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    const over = await signedCtx();
    const id = await planned();
    const comparison = await seedComparison();
    const skip = ["advance", "--release", id, "--to", "canary", "--eval", comparison];
    for (const extra of [[], ["--confirm", T]]) {
      const r = await cli([...skip, ...extra], over);
      expect({ code: r.code, mismatch: r.out.includes("advance_stage_mismatch") }, extra.join(" ")).toEqual({ code: 3, mismatch: true });
    }
    expect(await stageOf(id)).toBe("shadow");
    const first = ["advance", "--release", id, "--to", "staging", "--eval", comparison, "--confirm", T];
    expect((await cli(first, over)).code).toBe(0);
    const repeated = await cli(first, over);
    expect({ code: repeated.code, mismatch: repeated.out.includes("advance_stage_mismatch") }).toEqual({ code: 3, mismatch: true });
    expect(await stageOf(id)).toBe("staging");
  });

  it("oppgitt `--eval` vurderes, ikke det lagrede beviset i stedet: et svakere eller et annet bevis stopper trinnet", async () => {
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    const over = await signedCtx();
    const id = await planned();
    const good = await seedComparison();
    expect((await cli(["advance", "--release", id, "--to", "staging", "--eval", good, "--confirm", T], over)).code).toBe(0);
    const weak = await seedComparison({ conclusion: "needs_independent_evidence" });
    const r = await cli(["advance", "--release", id, "--to", "canary", "--eval", weak, "--confirm", T], over);
    expect({ code: r.code, refused: r.out.includes("eval_not_passed") }).toEqual({ code: 3, refused: true });
    const other = await seedComparison();
    const mismatch = await cli(["advance", "--release", id, "--to", "canary", "--eval", other, "--confirm", T], over);
    expect({ code: mismatch.code, refused: mismatch.out.includes("eval_mismatch") }).toEqual({ code: 3, refused: true });
    expect(await stageOf(id)).toBe("staging");
    // Uten `--eval` gjelder det lagrede beviset.
    expect((await cli(["advance", "--release", id, "--to", "canary", "--confirm", T], over)).code).toBe(0);
  });

  it("forlating: tørrkjøring og skriving, deretter går utgivelsen aldri videre og en utrulling er ikke autorisert; commiten kan planlegges og bli grunnlinje", async () => {
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    const id = await planned();
    const dry = await cli(["record", "abandon", "--release", id]);
    expect({ code: dry.code, admin: dry.adminOpened }).toEqual({ code: 0, admin: 0 });
    expect(dry.out).toContain("ville blitt forlatt");
    const done = await cli(["record", "abandon", "--release", id, "--confirm", T]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("er forlatt (commiten er ikke merket som dårlig)");
    const advance = await cli(["advance", "--release", id, "--to", "staging", "--confirm", T]);
    expect({ code: advance.code, out: advance.out.includes("release_abandoned") }).toEqual({ code: 3, out: true });
    for (const extra of [[], ["--confirm", T]]) {
      const deploy = await cli(["record", "deploy", "--release", id, "--stage", "staging", ...extra]);
      expect({ code: deploy.code, unauthorized: deploy.out.includes("IKKE autorisert") }, extra.join(" ")).toEqual({ code: 0, unauthorized: true });
    }
    expect((await cli(["record", "abandon", "--release", id])).err).toContain("release_abandoned");
    const again = await cli([...plan, "--confirm", T]);
    expect(again.code, again.err).toBe(0);
    const second = /registrert utgivelse ([0-9a-f-]{36})/.exec(again.out)![1]!;
    // Canary/full-utrulling stenger forlating, også i tørrkjøringen.
    expect((await cli(["record", "deploy", "--release", second, "--stage", "canary", "--confirm", T])).code).toBe(0);
    for (const extra of [[], ["--confirm", T]]) {
      const r = await cli(["record", "abandon", "--release", second, ...extra]);
      expect({ code: r.code, blocked: r.err.includes("abandon_after_production_deploy") }, extra.join(" ")).toEqual({ code: 3, blocked: true });
    }
  });

  it("en ny `plan` av en commit avslås mens en er åpen og kan aldri få lavere klasse; avslaget med `--confirm` står i kjeden", async () => {
    const e2 = await cli(["plan", "--sha", SHA, "--class", "E2", "--kind", "schema", "--confirm", T]);
    const id = /registrert utgivelse ([0-9a-f-]{36})/.exec(e2.out)![1]!;
    for (const extra of [[], ["--confirm", T]]) {
      const open = await cli([...plan, ...extra]);
      expect({ code: open.code, reasons: /sha_has_open_release, sha_requires_at_least_e2/.test(open.err) }, extra.join(" ")).toEqual({ code: 3, reasons: true });
    }
    expect(await counts()).toEqual([1, 2, 0]);
    expect((await cli(["record", "abandon", "--release", id, "--confirm", T])).code).toBe(0);
    const lower = await cli([...plan, "--confirm", T]);
    expect({ code: lower.code, floor: lower.err.includes("sha_requires_at_least_e2") }).toEqual({ code: 3, floor: true });
    expect((await cli(["plan", "--sha", SHA, "--class", "E2", "--kind", "schema", "--confirm", T])).code).toBe(0);
  });

  it("`--manual-baseline`: kreves når en annen commit alt er LKG, huskes og vises med hele commit-id-en som attestert av eier", async () => {
    const first = "1".repeat(40);
    const second = "2".repeat(40);
    expect((await cli(baselineArgs(first, ["--confirm", T]))).code).toBe(0);
    const status = await cli(["status"]);
    expect(status.out).toContain(`last-known-good: commit ${first} (registrert `);
    expect(status.out).toContain("attestert av eier, ikke gått gjennom trinnene");
    expect(status.out).not.toContain("(--manual-baseline)");
    for (const extra of [[], ["--confirm", T]]) {
      const r = await cli(baselineArgs(second, extra));
      expect({ code: r.code, needs: r.err.includes("lkg_manual_baseline_required") }, extra.join(" ")).toEqual({ code: 3, needs: true });
    }
    const dry = await cli(baselineArgs(second, ["--manual-baseline"]));
    expect({ code: dry.code, admin: dry.adminOpened }).toEqual({ code: 0, admin: 0 });
    const done = await cli(baselineArgs(second, ["--manual-baseline", "--confirm", T]));
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("attestert av eier, ikke gått gjennom trinnene");
    const after = await cli(["status"]);
    expect(after.out).toContain(`last-known-good: commit ${second} (registrert `);
    expect(after.out).toContain("attestert av eier, ikke gått gjennom trinnene (--manual-baseline)");
  });

  it("tørrkjøringen av et LKG-merke i staging/canary sier det samme som skrivingen (krever `full`)", async () => {
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    const id = await planned();
    const argv = ["record", "manifest", "--sha", SHA, "--release", id, "--health", "healthy", "--lkg", "--manifest-stdin"];
    for (const stage of ["shadow", "staging", "canary"]) {
      await forceStage(id, stage);
      for (const extra of [[], ["--confirm", T]]) {
        const r = await cli([...argv, ...extra]);
        expect({ code: r.code, full: r.err.includes("lkg_requires_full_release") }, `${stage} ${extra.join(" ")}`).toEqual({ code: 3, full: true });
      }
    }
  });

  it("status melder brutt kjede og advarer på LKG-linjen", async () => {
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    expect((await cli(["status"])).out).toContain("kjeden: intakt");
    await db.adminPool.query("ALTER TABLE release_events DISABLE TRIGGER USER");
    await db.adminPool.query("UPDATE release_events SET actor = 'person:noen-annen'");
    await db.adminPool.query("ALTER TABLE release_events ENABLE TRIGGER USER");
    const broken = await cli(["status"]);
    expect(broken.out).toContain("kjeden: ØDELAGT");
    expect(broken.out).toContain("OBS: kjeden er ødelagt");
    expect(broken.out).not.toContain("kjeden: intakt");
  });

  it("status og `advance` sier at eval-beviset er eierens attestasjon", async () => {
    await cli([...manifestArgs, "--manifest-stdin", "--confirm", T]);
    expect((await cli(["status"])).out).toContain("eval-beviset er eierens attestasjon");
    const id = await planned();
    expect((await cli(["advance", "--release", id, "--to", "staging"])).out).toContain("eval-beviset er eierens attestasjon");
  });
});
