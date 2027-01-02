import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SloReport } from "@jarvis/executive";
import { canonicalizeManifest, publicKeyFingerprint } from "@jarvis/self-modification";
import { draftManifest } from "../../../modules/self-modification/test/ev0-draft-fixture.ts";
import { runReleaseCli, type ReleaseCliContext } from "../src/release-cli.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-EV8 del b: de to lese-kommandoene utføreren bruker (`lkg` og `preflight`) mot ekte Postgres (alle migrasjoner, lesing som app-rollen, skriving som admin). Utføreren selv testes i
 * `ev8b-release-exec-flow-db.test.ts`.
 */
let db: H0Db;
const T = "tenant-ev8bp";
const P = "person-ev8bp";
const BASE = "b".repeat(40);
const CAND = "c".repeat(40);
const IMAGES = { api: `sha256:${"4".repeat(64)}`, worker: `sha256:${"5".repeat(64)}` };
const MANIFEST = JSON.stringify({ images: IMAGES, config_hash: "6".repeat(64), migration_head: "288_release_plane.sql" });
const FLAGS = { JARVIS_EV_RELEASE_PLANE: "on" };
/** Rå git-diff (`--raw -z`) slik utføreren sender den: kun personlighetsfilen er E1 etter konstitusjonen. */
const diffOf = (...entries: Array<[string, string?, string?]>): string => entries.map(([path, status = "M", mode = "100644"]) => `:100644 ${mode} 1111111 2222222 ${status}\0${path}\0`).join("");
const PERSONALITY = diffOf(["config/charlie-personality.json"]);
const measured = (expect_lkg = BASE): string[] => ["--diff-stdin", "--expect-lkg", expect_lkg];

let constitution: { dir: string; env: Record<string, string> };
let killSwitch = false;

async function signedConstitution(caps: { max_deploys_per_day: number; max_deploys_per_hour: number; max_auto_merges_per_day: number }): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-ev8bp-const-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = draftManifest();
  Object.assign(manifest["budget_caps"] as Record<string, unknown>, caps);
  await writeFile(join(dir, "constitution.v1.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "constitution.v1.sig"), sign(null, Buffer.from(canonicalizeManifest(manifest), "utf8"), privateKey).toString("base64"));
  await writeFile(join(dir, "constitution.pub.pem"), publicKey.export({ type: "spki", format: "pem" }).toString());
  return { dir, env: { JARVIS_CONSTITUTION_PUBKEY_SHA256: publicKeyFingerprint(publicKey) } };
}

const slo = async (): Promise<SloReport> => ({ slos: [{ id: "s0", status: "OK" }] }) as unknown as SloReport;

interface Run { code: number; out: string[]; err: string[]; json: () => Record<string, unknown> }
async function cli(argv: string[], over: { env?: Record<string, string>; stdin?: string; configDir?: string } = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: ReleaseCliContext = {
    owner: { owner_person_id: P, tenant_id: T },
    pool: db.appPool,
    adminPool: () => db.adminPool,
    env: over.env ?? { ...constitution.env, ...FLAGS },
    configDir: over.configDir ?? constitution.dir,
    slo,
    killSwitchActive: async () => killSwitch,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    readFile: () => { throw new Error("ingen fil i testen"); },
    readStdin: async (maxBytes) => {
      const text = over.stdin ?? "";
      if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("over taket");
      return text;
    }
  };
  const code = await runReleaseCli(argv, ctx);
  return { code, out, err, json: () => JSON.parse(out[0]!) as Record<string, unknown> };
}

async function seedComparison(sha: string): Promise<string> {
  const digest = "9".repeat(64);
  await db.adminPool.query(
    `INSERT INTO eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version, members, suite_digest, change_kind, changed_task_key, weakenings, weakening_approved, actor_person_id, session_id, source)
     VALUES ($1, 'project', 'golden', 1, '[]'::jsonb, $2, 'task_added', 't1', '[]'::jsonb, false, $3, 's-ev8bp', 'owner_tool') ON CONFLICT DO NOTHING`,
    [T, digest, P]
  );
  const run = async (requestId: string): Promise<string> => {
    const runId = `evr_${randomBytes(16).toString("hex")}`;
    await db.adminPool.query(
      `INSERT INTO eval_runs (tenant_id, memory_space_id, run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, members, status, actor_person_id, session_id, source)
       VALUES ($1, 'project', $2, $3, 'golden', 1, $4, 'model', 'local_llm', 'modell', 'local', false, 16, '[]'::jsonb, 'completed', $5, 's-ev8bp', 'owner_tool')`,
      [T, runId, requestId, digest, P]
    );
    return runId;
  };
  const current = await run(`base-${randomBytes(4).toString("hex")}-run`);
  const candidate = await run(`rel:${sha}:${randomBytes(4).toString("hex")}`);
  const comparisonId = `evc_${randomBytes(16).toString("hex")}`;
  await db.adminPool.query(
    `INSERT INTO eval_comparisons (tenant_id, memory_space_id, comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, choices, conclusion, summary, judged_by, judged_at, actor_person_id, session_id, source)
     VALUES ($1, 'project', $2, $3, $4, 'external', $5, '[{"task_key":"t1"}]'::jsonb, '[]'::jsonb, 'pass', $6::jsonb, $7, now(), $7, 's-ev8bp', 'owner_tool')`,
    [T, comparisonId, current, candidate, "0".repeat(32), JSON.stringify({ candidate_metrics: { quality: 0.95 } }), P]
  );
  return comparisonId;
}

const confirm = ["--confirm", T];
const ok = async (argv: string[], stdin?: string): Promise<Run> => {
  const r = await cli(argv, stdin === undefined ? {} : { stdin });
  expect(r.code, `${argv.join(" ")}\n${r.out.join("\n")}\n${r.err.join("\n")}`).toBe(0);
  return r;
};
const baseline = (): Promise<Run> => ok(["record", "manifest", "--sha", BASE, "--health", "healthy", "--lkg", "--manifest-stdin", ...confirm], MANIFEST);
async function plan(sha: string, cls = "E0", kind = "config"): Promise<string> {
  const r = await ok(["plan", "--sha", sha, "--class", cls, "--kind", kind, ...confirm]);
  return /utgivelse ([0-9a-f-]{36})/.exec(r.out.join("\n"))![1]!;
}
const advance = (id: string, to: string, evalId?: string): Promise<Run> => ok(["advance", "--release", id, "--to", to, ...(evalId ? ["--eval", evalId] : []), "--review", "pr-1", ...confirm]);
/** Baseline + utgivelse av CAND fremme i `canary`. */
async function inCanary(cls = "E1", kind = "personality"): Promise<string> {
  await baseline();
  const id = await plan(CAND, cls, kind);
  await advance(id, "staging", await seedComparison(CAND));
  await advance(id, "canary");
  return id;
}
const preflight = (id: string, stage = "canary", extra: string[] = [], diff = PERSONALITY, lkg = BASE): Promise<Run> => cli(["preflight", "--release", id, "--stage", stage, ...measured(lkg), ...extra], { stdin: diff });
const reasonsOf = (r: Run): string[] => r.json()["reasons"] as string[];
const rowCount = async (): Promise<number> => (await db.adminPool.query("SELECT (SELECT count(*) FROM release_events)::int + (SELECT count(*) FROM release_runs)::int + (SELECT count(*) FROM release_manifests)::int AS n")).rows[0].n as number;

beforeAll(async () => {
  db = await startH0Db("ev8bp");
  await seedTenants(db.adminPool, [{ tenant_id: T, person_id: P }]);
  // Høyeste grenser konstitusjonen tillater (`BUDGET_HARD_CEILINGS`).
  constitution = await signedConstitution({ max_deploys_per_day: 10, max_deploys_per_hour: 3, max_auto_merges_per_day: 20 });
}, 420_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

beforeEach(async () => {
  killSwitch = false;
  await db.adminPool.query("DELETE FROM incidents");
  for (const table of ["release_events", "release_manifests", "release_runs"]) await db.adminPool.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  await db.adminPool.query("TRUNCATE release_events, release_manifests, release_runs RESTART IDENTITY CASCADE");
  for (const table of ["release_events", "release_manifests", "release_runs"]) await db.adminPool.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
});

describe("lese-kommandoene utføreren bruker", () => {
  it("flagget av: `lkg` virker (rollback må kunne finne den), `preflight` nektes uten å lese noe, og ingenting skrives", async () => {
    const off = { ...constitution.env };
    const lkg = await cli(["lkg"], { env: off });
    expect(lkg.code).toBe(0);
    expect(lkg.json()).toEqual({ msg: "release_lkg", release: null, chain_ok: true, lkg: null });
    const refused = await cli(["preflight", "--release", "11111111-1111-1111-1111-111111111111", "--stage", "canary"], { env: off });
    expect(refused.code).toBe(3);
    expect(refused.err.join()).toContain("release_plane_off");
    expect(refused.out).toEqual([]);
    expect(await rowCount()).toBe(0);
  });

  it("bruksfeil og ukjent utgivelse: exit 2 eller 3, ingen skriving", async () => {
    const id = "11111111-1111-1111-1111-111111111111";
    const usage = [
      ["preflight"], ["preflight", "--release", "x", "--stage", "canary"], ["preflight", "--release", id, "--stage", "shadow"], ["lkg", "--release", "x"], ["lkg", "--stage", "canary"],
      // Diffen og LKG-en den ble regnet mot hører sammen; porten (`--gated`) krever begge, eier-attestasjonen tar ingen av dem.
      ["preflight", "--release", id, "--stage", "canary", "--diff-stdin"], ["preflight", "--release", id, "--stage", "canary", "--expect-lkg", BASE],
      ["preflight", "--release", id, "--stage", "canary", "--diff-stdin", "--expect-lkg", "x"], ["record", "deploy", "--release", id, "--stage", "canary", "--gated"],
      ["record", "deploy", "--release", id, "--stage", "canary", ...measured()]
    ];
    for (const argv of usage) expect((await cli(argv, { stdin: PERSONALITY })).code, argv.join(" ")).toBe(2);
    // En diff over taket (4 MiB) leses ikke: ingen vurdering på en avkortet diff.
    expect((await cli(["preflight", "--release", id, "--stage", "canary", ...measured()], { stdin: "x".repeat(5 * 1024 * 1024) })).code).toBe(2);
    const unknown = await preflight("11111111-1111-1111-1111-111111111111");
    expect(unknown.code).toBe(3);
    expect(unknown.err.join()).toContain("release_unknown");
    const wrong = await preflight("11111111-1111-1111-1111-111111111111", "canary", ["--confirm", "feil-tenant"]);
    expect(wrong.code).toBe(2);
    expect(await rowCount()).toBe(0);
  });

  it("baseline + canary: preflight tillater nøyaktig `canary`, viser LKG med konfig-hash og migrasjonshode, og skriver ingenting", async () => {
    const id = await inCanary();
    const before = await rowCount();
    const r = await preflight(id);
    expect(r.code, r.out.join()).toBe(0);
    expect(r.out).toHaveLength(1);
    expect(r.json()).toMatchObject({
      msg: "release_preflight", release_id: id, git_sha: CAND, change_class: "E1", content_class: "E1", release_stage: "canary", deploy_stage: "canary", allowed: true, reasons: [],
      lkg: { git_sha: BASE, release_id: null, images: IMAGES, config_hash: "6".repeat(64), migration_head: "288_release_plane.sql", attested_only: true },
      budget: { deploys_this_hour: 1, max_per_hour: 3 }
    });
    expect(reasonsOf(await preflight(id, "full"))).toEqual(["deploy_stage_not_authorized"]);
    expect((await preflight(id, "full")).code).toBe(3);
    expect(await rowCount()).toBe(before);
  });

  it("frys og hendelser: kill switch og åpen hendelse gir avslag med årsak", async () => {
    const id = await inCanary();
    killSwitch = true;
    expect(reasonsOf(await preflight(id))).toEqual(["freeze:kill_switch_active"]);
    killSwitch = false;
    await db.adminPool.query("INSERT INTO incidents (incident_id, tenant_id, memory_space_id, title, status) VALUES ('inc-ev8bp', $1, 'business', 't', 'diagnosing')", [T]);
    expect(reasonsOf(await preflight(id))).toEqual(["freeze:incident_open"]);
  });

  it("budsjettet: en autorisasjon og dens første utrulling teller én gang; en ny utrulling av samme trinn nektes når timegrensen er 1", async () => {
    const tight = await signedConstitution({ max_deploys_per_day: 10, max_deploys_per_hour: 1, max_auto_merges_per_day: 20 });
    const previous = constitution;
    constitution = tight;
    try {
      const id = await inCanary();
      expect((await preflight(id)).code).toBe(0);
      await ok(["record", "deploy", "--release", id, "--stage", "canary", ...confirm]);
      const again = await preflight(id);
      expect(again.code).toBe(3);
      expect(reasonsOf(again)).toEqual(["deploy_hour_budget_exhausted"]);
    } finally {
      constitution = previous;
    }
  });

  it("usignert konstitusjon, tilbakerullet utgivelse og ødelagt kjede gir avslag", async () => {
    const id = await inCanary();
    const unsigned = await cli(["preflight", "--release", id, "--stage", "canary"], { env: { ...FLAGS } });
    expect(unsigned.json()["budget"]).toBeNull();
    expect(unsigned.json()["reasons"]).toContain("freeze:constitution_unverified");
    await ok(["record", "rollback", "--release", id, "--reason", "owner_decision", ...confirm]);
    expect(reasonsOf(await preflight(id))).toContain("release_rolled_back");
    await db.adminPool.query("ALTER TABLE release_events DISABLE TRIGGER release_events_no_update_delete");
    await db.adminPool.query("UPDATE release_events SET evidence = '{\"tuklet\":1}' WHERE seq = 2");
    await db.adminPool.query("ALTER TABLE release_events ENABLE TRIGGER release_events_no_update_delete");
    const broken = await preflight(id);
    expect(reasonsOf(broken)).toContain("register_chain_broken");
    expect((await cli(["lkg"])).json()["chain_ok"]).toBe(false);
  });

  it("innholdet avgjør klassen: kode, utgivelsesplanet, migrasjoner, symlenker, ukjent diff og en annen LKG nektes, og ingenting skrives", async () => {
    const id = await inCanary();
    const before = await rowCount();
    const dir = "modules/core/src/db/migrations";
    const cases: Array<[string, string[]]> = [
      [diffOf(["config/charlie-personality.json"], ["apps/api/src/server.ts"]), ["declared_class_below_content"]],
      [diffOf(["ops/release/lib/engine.mjs"]), ["declared_class_below_content", "release_plane_change_requires_manual_update"]],
      [diffOf(["apps/api/src/release-cli.ts"]), ["declared_class_below_content", "release_plane_change_requires_manual_update"]],
      [diffOf([`${dir}/289_x.sql`, "A"]), ["declared_class_below_content", "migrations_require_class_e2"]],
      [diffOf(["config/charlie-personality.json", "T", "120000"]), ["declared_class_below_content"]],
      ["", ["declared_class_below_content"]],
      ["ikke en rå diff", ["content_class_unknown"]]
    ];
    for (const [diff, reasons] of cases) {
      const r = await preflight(id, "canary", [], diff);
      expect(r.code, diff).toBe(3);
      expect(reasonsOf(r), diff).toEqual(reasons);
    }
    const moved = await preflight(id, "canary", [], PERSONALITY, "d".repeat(40));
    expect(reasonsOf(moved)).toEqual(["lkg_changed_since_preflight"]);
    // Uten diff er innholdet ukjent (også for eierens manuelle `preflight`).
    expect(reasonsOf(await cli(["preflight", "--release", id, "--stage", "canary"]))).toEqual(["content_class_unknown"]);
    expect(await rowCount()).toBe(before);
  });

  describe("`record deploy --gated` (utførerens atomiske port)", () => {
    const gated = (id: string, extra: string[] = [], lkg = BASE, diff = PERSONALITY): Promise<Run> => cli(["record", "deploy", "--release", id, "--stage", "canary", "--gated", ...measured(lkg), ...extra], { stdin: diff });
    const eventsOf = async (type: string): Promise<Array<{ stage: string | null; evidence: string }>> =>
      (await db.adminPool.query("SELECT stage, evidence FROM release_events WHERE event_type = $1 ORDER BY seq", [type])).rows as Array<{ stage: string | null; evidence: string }>;
    const withCaps = async <X>(caps: { max_deploys_per_day: number; max_deploys_per_hour: number }, fn: () => Promise<X>): Promise<X> => {
      const previous = constitution;
      constitution = await signedConstitution({ ...caps, max_auto_merges_per_day: 20 });
      try {
        return await fn();
      } finally {
        constitution = previous;
      }
    };

    it("tørrkjøring vurderer og skriver ingenting; bekreftet registrerer en autorisert, port-merket utrulling", async () => {
      const id = await inCanary();
      const before = await rowCount();
      const dry = await gated(id);
      expect(dry.code).toBe(0);
      expect(dry.json()).toMatchObject({ msg: "release_deploy_gate", allowed: true, reasons: [], recorded: false });
      expect(await rowCount()).toBe(before);

      const done = await gated(id, confirm);
      expect(done.code, done.err.join()).toBe(0);
      expect(done.json()).toMatchObject({ msg: "release_deploy_gate", allowed: true, recorded: true, deploy_stage: "canary", git_sha: CAND, budget: { deploys_this_hour: 1 }, lkg: { git_sha: BASE } });
      const deploys = await eventsOf("deploy");
      expect(deploys).toHaveLength(1);
      expect(deploys[0]!.stage).toBe("canary");
      expect(JSON.parse(deploys[0]!.evidence)).toMatchObject({
        authorized: true, gated: true, git_sha: CAND, lkg_git_sha: BASE, expected_lkg_git_sha: BASE, content: { change_class: "E1", release_plane: 0, migrations: 0 }, source: "release_cli", tenant_id: T
      });
    });

    it("LKG vurderes inne i låsen: byttes den mens porten venter på låsen, nektes utrullingen (diffen gjaldt en annen LKG)", async () => {
      const id = await inCanary();
      const holder = await db.adminPool.connect();
      const other = "d".repeat(40);
      const waiting = async (n: number): Promise<void> => vi.waitFor(async () => {
        const q = await db.adminPool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        expect(q.rows[0].n).toBe(n);
      }, { timeout: 20_000, interval: 50 });
      let replaced: Promise<Run>;
      let late: Promise<Run>;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["jarvis_release_register"]);
        replaced = cli(["record", "manifest", "--sha", other, "--health", "healthy", "--lkg", "--manual-baseline", "--manifest-stdin", ...confirm], { stdin: MANIFEST });
        await waiting(1);
        late = gated(id, confirm);
        await waiting(2);
        await holder.query("COMMIT");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
      expect((await replaced).code).toBe(0);
      const result = await late;
      expect(result.code).toBe(3);
      expect(result.json()["reasons"]).toEqual(["lkg_changed_since_preflight"]);
      expect(await eventsOf("deploy")).toHaveLength(0);
      expect(await eventsOf("refused")).toHaveLength(1);
    });

    it("en port som sier nei registreres som `refused` med årsak, og ingen utrulling skrives (feil trinn, frys, brutt budsjett)", async () => {
      const id = await inCanary();
      expect((await cli(["record", "deploy", "--release", id, "--stage", "full", "--gated", ...measured(), ...confirm], { stdin: PERSONALITY })).code).toBe(3);
      killSwitch = true;
      const frozen = await gated(id, confirm);
      expect(frozen.code).toBe(3);
      expect(frozen.json()).toMatchObject({ allowed: false, recorded: false, reasons: ["freeze:kill_switch_active"] });
      expect(frozen.err.join()).toContain("freeze:kill_switch_active");
      killSwitch = false;
      expect(await eventsOf("deploy")).toHaveLength(0);
      const refused = await eventsOf("refused");
      expect(refused.map((e) => (JSON.parse(e.evidence) as { reasons: string[] }).reasons)).toEqual([["deploy_stage_not_authorized"], ["freeze:kill_switch_active"]]);
      // Avslag teller ikke i budsjettet: en utrulling er fortsatt tillatt.
      expect((await gated(id, confirm)).code).toBe(0);
    });

    it("to samtidige kjøringer kan aldri begge ta den siste plassen: vurderingen skjer inne i registerlåsen", async () => {
      await withCaps({ max_deploys_per_day: 10, max_deploys_per_hour: 1 }, async () => {
        const id = await inCanary();
        const both = await Promise.all([gated(id, confirm), gated(id, confirm)]);
        expect(both.map((r) => r.code).sort()).toEqual([0, 3]);
        expect(await eventsOf("deploy")).toHaveLength(1);
        expect(both.find((r) => r.code === 3)!.json()["reasons"]).toEqual(["deploy_hour_budget_exhausted"]);
      });
    });

    it("mens en annen holder registerlåsen venter porten, og vurderer og skriver ingenting før den får den", async () => {
      await withCaps({ max_deploys_per_day: 10, max_deploys_per_hour: 1 }, async () => {
        const id = await inCanary();
        const before = await rowCount();
        const holder = await db.adminPool.connect();
        let calls: Promise<Run[]>;
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["jarvis_release_register"]);
          calls = Promise.all([gated(id, confirm), gated(id, confirm)]);
          // Begge kallene står i kø på låsen: uten lås ville de fullført her, og testen blitt rød.
          await vi.waitFor(async () => {
            const waiting = await db.adminPool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
            expect(waiting.rows[0].n).toBe(2);
          }, { timeout: 20_000, interval: 50 });
          expect(await rowCount()).toBe(before);
          await holder.query("COMMIT");
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
        }
        expect((await calls).map((r) => r.code).sort()).toEqual([0, 3]);
        expect(await eventsOf("deploy")).toHaveLength(1);
      });
    });

    it("flagget av, ukjent utgivelse og feil tenant-id gir ingen skriving", async () => {
      const id = await inCanary();
      const before = await rowCount();
      expect((await cli(["record", "deploy", "--release", id, "--stage", "canary", "--gated", ...measured(), ...confirm], { env: { ...constitution.env }, stdin: PERSONALITY })).code).toBe(3);
      expect((await cli(["record", "deploy", "--release", "11111111-1111-1111-1111-111111111111", "--stage", "canary", "--gated", ...measured(), ...confirm], { stdin: PERSONALITY })).code).toBe(3);
      expect((await cli(["record", "deploy", "--release", id, "--stage", "canary", "--gated", ...measured(), "--confirm", "feil-tenant"], { stdin: PERSONALITY })).code).toBe(2);
      expect(await rowCount()).toBe(before);
    });
  });

  it("`lkg --release` utelater utgivelsens egen commit (rollback-målet), `lkg` gir den nyeste", async () => {
    const id = await inCanary();
    await ok(["record", "deploy", "--release", id, "--stage", "canary", ...confirm]);
    await ok(["record", "manifest", "--sha", CAND, "--release", id, "--health", "healthy", "--manifest-stdin", ...confirm], MANIFEST);
    await advance(id, "full");
    await ok(["record", "deploy", "--release", id, "--stage", "full", ...confirm]);
    await ok(["record", "manifest", "--sha", CAND, "--release", id, "--health", "healthy", "--lkg", "--manifest-stdin", ...confirm], MANIFEST);
    expect((await cli(["lkg"])).json()).toMatchObject({ lkg: { git_sha: CAND, release_id: id, attested_only: false } });
    expect((await cli(["lkg", "--release", id])).json()).toMatchObject({ release: { git_sha: CAND, stage: "full" }, lkg: { git_sha: BASE } });
    expect(await preflight(id, "full").then(reasonsOf)).not.toContain("last_known_good_missing");
  });
});
