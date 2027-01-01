import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import {
  CHANGE_KINDS, assessAdvance, currentLkg, decidePlan, getRelease, listReleases, releaseSchemaPresent, verifyReleaseChain,
  type AdvanceInput, type ManifestContent, type ReleaseClass, type SystemSignals
} from "../src/index.ts";
import { writeAdvance, writeDeploy, writeManifest, writePlan, writeRefusedPlan, writeRollback, type ReleaseActor } from "../src/evolution/release-writer.ts";

/**
 * WP-EV8 del a: registeret mot EKTE Postgres (alle migrasjoner). `admin` er eierens CLI-rolle; `app` er runtime-rollen (jarvis_app), som kun skal kunne lese. Trinnmaskinen håndheves også i databasen.
 */
let admin: pg.Pool;
let app: pg.Pool;
let stop: () => Promise<void>;
const ACTOR: ReleaseActor = { person_id: "person-ev8a", tenant_id: "tenant-ev8a", session_id: "cli-release" };
const CLEAN: SystemSignals = { incident_open: false, observability_ok: true, slo_breaches: 0, kill_switch_active: false };
const sha = (c: string): string => c.repeat(40);
const evc = (n: number): string => `evc_${n.toString(16).padStart(32, "0")}`;
const IMAGES = { api: `sha256:${"a".repeat(64)}`, worker: `sha256:${"b".repeat(64)}` };
const CAPS = { max_deploys_per_day: 20, max_deploys_per_hour: 10, max_auto_merges_per_day: 20 };

const input = (over: Partial<AdvanceInput> & { caps?: typeof CAPS; cmp?: number } = {}): AdvanceInput => ({
  signals: CLEAN,
  constitution: { verified: true, version: 1, digest: "d".repeat(64), caps: over.caps ?? CAPS },
  evals: { ok: true, comparison_id: evc(over.cmp ?? 1) },
  review_ref: null,
  ...(over.signals ? { signals: over.signals } : {}),
  ...(over.constitution ? { constitution: over.constitution } : {}),
  ...(over.evals ? { evals: over.evals } : {}),
  ...(over.review_ref !== undefined ? { review_ref: over.review_ref } : {})
});
const manifest = (git_sha: string, over: Partial<ManifestContent> = {}): ManifestContent => ({
  release_id: null, git_sha, images: IMAGES, config_hash: "c".repeat(64), migration_head: "288_release_plane.sql", health: "healthy", lkg: true, ...over
});

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev8a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_ev8a LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_ev8a");
  app = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ev8a", password: "pw2" });
  app.on("error", () => undefined);
  stop = async () => {
    await app.end();
    await admin.end();
    await leased.stop();
  };
}, 240_000);

afterAll(async () => {
  await stop?.();
}, 120_000);

/** Ren tavle mellom scenariene: append-only-vaktene slås av KUN i testen (en admin kan det; det er dokumentert avgrensning). */
beforeEach(async () => {
  await admin.query("ALTER TABLE release_events DISABLE TRIGGER USER");
  await admin.query("ALTER TABLE release_manifests DISABLE TRIGGER USER");
  await admin.query("ALTER TABLE release_runs DISABLE TRIGGER USER");
  await admin.query("DELETE FROM release_manifests");
  await admin.query("DELETE FROM release_events");
  await admin.query("DELETE FROM release_runs");
  await admin.query("ALTER TABLE release_events ENABLE TRIGGER USER");
  await admin.query("ALTER TABLE release_manifests ENABLE TRIGGER USER");
  await admin.query("ALTER TABLE release_runs ENABLE TRIGGER USER");
});

async function plan(git_sha: string, change_class: ReleaseClass = "E0", kind: (typeof CHANGE_KINDS)[number] = "config"): Promise<string> {
  const decision = decidePlan({ git_sha, change_class, kind });
  if (!decision.ok) throw new Error(`plan:${decision.reasons.join(",")}`);
  return (await writePlan(admin, ACTOR, decision)).release_id;
}
async function baseline(git_sha = sha("0")): Promise<void> {
  expect(await writeManifest(admin, ACTOR, manifest(git_sha))).toMatchObject({ ok: true });
}
const events = async (): Promise<Array<{ event_type: string; stage: string | null; evidence: Record<string, unknown> }>> =>
  (await admin.query("SELECT event_type, stage, evidence::jsonb AS evidence FROM release_events ORDER BY seq")).rows as Array<{ event_type: string; stage: string | null; evidence: Record<string, unknown> }>;
const advanceTo = async (id: string, times: number, cmp = 1, over: Partial<AdvanceInput> = {}): Promise<void> => {
  for (let i = 0; i < times; i++) {
    const r = await writeAdvance(admin, ACTOR, id, input({ ...over, cmp }));
    if (!r.ok) throw new Error(`advance:${r.reasons.join(",")}`);
  }
};

describe("rettigheter: runtime-rollen kan lese, aldri skrive", () => {
  it("skjemaet finnes, og INSERT/UPDATE/DELETE/TRUNCATE nektes på alle tre tabellene", async () => {
    await baseline();
    await plan(sha("1"));
    expect(await releaseSchemaPresent(app)).toBe(true);
    for (const table of ["release_runs", "release_events", "release_manifests"]) {
      expect((await app.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBeGreaterThan(0);
      for (const sql of [
        table === "release_runs" ? `INSERT INTO ${table} (git_sha, change_class, kind) VALUES ('${sha("9")}', 'E0', 'code')`
          : table === "release_events" ? `INSERT INTO ${table} (event_type, actor, evidence) VALUES ('refused', 'person:x', '{}')`
            : `INSERT INTO ${table} (git_sha, images, config_hash, migration_head, health, lkg) VALUES ('${sha("9")}', '{"a":"sha256:${"a".repeat(64)}"}', '${"c".repeat(64)}', '288_x', 'healthy', false)`,
        `UPDATE ${table} SET ${table === "release_runs" ? "stage = 'staging'" : table === "release_events" ? "actor = 'person:y'" : "health = 'unhealthy'"}`,
        `DELETE FROM ${table}`,
        `TRUNCATE ${table} CASCADE`
      ]) {
        await expect(app.query(sql), `${table}: ${sql.slice(0, 40)}`).rejects.toMatchObject({ code: "42501" });
      }
    }
  });
  it("runtime kan lese kjedekontrollen (senteret) og kjeden er intakt", async () => {
    await plan(sha("1"));
    expect(await verifyReleaseChain(app)).toEqual({ ok: true, events: 1, broken_seq: null, broken_manifest_seq: null });
    expect((await listReleases(app, 5)).map((r) => [r.stage, r.last_event_type])).toEqual([["shadow", "planned"]]);
  });
});

describe("trinnmaskinen håndheves i databasen (også mot admin)", () => {
  it("en utgivelse starter i shadow uten evidens og krever en planned-hendelse i samme transaksjon", async () => {
    await expect(admin.query("INSERT INTO release_runs (git_sha, change_class, kind, stage) VALUES ($1, 'E0', 'code', 'staging')", [sha("1")])).rejects.toThrow(/starter i shadow/);
    await expect(admin.query("INSERT INTO release_runs (git_sha, change_class, kind, eval_comparison_id) VALUES ($1, 'E0', 'code', $2)", [sha("1"), evc(1)])).rejects.toThrow(/starter i shadow/);
    await expect(admin.query("INSERT INTO release_runs (git_sha, change_class, kind) VALUES ($1, 'E0', 'code')", [sha("1")])).rejects.toThrow(/planned-hendelse/);
    expect((await admin.query("SELECT count(*)::int AS n FROM release_runs")).rows[0].n).toBe(0);
  });
  it("trinn hoppes aldri over, går aldri tilbake, og krever en advanced-hendelse i samme transaksjon; identiteten er uforanderlig; ingenting slettes", async () => {
    await baseline();
    const id = await plan(sha("1"));
    await expect(admin.query("UPDATE release_runs SET stage = 'canary' WHERE release_id = $1", [id])).rejects.toThrow(/hoppes aldri over/);
    await expect(admin.query("UPDATE release_runs SET stage = 'staging' WHERE release_id = $1", [id])).rejects.toThrow(/advanced-hendelse/);
    await expect(admin.query("UPDATE release_runs SET git_sha = $2 WHERE release_id = $1", [id, sha("2")])).rejects.toThrow(/identiteten/);
    await expect(admin.query("UPDATE release_runs SET change_class = 'E2' WHERE release_id = $1", [id])).rejects.toThrow(/identiteten/);
    await expect(admin.query("UPDATE release_runs SET kind = 'code' WHERE release_id = $1", [id])).rejects.toThrow(/identiteten/);
    await expect(admin.query("DELETE FROM release_runs WHERE release_id = $1", [id])).rejects.toThrow(/append_only_table/);
    await expect(admin.query("TRUNCATE release_runs CASCADE")).rejects.toThrow(/append_only_table/);
    // En advanced-hendelse fra en TIDLIGERE transaksjon gjelder ikke (txid): skiftet må skje sammen med hendelsen.
    await admin.query("INSERT INTO release_events (release_id, event_type, stage, actor, evidence) VALUES ($1, 'advanced', 'staging', 'person:x', '{}')", [id]);
    await expect(admin.query("UPDATE release_runs SET stage = 'staging' WHERE release_id = $1", [id])).rejects.toThrow(/advanced-hendelse/);
    await advanceTo(id, 1);
    await expect(admin.query("UPDATE release_runs SET stage = 'shadow' WHERE release_id = $1", [id])).rejects.toThrow(/går aldri tilbake/);
    await expect(admin.query("UPDATE release_runs SET eval_comparison_id = $2 WHERE release_id = $1", [id, evc(9)])).rejects.toThrow(/bundet evidens/);
  });
  it("E3 kan ikke finnes, og klassen kan aldri ligge under typens gulv: databasen svarer likt med `decidePlan` for hver type og klasse", async () => {
    for (const kind of CHANGE_KINDS) {
      for (const change_class of ["E0", "E1", "E2", "E3"] as const) {
        const expected = decidePlan({ git_sha: sha("1"), change_class, kind }).ok;
        const client = await admin.connect();
        let accepted = true;
        try {
          await client.query("BEGIN");
          const r = await client.query("INSERT INTO release_runs (git_sha, change_class, kind) VALUES ($1, $2, $3) RETURNING release_id", [sha("1"), change_class, kind]);
          await client.query("INSERT INTO release_events (release_id, event_type, stage, actor, evidence) VALUES ($1, 'planned', 'shadow', 'person:x', '{}')", [r.rows[0].release_id]);
          await client.query("COMMIT");
        } catch {
          accepted = false;
          await client.query("ROLLBACK");
        } finally {
          client.release();
        }
        expect(accepted, `${kind}/${change_class}`).toBe(expected);
      }
    }
  });
});

describe("append-only og hash-kjede", () => {
  it("databasen eier seq, at og txid; UPDATE/DELETE/TRUNCATE nektes; tuklet evidens oppdages av begge kontrollene og stanser trinnskifter", async () => {
    await baseline();
    const id = await plan(sha("1"));
    await admin.query("INSERT INTO release_events (release_id, event_type, stage, actor, evidence, at, txid) VALUES ($1, 'refused', 'staging', 'person:x', '{}', '2000-01-01', 1)", [id]);
    const row = (await admin.query("SELECT extract(year FROM at)::int AS y, txid::int AS t FROM release_events ORDER BY seq DESC LIMIT 1")).rows[0];
    expect(row.y).toBeGreaterThan(2000);
    expect(row.t).not.toBe(1);
    for (const sql of ["UPDATE release_events SET actor = 'person:y'", "DELETE FROM release_events", "TRUNCATE release_events", "UPDATE release_manifests SET health = 'unhealthy'", "DELETE FROM release_manifests", "TRUNCATE release_manifests"]) {
      await expect(admin.query(sql), sql).rejects.toThrow(/append_only_table/);
    }
    expect((await verifyReleaseChain(admin)).ok).toBe(true);
    await admin.query("ALTER TABLE release_events DISABLE TRIGGER release_events_no_update_delete");
    await admin.query("UPDATE release_events SET evidence = '{\"tuklet\":1}' WHERE seq = 2");
    await admin.query("ALTER TABLE release_events ENABLE TRIGGER release_events_no_update_delete");
    expect(await verifyReleaseChain(admin)).toMatchObject({ ok: false, broken_seq: 2 });
    const refused = await writeAdvance(admin, ACTOR, id, input());
    expect(refused).toMatchObject({ ok: false, reasons: ["register_chain_broken"] });
    expect((await getRelease(admin, id))!.stage).toBe("shadow");
  });
  it("et endret manifest (avtrykket stemmer ikke med kjeden) oppdages", async () => {
    await baseline();
    await admin.query("ALTER TABLE release_manifests DISABLE TRIGGER release_manifests_no_update_delete");
    await admin.query("UPDATE release_manifests SET config_hash = $1", ["e".repeat(64)]);
    await admin.query("ALTER TABLE release_manifests ENABLE TRIGGER release_manifests_no_update_delete");
    expect(await verifyReleaseChain(admin)).toMatchObject({ ok: false, broken_manifest_seq: expect.any(Number) });
  });
  it("et SLETTET manifest (kjedehendelsen står igjen) oppdages: en usunn dom kan ikke fjernes i det stille, og ingen trinn går", async () => {
    await baseline(sha("0"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("0"), { health: "unhealthy", lkg: false }))).toMatchObject({ ok: true });
    const id = await plan(sha("1"));
    await admin.query("ALTER TABLE release_manifests DISABLE TRIGGER release_manifests_no_update_delete");
    await admin.query("DELETE FROM release_manifests WHERE health = 'unhealthy'");
    await admin.query("ALTER TABLE release_manifests ENABLE TRIGGER release_manifests_no_update_delete");
    expect(await verifyReleaseChain(admin)).toMatchObject({ ok: false, broken_manifest_seq: expect.any(Number) });
    const refused = await writeAdvance(admin, ACTOR, id, input());
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { reasons: string[] }).reasons).toContain("register_chain_broken");
    expect((await getRelease(admin, id))!.stage).toBe("shadow");
  });
  it("TypeScript-kontrollen står på egne ben: selv om SQL-funksjonen blir svekket, oppdages tuklet evidens", async () => {
    await baseline();
    const original = (await admin.query("SELECT pg_get_functiondef('public.release_events_verify()'::regprocedure) AS def")).rows[0]!["def"] as string;
    try {
      await admin.query("CREATE OR REPLACE FUNCTION release_events_verify() RETURNS bigint LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS 'SELECT NULL::bigint'");
      await admin.query("ALTER TABLE release_events DISABLE TRIGGER release_events_no_update_delete");
      await admin.query("UPDATE release_events SET evidence = evidence || ' '");
      await admin.query("ALTER TABLE release_events ENABLE TRIGGER release_events_no_update_delete");
      expect(await verifyReleaseChain(admin)).toMatchObject({ ok: false, broken_seq: 1 });
    } finally {
      await admin.query(original);
    }
  });
  it("et avslått forslag lagrer KUN lukkede verdier: fritekst blir `ukjent` og havner aldri i den uforanderlige loggen", async () => {
    await writeRefusedPlan(admin, ACTOR, { git_sha: "ikke en sha; DROP", change_class: "E9", kind: "hva som helst", reasons: ["e3_forbidden", "En fri setning med mellomrom", "kind_unknown"] });
    const [event] = await events();
    expect(event).toMatchObject({ event_type: "refused", evidence: { git_sha: "ukjent", change_class: "ukjent", kind: "ukjent", reasons: ["e3_forbidden", "kind_unknown"] } });
    expect(JSON.stringify(event)).not.toMatch(/DROP|fri setning|hva som helst/);
  });
  it("databasen selv nekter en usunn LKG-rad og et manifest uten gyldige image-id-er", async () => {
    const values = (images: string, health: string, lkg: boolean) => [sha("1"), images, "c".repeat(64), "288_x", health, lkg];
    const sql = "INSERT INTO release_manifests (git_sha, images, config_hash, migration_head, health, lkg) VALUES ($1, $2::jsonb, $3, $4, $5, $6)";
    await expect(admin.query(sql, values(JSON.stringify(IMAGES), "unhealthy", true))).rejects.toThrow(/release_manifests_lkg_healthy_ck/);
    for (const bad of ["{}", "[]", '{"api":1}', '{"api":"sha256:abc"}', `{"api":"${"a".repeat(64)}"}`]) {
      await expect(admin.query(sql, values(bad, "healthy", false)), bad).rejects.toThrow(/release_manifests_images_ck/);
    }
  });
});

describe("flyten: plan -> trinn -> canary-evidens -> full, med avslag i kjeden", () => {
  it("E1 prompt går alle trinnene kun med review, LKG, registrert og frisk canary; avslag står i kjeden med årsak; tørrkjøring skriver ingenting", async () => {
    await baseline();
    const id = await plan(sha("1"), "E1", "prompt");
    const before = (await events()).length;
    const dry = await assessAdvance(app, (await getRelease(app, id))!, input());
    expect(dry.decision).toMatchObject({ allowed: false, reasons: ["independent_review_missing"] });
    expect((await events()).length).toBe(before);
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["independent_review_missing"] });
    expect((await events()).at(-1)).toMatchObject({ event_type: "refused", stage: "staging", evidence: { action: "advance", reasons: ["independent_review_missing"], source: "release_cli", tenant_id: ACTOR.tenant_id } });
    await advanceTo(id, 1, 1, { review_ref: "pr-170" });
    await advanceTo(id, 1);
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["canary_not_recorded"] });
    // En sunn dom registrert FØR canary-utrullingen beviser ingenting om canary.
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    expect(await writeDeploy(admin, ACTOR, id, "canary")).toEqual({ ok: true, authorized: true });
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["canary_health_missing"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    await advanceTo(id, 1);
    expect(await getRelease(admin, id)).toMatchObject({ stage: "full", eval_comparison_id: evc(1), review_ref: "pr-170" });
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["already_full"] });
    expect((await verifyReleaseChain(admin)).ok).toBe(true);
    const advanced = (await events()).filter((e) => e.event_type === "advanced");
    expect(advanced.map((e) => e.stage)).toEqual(["staging", "canary", "full"]);
    expect(advanced[2]!.evidence).toMatchObject({ from: "canary", to: "full", lkg_git_sha: sha("0"), constitution: { version: 1 }, eval_comparison_id: evc(1), review_attested: "pr-170" });
  });
  it("et E3-forslag avvises og står i kjeden uten utgivelse", async () => {
    await writeRefusedPlan(admin, ACTOR, { git_sha: sha("3"), change_class: "E3", kind: "code", reasons: ["e3_forbidden"] });
    expect(await events()).toMatchObject([{ event_type: "refused", stage: null, evidence: { action: "plan", change_class: "E3" } }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM release_runs")).rows[0].n).toBe(0);
    expect((await verifyReleaseChain(admin)).ok).toBe(true);
  });
  it("eval-evidensen bindes én gang: en annen sammenligning nektes, og samme sammenligning kan ikke bære to utgivelser", async () => {
    await baseline();
    const first = await plan(sha("1"));
    const second = await plan(sha("2"));
    await advanceTo(first, 1, 7);
    expect(await writeAdvance(admin, ACTOR, first, input({ cmp: 8 }))).toMatchObject({ ok: false, reasons: ["evals_not_passed", "eval_mismatch"] });
    expect(await writeAdvance(admin, ACTOR, second, input({ cmp: 7 }))).toMatchObject({ ok: false, reasons: ["evals_not_passed", "eval_already_used"] });
    await expect(admin.query("UPDATE release_runs SET eval_comparison_id = $2 WHERE release_id = $1", [second, evc(7)])).rejects.toThrow(/release_runs_eval_once/);
  });
  it("review-referansen bindes én gang, og en ugyldig referanse godtas aldri", async () => {
    await baseline();
    const id = await plan(sha("1"), "E1", "prompt");
    expect(await writeAdvance(admin, ACTOR, id, input({ review_ref: "med mellomrom" }))).toMatchObject({ ok: false, reasons: ["independent_review_missing", "review_ref_invalid"] });
    await advanceTo(id, 1, 1, { review_ref: "pr-1" });
    expect(await writeAdvance(admin, ACTOR, id, input({ review_ref: "pr-2" }))).toMatchObject({ ok: false, reasons: ["review_ref_mismatch"] });
    await advanceTo(id, 1, 1, { review_ref: "pr-1" });
    expect((await getRelease(admin, id))!.review_ref).toBe("pr-1");
  });
  it("etter en tilbakerulling eller en dårlig helsedom går utgivelsen aldri videre", async () => {
    await baseline();
    const rolled = await plan(sha("1"));
    const sick = await plan(sha("2"));
    expect(await writeRollback(admin, ACTOR, rolled, "owner_decision")).toEqual({ ok: true });
    expect(await writeRollback(admin, ACTOR, rolled, "fordi jeg sier det")).toEqual({ ok: false, reasons: ["rollback_reason_invalid"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { release_id: sick, health: "unhealthy", lkg: false }))).toMatchObject({ ok: true });
    expect(await writeAdvance(admin, ACTOR, rolled, input())).toMatchObject({ ok: false, reasons: ["release_rolled_back"] });
    expect(await writeAdvance(admin, ACTOR, sick, input({ cmp: 2 }))).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
  });
  it("en utrulling registeret ikke har autorisert registreres (og teller), men er aldri canary-evidens; shadow er ikke en utrulling", async () => {
    await baseline();
    const id = await plan(sha("1"), "E1", "prompt");
    expect(await writeDeploy(admin, ACTOR, id, "canary")).toEqual({ ok: true, authorized: false });
    expect(await writeDeploy(admin, ACTOR, id, "shadow")).toEqual({ ok: false, reasons: ["deploy_stage_invalid"] });
    await advanceTo(id, 2, 1, { review_ref: "pr-1" });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["canary_not_recorded"] });
  });
  it("manifest: bundet til utgivelsens commit, LKG kun for en utgivelse i `full` som ikke er rullet tilbake, og ukjent utgivelse avvises", async () => {
    await baseline();
    const id = await plan(sha("1"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { release_id: id, lkg: false }))).toEqual({ ok: false, reasons: ["manifest_sha_mismatch"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toEqual({ ok: false, reasons: ["lkg_requires_full_release"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: "00000000-0000-0000-0000-000000000000", lkg: false }))).toEqual({ ok: false, reasons: ["release_unknown"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, health: "unhealthy" }))).toEqual({ ok: false, reasons: ["lkg_requires_healthy"] });
    expect(await writeAdvance(admin, ACTOR, "00000000-0000-0000-0000-000000000000", input())).toEqual({ ok: false, reasons: ["release_unknown"] });
    await advanceTo(id, 3);
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toMatchObject({ ok: true });
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("1"));
    await writeRollback(admin, ACTOR, id, "error_spike");
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toEqual({ ok: false, reasons: ["lkg_rolled_back"] });
  });
});

describe("last-known-good", () => {
  it("uten LKG nektes trinnet; kandidatens egen commit teller aldri; en senere dårlig dom eller tilbakerulling fjerner den", async () => {
    await baseline(sha("1"));
    const id = await plan(sha("1"));
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["last_known_good_missing"] });
    await baseline(sha("0"));
    expect((await currentLkg(admin, sha("1")))!.git_sha).toBe(sha("0"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("0"), { health: "unhealthy", lkg: false }))).toMatchObject({ ok: true });
    expect(await currentLkg(admin, sha("1"))).toBeNull();
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["last_known_good_missing"] });
    await baseline(sha("0"));
    expect((await currentLkg(admin, sha("1")))!.git_sha).toBe(sha("0"));
    const other = await plan(sha("0"));
    await writeRollback(admin, ACTOR, other, "latency_breach");
    expect(await currentLkg(admin, sha("1"))).toBeNull();
  });
  it("en grunnlinje kan ikke merke en kandidat under utgivelse som LKG (uprøvd kandidat); uten LKG-merke, etter `full` eller etter tilbakerulling går det", async () => {
    await baseline(sha("0"));
    const id = await plan(sha("1"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")))).toEqual({ ok: false, reasons: ["lkg_sha_has_open_release"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { lkg: false }))).toMatchObject({ ok: true });
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("0"));
    await advanceTo(id, 2);
    // Ikke bare i `shadow`: også i `canary` er commiten uprøvd.
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")))).toEqual({ ok: false, reasons: ["lkg_sha_has_open_release"] });
    await advanceTo(id, 1);
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")))).toMatchObject({ ok: true });
  });
  it("en tilbakerullet commit kan ikke merkes LKG ved å utelate `--release`: den må gjennom en ny utgivelse til `full`", async () => {
    await baseline(sha("0"));
    const bad = await plan(sha("2"));
    await writeRollback(admin, ACTOR, bad, "health_check_failed");
    expect(await writeManifest(admin, ACTOR, manifest(sha("2")))).toEqual({ ok: false, reasons: ["lkg_sha_rolled_back"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { release_id: bad }))).toEqual({ ok: false, reasons: ["lkg_requires_full_release"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { lkg: false }))).toMatchObject({ ok: true });
    const again = await plan(sha("2"));
    await advanceTo(again, 3, 2);
    expect(await writeManifest(admin, ACTOR, manifest(sha("2")))).toEqual({ ok: false, reasons: ["lkg_sha_rolled_back"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { release_id: again }))).toMatchObject({ ok: true });
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("2"));
  });
  it("en dom som ikke er sunn for commiten stopper trinnet også uten `--release`; bare en senere sunn dom PÅ utgivelsen opphever den", async () => {
    await baseline(sha("0"));
    const id = await plan(sha("1"));
    for (const health of ["unhealthy", "unknown"] as const) {
      expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { health, lkg: false }))).toMatchObject({ ok: true });
      expect(await writeAdvance(admin, ACTOR, id, input()), health).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
    }
    // En sunn dom uten `--release` opphever ikke (den kan ikke bevise noe om utgivelsen).
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { lkg: false }))).toMatchObject({ ok: true });
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: true });
    // Og en usunn dom etter det stopper igjen, selv om den siste PÅ utgivelsen var sunn.
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { health: "unhealthy", lkg: false }))).toMatchObject({ ok: true });
    expect(await writeAdvance(admin, ACTOR, id, input())).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
    // Dommen for en ANNEN commit angår ikke denne utgivelsen.
    const other = await plan(sha("3"));
    expect(await writeAdvance(admin, ACTOR, other, input({ cmp: 3 }))).toMatchObject({ ok: true });
  });
  it("en rå manifestrad uten kjedehendelse er ikke LKG", async () => {
    await admin.query("INSERT INTO release_manifests (git_sha, images, config_hash, migration_head, health, lkg) VALUES ($1, $2::jsonb, $3, '288_x', 'healthy', true)", [sha("0"), JSON.stringify(IMAGES), "c".repeat(64)]);
    expect(await currentLkg(admin, null)).toBeNull();
  });
});

describe("budsjettet telles fra registeret", () => {
  const ONE_PER_HOUR = { max_deploys_per_day: 3, max_deploys_per_hour: 1, max_auto_merges_per_day: 5 };
  it("1 deploy per time: canary bruker plassen; `full`, en annen utgivelses canary og (porten vurderer budsjettet på ALLE trinnskifter) selv shadow->staging må vente", async () => {
    await baseline();
    const first = await plan(sha("1"));
    const second = await plan(sha("2"));
    const third = await plan(sha("3"));
    const caps: AdvanceInput["constitution"] = { verified: true, version: 1, digest: "d".repeat(64), caps: ONE_PER_HOUR };
    await advanceTo(second, 1, 2, { constitution: caps }); // shadow -> staging er ikke produksjon og bruker ingen plass
    await advanceTo(first, 2, 1, { constitution: caps }); // staging -> canary bruker timens plass
    expect(await writeAdvance(admin, ACTOR, first, input({ caps: ONE_PER_HOUR }))).toMatchObject({ ok: false, reasons: ["deploy_hour_budget_exhausted"] });
    expect(await writeAdvance(admin, ACTOR, second, input({ caps: ONE_PER_HOUR, cmp: 2 }))).toMatchObject({ ok: false, reasons: ["deploy_hour_budget_exhausted"] });
    expect(await writeAdvance(admin, ACTOR, third, input({ caps: ONE_PER_HOUR, cmp: 3 }))).toMatchObject({ ok: false, reasons: ["deploy_hour_budget_exhausted"] });
    // En utrulling utført utenom autorisasjonen teller likevel i budsjettet.
    await writeDeploy(admin, ACTOR, second, "canary");
    await writeDeploy(admin, ACTOR, third, "canary");
    const dry = await assessAdvance(app, (await getRelease(app, first))!, input({ caps: ONE_PER_HOUR }));
    expect(dry.usage).toMatchObject({ deploys_this_hour: 3, deploys_today: 3 });
  });
  it("to samtidige trinnskifter kan ikke begge få den siste plassen (én rådgivende lås for hele registeret)", async () => {
    await baseline();
    const a = await plan(sha("1"));
    const b = await plan(sha("2"));
    await advanceTo(a, 1, 1);
    await advanceTo(b, 1, 2);
    // Deterministisk overlapp: testen holder registerlåsen selv. Uten lås i skriveren ville kallene fullføre mens den holdes (og kunne bruke samme plass to ganger).
    const holder = await admin.connect();
    let settled = 0;
    let pending: Promise<Awaited<ReturnType<typeof writeAdvance>>[]>;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext('jarvis_release_register'))");
      const calls = [
        writeAdvance(admin, ACTOR, a, input({ caps: ONE_PER_HOUR, cmp: 1 })),
        writeAdvance(admin, ACTOR, b, input({ caps: ONE_PER_HOUR, cmp: 2 }))
      ].map((p) => p.finally(() => { settled += 1; }));
      pending = Promise.all(calls);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBe(0);
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    const both = await pending;
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok).map((r) => (r.ok ? [] : r.reasons))).toEqual([["deploy_hour_budget_exhausted"]]);
  });
});
