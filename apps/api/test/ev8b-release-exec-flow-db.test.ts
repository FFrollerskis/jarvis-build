import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SloReport } from "@jarvis/executive";
import { KillSwitch } from "@jarvis/policy";
import { canonicalizeManifest, publicKeyFingerprint, verifyReleaseChain } from "@jarvis/self-modification";
import { draftManifest } from "../../../modules/self-modification/test/ev0-draft-fixture.ts";
import { TENANT as FAKE_TENANT, MIGRATIONS, createWorld, type World } from "../../../ops/release/test/fixtures/test-repo.mjs";
import { runReleaseCli, type ReleaseCliContext } from "../src/release-cli.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";
import { insertCost } from "./support/wpev2-seed.ts";

/**
 * WP-EV8 del b - HELE flyten koblet: utføreren som ekte kommandolinje -> `docker compose run migrate` (falsk docker, ekte filer og ekte git) -> den EKTE register-CLI-en som egen prosess mot ekte Postgres
 * (alle migrasjoner, runtime-rolle for lesing). Eierens egne steg (plan/advance) kjøres med samme CLI-logikk in-process. Flagg AV, kill switch, timebudsjett, usunn kandidat med rollback til nøyaktig LKG og
 * full utrulling. Ekte Docker og ekte deploy er IKKE verifisert. Linux/macOS.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(HERE, "support/ev8b-release-entry.ts");
const REAL_ENTRY = resolve(HERE, "../src/release-main.ts");
const T = "tenant-ev8be";
const P = "person-ev8be";
const MIGRATE_ENV = [
  "JARVIS_DB_HOST", "JARVIS_DB_PORT", "JARVIS_DB_NAME", "JARVIS_DB_USER", "JARVIS_DB_PASSWORD", "JARVIS_DB_ADMIN_USER", "JARVIS_DB_ADMIN_PASSWORD",
  "JARVIS_TENANT_ID", "JARVIS_OWNER_PERSON_ID", "JARVIS_OWNER_NAME", "JARVIS_CONSTITUTION_PUBKEY_SHA256"
];
const APPLY = ["--apply", "--confirm", T];
const SHA_LINE = /utgivelse ([0-9a-f-]{36})/;

let db: H0Db;
let constitution: { dir: string; pin: string };
let dbPort = 0;
const worlds: World[] = [];

async function signedConstitution(caps: { max_deploys_per_day: number; max_deploys_per_hour: number; max_auto_merges_per_day: number }): Promise<{ dir: string; pin: string }> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-ev8be-const-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = draftManifest();
  Object.assign(manifest["budget_caps"] as Record<string, unknown>, caps);
  await writeFile(join(dir, "constitution.v1.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "constitution.v1.sig"), sign(null, Buffer.from(canonicalizeManifest(manifest), "utf8"), privateKey).toString("base64"));
  await writeFile(join(dir, "constitution.pub.pem"), publicKey.export({ type: "spki", format: "pem" }).toString());
  return { dir, pin: publicKeyFingerprint(publicKey) };
}

const releaseEnv = (flag: string, caps = constitution): Record<string, string> => ({
  JARVIS_EV_RELEASE_PLANE: flag, JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: "jarvis_test", JARVIS_DB_USER: "jarvis_h0", JARVIS_DB_PASSWORD: "pw2",
  JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: "pw", JARVIS_TENANT_ID: T, JARVIS_OWNER_PERSON_ID: P, JARVIS_OWNER_NAME: "Owner", JARVIS_CONSTITUTION_PUBKEY_SHA256: caps.pin
});

/** Vert med et kjørende system og utførerens grunnlinje registrert i det EKTE registeret. */
async function host(flag = "on", caps = constitution, entry = ENTRY): Promise<World> {
  const world = createWorld({ releaseEnv: releaseEnv(flag, caps), migrateEnv: MIGRATE_ENV, registerEntry: { entry, configDir: caps.dir } });
  worlds.push(world);
  world.startHost();
  return world;
}

const ownerCli = async (argv: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> => {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: ReleaseCliContext = {
    owner: { owner_person_id: P, tenant_id: T }, pool: db.appPool, adminPool: () => db.adminPool, env: { JARVIS_EV_RELEASE_PLANE: "on", JARVIS_CONSTITUTION_PUBKEY_SHA256: constitution.pin },
    configDir: constitution.dir, slo: async () => ({ slos: [{ id: "s0", status: "OK" }] }) as unknown as SloReport, killSwitchActive: async () => false,
    io: { out: (l) => out.push(l), err: (l) => err.push(l) }, readFile: () => { throw new Error("ingen fil i testen"); }, readStdin: async () => stdin ?? ""
  };
  const code = await runReleaseCli(argv, ctx);
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const owner = async (argv: string[]): Promise<string> => {
  const r = await ownerCli(argv);
  expect(r.code, `${argv.join(" ")}\n${r.out}\n${r.err}`).toBe(0);
  return r.out;
};

async function seedComparison(sha: string): Promise<string> {
  const digest = "9".repeat(64);
  await db.adminPool.query(
    `INSERT INTO eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version, members, suite_digest, change_kind, changed_task_key, weakenings, weakening_approved, actor_person_id, session_id, source)
     VALUES ($1, 'project', 'golden', 1, '[]'::jsonb, $2, 'task_added', 't1', '[]'::jsonb, false, $3, 's-ev8be', 'owner_tool') ON CONFLICT DO NOTHING`,
    [T, digest, P]
  );
  const run = async (requestId: string): Promise<string> => {
    const runId = `evr_${randomBytes(16).toString("hex")}`;
    await db.adminPool.query(
      `INSERT INTO eval_runs (tenant_id, memory_space_id, run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, members, status, actor_person_id, session_id, source)
       VALUES ($1, 'project', $2, $3, 'golden', 1, $4, 'model', 'local_llm', 'modell', 'local', false, 16, '[]'::jsonb, 'completed', $5, 's-ev8be', 'owner_tool')`,
      [T, runId, requestId, digest, P]
    );
    return runId;
  };
  const current = await run(`base-${randomBytes(4).toString("hex")}-run`);
  const candidate = await run(`rel:${sha}:${randomBytes(4).toString("hex")}`);
  const comparisonId = `evc_${randomBytes(16).toString("hex")}`;
  await db.adminPool.query(
    `INSERT INTO eval_comparisons (tenant_id, memory_space_id, comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, choices, conclusion, summary, judged_by, judged_at, actor_person_id, session_id, source)
     VALUES ($1, 'project', $2, $3, $4, 'external', $5, '[{"task_key":"t1"}]'::jsonb, '[]'::jsonb, 'pass', $6::jsonb, $7, now(), $7, 's-ev8be', 'owner_tool')`,
    [T, comparisonId, current, candidate, "0".repeat(32), JSON.stringify({ candidate_metrics: { quality: 0.95 } }), P]
  );
  return comparisonId;
}

/** En utgivelse utføreren kan rulle ut: KUN personlighetsfilen endres (E1 etter konstitusjonen). */
const personality = (version: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ "config/charlie-personality.json": { style_notes: version, ...extra } });

/** Eierens steg: planlegg utgivelsen av HEAD og før den til `canary` (eller til `full`). */
async function released(sha: string, cls = "E1", kind = "personality"): Promise<string> {
  const id = SHA_LINE.exec(await owner(["plan", "--sha", sha, "--class", cls, "--kind", kind, "--confirm", T]))![1]!;
  await owner(["advance", "--release", id, "--to", "staging", "--eval", await seedComparison(sha), "--review", "pr-1", "--confirm", T]);
  await owner(["advance", "--release", id, "--to", "canary", "--review", "pr-1", "--confirm", T]);
  return id;
}

async function baseline(world: World): Promise<void> {
  const r = await world.run(["baseline", ...APPLY]);
  expect(r.code, r.all).toBe(0);
}

const events = async (): Promise<Array<{ event_type: string; stage: string | null; evidence: Record<string, unknown> }>> =>
  (await db.adminPool.query("SELECT event_type, stage, evidence::jsonb AS evidence FROM release_events ORDER BY seq")).rows as Array<{ event_type: string; stage: string | null; evidence: Record<string, unknown> }>;
const manifests = async (): Promise<Array<{ git_sha: string; release_id: string | null; health: string; lkg: boolean; images: Record<string, string> }>> =>
  (await db.adminPool.query("SELECT git_sha, release_id, health, lkg, images FROM release_manifests ORDER BY manifest_seq")).rows as Array<{ git_sha: string; release_id: string | null; health: string; lkg: boolean; images: Record<string, string> }>;

beforeAll(async () => {
  db = await startH0Db("ev8be");
  dbPort = Number((await db.adminPool.query("SELECT inet_server_port() AS p")).rows[0].p);
  await seedTenants(db.adminPool, [{ tenant_id: T, person_id: P }]);
  // Høyeste grenser konstitusjonen tillater (`BUDGET_HARD_CEILINGS`).
  constitution = await signedConstitution({ max_deploys_per_day: 10, max_deploys_per_hour: 3, max_auto_merges_per_day: 20 });
  // Tjenestemålene som porten leser: minst ett grunnmål må være målt (chat-kall som lykkes).
  const client = await db.adminPool.connect();
  try {
    for (let i = 1; i <= 12; i++) await insertCost(client, { tenant: T, at: new Date(Date.now() - i * 600_000).toISOString(), purpose: "CHAT", latency_ms: 1000, ttft_ms: 500 });
  } finally {
    client.release();
  }
}, 420_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

beforeEach(async () => {
  for (const table of ["release_events", "release_manifests", "release_runs"]) await db.adminPool.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  await db.adminPool.query("TRUNCATE release_events, release_manifests, release_runs RESTART IDENTITY CASCADE");
  for (const table of ["release_events", "release_manifests", "release_runs"]) await db.adminPool.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
});

afterEach(() => {
  for (const world of worlds.splice(0)) world.cleanup();
});

// Hver utrulling starter register-CLI-en flere ganger som egen prosess (typestripping): langt over vitest-standarden på 30 s.
describe.skipIf(process.platform === "win32")("utfører -> ekte register-CLI -> ekte Postgres", { timeout: 240_000 }, () => {
  it("baseline -> canary -> full: registeret får autoriserte utrullinger og friske manifester, LKG flyttes, kjeden holder", async () => {
    const world = await host();
    await baseline(world);
    const lkgImages = world.running();
    const sha = world.commit(personality("v2"));
    const id = await released(sha);

    const canary = await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY]);
    expect(canary.code, canary.all).toBe(0);
    expect(world.running().api).not.toBe(lkgImages.api);

    await owner(["advance", "--release", id, "--to", "full", "--review", "pr-1", "--confirm", T]);
    const full = await world.run(["deploy", "--release", id, "--stage", "full", ...APPLY]);
    expect(full.code, full.all).toBe(0);

    const log = await events();
    expect(log.filter((e) => e.event_type === "deploy").map((e) => [e.stage, e.evidence["gated"], e.evidence["authorized"]])).toEqual([["canary", true, true], ["full", true, true]]);
    expect(await manifests()).toMatchObject([
      { git_sha: world.firstSha, release_id: null, health: "healthy", lkg: true },
      { git_sha: sha, release_id: id, health: "healthy", lkg: false },
      { git_sha: sha, release_id: id, health: "healthy", lkg: true }
    ]);
    expect((await verifyReleaseChain(db.appPool)).ok).toBe(true);
    expect((await ownerCli(["lkg"])).out).toContain(`"git_sha":"${sha}"`);
    expect(world.localLkg()!.current.git_sha).toBe(sha);
    expect(world.writtenEverywhere()).not.toContain(world.canary);
  });

  it("den ekte porten måler innholdet: kode og migrasjoner erklært som E1 nektes før noe bygges, og ingenting registreres", async () => {
    const world = await host();
    await baseline(world);
    const sha = world.commit({ "apps/api/src/version.txt": "v2\n", [`${MIGRATIONS}/002_more.sql`]: "CREATE TABLE more (id bigint);\n" });
    const id = await released(sha);
    const before = (await events()).length;
    const builds = (): number => world.docker().log.filter((a) => a[0] === "compose" && a.includes("build")).length;
    const built = builds();
    const result = await world.run(["deploy", "--release", id, "--stage", "canary", "--with-migrations", ...APPLY]);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("declared_class_below_content, migrations_require_class_e2");
    expect(builds()).toBe(built);
    expect((await events()).length).toBe(before);
  });

  it("usunn kandidat: rollback til nøyaktig LKG; registeret får usunt manifest og tilbakerulling; utgivelsen kan aldri rulles ut igjen", async () => {
    const world = await host();
    await baseline(world);
    const lkgImages = world.running();
    const sha = world.commit(personality("v2", { fake_behaviour: { health: { api: "unhealthy" } } }));
    const id = await released(sha);
    const result = await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY]);
    expect(result.code, result.all).toBe(5);
    expect(world.running()).toEqual(lkgImages);
    for (const name of ["api", "worker"]) expect(world.tagged(`jarvis-${name}`)).toBe(lkgImages[name]);

    const log = await events();
    expect(log.filter((e) => e.event_type === "rollback").map((e) => e.evidence["reason"])).toEqual(["health_check_failed"]);
    expect((await manifests()).at(-1)).toMatchObject({ git_sha: sha, release_id: id, health: "unhealthy", lkg: false });
    expect((await ownerCli(["lkg"])).out).toContain(`"git_sha":"${world.firstSha}"`);
    const again = await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY]);
    expect(again.code).toBe(3);
    expect(again.stderr).toContain("release_rolled_back");
  });

  it("flagget av i verten: utrulling nektes uten å skrive noe, mens `status` og `rollback` fortsatt virker", async () => {
    const world = await host();
    await baseline(world);
    const sha = world.commit(personality("v2"));
    const id = await released(sha);
    const before = (await events()).length;
    world.setEnv({ JARVIS_EV_RELEASE_PLANE: "" });
    const refused = await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY]);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("release_plane_off");
    expect((await events()).length).toBe(before);
    const status = await world.run(["status"]);
    expect(status.code, status.all).toBe(0);
    expect(status.stdout).toContain(`registerets LKG: ${world.firstSha}`);
    const rollback = await world.run(["rollback"]);
    expect(rollback.code, rollback.all).toBe(0);

    // Flagget slås av ETTER en utrulling: tjenestene settes tilbake, men registeret nekter å skrive det: exit 1, årsaken og kommandoen for hånd.
    const lkgImages = world.running();
    world.setEnv({ JARVIS_EV_RELEASE_PLANE: "on" });
    expect((await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY])).code).toBe(0);
    world.setEnv({ JARVIS_EV_RELEASE_PLANE: "" });
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(back.stderr).toContain("release_plane_off");
    expect(back.stderr).toContain("registrer for hånd");
    expect(world.running()).toEqual(lkgImages);
  });

  it("ekte kill switch og timebudsjett stopper utrullingen før noe bygges", async () => {
    const tight = await signedConstitution({ max_deploys_per_day: 10, max_deploys_per_hour: 1, max_auto_merges_per_day: 20 });
    const previous = constitution;
    constitution = tight;
    const control = new KillSwitch(db.appPool, { owner_person_id: P });
    try {
      const world = await host("on", tight);
      await baseline(world);
      const sha = world.commit(personality("v2"));
      const id = await released(sha);
      const builds = (): number => world.docker().log.filter((a) => a[0] === "compose" && a.includes("build")).length;
      const built = builds();

      await control.activateDurable("ev8be", P);
      const frozen = await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY]);
      expect(frozen.code).toBe(3);
      expect(frozen.stderr).toContain("freeze:kill_switch_active");
      await control.deactivateDurable(P);
      expect(builds()).toBe(built);

      expect((await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY])).code).toBe(0);
      const second = await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY]);
      expect(second.code).toBe(3);
      expect(second.stderr).toContain("deploy_hour_budget_exhausted");
    } finally {
      await control.deactivateDurable(P).catch(() => undefined);
      constitution = previous;
    }
  });

  it("den EKTE inngangen `release-main.ts` er koblet: med repoets usignerte konstitusjon nekter porten med `constitution_unverified`", async () => {
    const world = await host("on", constitution, REAL_ENTRY);
    await baseline(world);
    const sha = world.commit({ "apps/api/src/version.txt": "v2\n" });
    const id = await released(sha);
    const result = await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("freeze:constitution_unverified");
    expect((await events()).filter((e) => e.event_type === "deploy")).toHaveLength(0);
  });

  it("utførerens tenant-bekreftelse må stemme med den ekte CLI-en: feil `--confirm` gir ingen skriving", async () => {
    const world = await host();
    expect(FAKE_TENANT).not.toBe(T);
    const result = await world.run(["baseline", "--apply", "--confirm", FAKE_TENANT]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("release_confirm_mismatch");
    expect(await manifests()).toEqual([]);
  });

  it("ugyldig utgivelsesflagg etter en canary (ekte CLI): tenant-avvik nektes, og med riktig --confirm rulles det tilbake fra den lokale kopien", async () => {
    const world = await host();
    await baseline(world);
    const lkgImages = world.running();
    const sha = world.commit(personality("v2"));
    const id = await released(sha);
    expect((await world.run(["deploy", "--release", id, "--stage", "canary", ...APPLY])).code).toBe(0);
    const canary = world.running();

    // Registeret kan leses: det er CLI-ens egen kode for tenant-avvik som stopper.
    const wrong = await world.run(["rollback", "--apply", "--confirm", FAKE_TENANT]);
    expect(wrong.code, wrong.all).toBe(3);
    expect(wrong.stderr).toContain("avslått: confirm_mismatch");
    expect(world.running()).toEqual(canary);

    // Flagget er ugyldig: den ekte CLI-en gir samme exit-kode (2) som en bruksfeil, og det er IKKE et tenant-avvik.
    world.setEnv({ JARVIS_EV_RELEASE_PLANE: "false" });
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(back.stderr).toContain("release_plane_flag_invalid");
    expect(back.stderr).not.toContain("confirm_mismatch");
    expect(world.running()).toEqual(lkgImages);
  });
});
