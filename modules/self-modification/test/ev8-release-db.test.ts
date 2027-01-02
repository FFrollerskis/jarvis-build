import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import {
  CHANGE_KINDS, NEXT_STAGE, assessAdvance, currentLkg, decidePlan, getRelease, listReleases, manifestDigest, releaseSchemaPresent, verifyReleaseChain,
  type AdvanceInput, type ManifestContent, type ReleaseClass, type SystemSignals
} from "../src/index.ts";
import { writeAbandon, writeAdvance, writeDeploy, writeManifest, writePlan, writeRefusedPlan, writeRollback, type ReleaseActor } from "../src/evolution/release-writer.ts";

/**
 * WP-EV8 del a: registeret mot EKTE Postgres (alle migrasjoner). `admin` er eierens CLI-rolle; `app` er runtime-rollen (jarvis_app), som kun skal kunne lese. Trinnmaskinen håndheves også i databasen.
 */
let admin: pg.Pool;
let app: pg.Pool;
let port: number;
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
  expected_to: over.expected_to ?? "staging",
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
  port = leased.port;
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
  const planned = await writePlan(admin, ACTOR, decision);
  if (!planned.ok) throw new Error(`plan:${planned.reasons.join(",")}`);
  return planned.release_id;
}
async function baseline(git_sha = sha("0"), manualBaseline = false): Promise<void> {
  expect(await writeManifest(admin, ACTOR, manifest(git_sha), { manualBaseline })).toMatchObject({ ok: true });
}
/** Ett trinnskifte mot det NESTE trinnet slik registeret står nå (`--to`). */
async function step(id: string, over: Parameters<typeof input>[0] = {}): ReturnType<typeof writeAdvance> {
  const run = await getRelease(admin, id);
  return writeAdvance(admin, ACTOR, id, input({ expected_to: run === null ? "staging" : (NEXT_STAGE[run.stage] ?? "full"), ...over }));
}
/** En utgivelse i `full` med registrert autorisert utrulling til `full` (kravet før `--release --lkg`). */
async function toFullDeployed(git_sha: string, cmp = 1): Promise<string> {
  const id = await plan(git_sha);
  await advanceTo(id, 3, cmp);
  expect(await writeDeploy(admin, ACTOR, id, "full")).toEqual({ ok: true, authorized: true });
  return id;
}
const events = async (): Promise<Array<{ event_type: string; stage: string | null; evidence: Record<string, unknown> }>> =>
  (await admin.query("SELECT event_type, stage, evidence::jsonb AS evidence FROM release_events ORDER BY seq")).rows as Array<{ event_type: string; stage: string | null; evidence: Record<string, unknown> }>;
const advanceTo = async (id: string, times: number, cmp = 1, over: Partial<AdvanceInput> = {}): Promise<void> => {
  for (let i = 0; i < times; i++) {
    const r = await step(id, { ...over, cmp });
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
    const refused = await step(id);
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
    const refused = await step(id);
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
  it("en ekstra manifesthendelse for samme rad gir brutt kjede og ingen sist kjent god fra raden", async () => {
    await baseline(sha("0"));
    await baseline(sha("1"), true);
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("1"));
    const id = await plan(sha("2"));
    // En kopi av registreringshendelsen settes inn av admin. Selve hendelseskjeden er intakt (databasen regner hashen), så kun manifestkontrollene kan fange den.
    const extra = await admin.query(
      `INSERT INTO release_events (release_id, event_type, stage, actor, evidence)
       SELECT release_id, event_type, stage, actor, evidence FROM release_events WHERE event_type = 'manifest' AND evidence::jsonb->>'git_sha' = $1
       RETURNING (evidence::jsonb->>'manifest_seq')::int AS manifest_seq`,
      [sha("1")]
    );
    expect(extra.rows).toHaveLength(1);
    expect(await verifyReleaseChain(admin)).toMatchObject({ ok: false, broken_seq: null, broken_manifest_seq: extra.rows[0]!["manifest_seq"] });
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("0"));
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["register_chain_broken"] });
    expect((await getRelease(admin, id))!.stage).toBe("shadow");
  });
  it("en manifesthendelse med en annen utgivelses-id enn raden gir brutt kjede og ingen sist kjent god fra raden", async () => {
    await baseline(sha("0"));
    const id = await plan(sha("2"));
    // Admin setter inn en manifestrad uten utgivelse og en hendelse med riktig avtrykk. `eventReleaseId` er det eneste som skiller de to tilfellene.
    const insertPair = async (git_sha: string, eventReleaseId: string | null): Promise<number> => {
      const content = manifest(git_sha);
      const row = await admin.query(
        "INSERT INTO release_manifests (git_sha, images, config_hash, migration_head, health, lkg) VALUES ($1, $2::jsonb, $3, $4, $5, $6) RETURNING manifest_seq::int AS manifest_seq",
        [content.git_sha, JSON.stringify(content.images), content.config_hash, content.migration_head, content.health, content.lkg]
      );
      const manifest_seq = row.rows[0]!["manifest_seq"] as number;
      await admin.query("INSERT INTO release_events (release_id, event_type, actor, evidence) VALUES ($1, 'manifest', 'person:x', $2)",
        [eventReleaseId, JSON.stringify({ manifest_seq, manifest_digest: manifestDigest(content), git_sha, health: content.health, lkg: content.lkg })]);
      return manifest_seq;
    };
    await insertPair(sha("3"), null); // kontroll: samme innsetting med lik utgivelses-id (ingen) godtas
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("3"));
    expect((await verifyReleaseChain(admin)).ok).toBe(true);
    const tampered = await insertPair(sha("1"), id);
    expect(await verifyReleaseChain(admin)).toMatchObject({ ok: false, broken_seq: null, broken_manifest_seq: tampered });
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("3"));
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
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["independent_review_missing"] });
    expect((await events()).at(-1)).toMatchObject({ event_type: "refused", stage: "staging", evidence: { action: "advance", reasons: ["independent_review_missing"], source: "release_cli", tenant_id: ACTOR.tenant_id } });
    await advanceTo(id, 1, 1, { review_ref: "pr-170" });
    await advanceTo(id, 1);
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["canary_not_recorded"] });
    // En sunn dom registrert FØR canary-utrullingen beviser ingenting om canary.
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    expect(await writeDeploy(admin, ACTOR, id, "canary")).toEqual({ ok: true, authorized: true });
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["canary_health_missing"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    await advanceTo(id, 1);
    expect(await getRelease(admin, id)).toMatchObject({ stage: "full", eval_comparison_id: evc(1), review_ref: "pr-170" });
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["already_full"] });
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
    expect(await step(first, { cmp: 8 })).toMatchObject({ ok: false, reasons: ["evals_not_passed", "eval_mismatch"] });
    expect(await step(second, { cmp: 7 })).toMatchObject({ ok: false, reasons: ["evals_not_passed", "eval_already_used"] });
    await expect(admin.query("UPDATE release_runs SET eval_comparison_id = $2 WHERE release_id = $1", [second, evc(7)])).rejects.toThrow(/release_runs_eval_once/);
  });
  it("review-referansen bindes én gang, og en ugyldig referanse godtas aldri", async () => {
    await baseline();
    const id = await plan(sha("1"), "E1", "prompt");
    expect(await step(id, { review_ref: "med mellomrom" })).toMatchObject({ ok: false, reasons: ["independent_review_missing", "review_ref_invalid"] });
    await advanceTo(id, 1, 1, { review_ref: "pr-1" });
    expect(await step(id, { review_ref: "pr-2" })).toMatchObject({ ok: false, reasons: ["review_ref_mismatch"] });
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
    expect(await step(rolled)).toMatchObject({ ok: false, reasons: ["release_rolled_back"] });
    expect(await step(sick, { cmp: 2 })).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
  });
  it("en utrulling registeret ikke har autorisert registreres (og teller), men er aldri canary-evidens; shadow er ikke en utrulling", async () => {
    await baseline();
    const id = await plan(sha("1"), "E1", "prompt");
    expect(await writeDeploy(admin, ACTOR, id, "canary")).toEqual({ ok: true, authorized: false });
    expect(await writeDeploy(admin, ACTOR, id, "shadow")).toEqual({ ok: false, reasons: ["deploy_stage_invalid"] });
    await advanceTo(id, 2, 1, { review_ref: "pr-1" });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["canary_not_recorded"] });
  });
  it("manifest: bundet til utgivelsens commit, LKG kun for en utgivelse i `full` som ikke er rullet tilbake, og ukjent utgivelse avvises", async () => {
    await baseline();
    const id = await plan(sha("1"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { release_id: id, lkg: false }))).toEqual({ ok: false, reasons: ["manifest_sha_mismatch"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toEqual({ ok: false, reasons: ["lkg_requires_full_release"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: "00000000-0000-0000-0000-000000000000", lkg: false }))).toEqual({ ok: false, reasons: ["release_unknown"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, health: "unhealthy" }))).toEqual({ ok: false, reasons: ["lkg_requires_healthy"] });
    expect(await step("00000000-0000-0000-0000-000000000000")).toEqual({ ok: false, reasons: ["release_unknown"] });
    await advanceTo(id, 3);
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toEqual({ ok: false, reasons: ["lkg_requires_authorized_full_deploy"] });
    expect(await writeDeploy(admin, ACTOR, id, "full")).toEqual({ ok: true, authorized: true });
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
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["last_known_good_missing"] });
    await baseline(sha("0"), true);
    expect((await currentLkg(admin, sha("1")))!.git_sha).toBe(sha("0"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("0"), { health: "unhealthy", lkg: false }))).toMatchObject({ ok: true });
    expect(await currentLkg(admin, sha("1"))).toBeNull();
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["last_known_good_missing"] });
    await baseline(sha("0"), true);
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
    // Ferdig i `full` er commiten ikke lenger uprøvd, men en grunnlinje for den tar likevel ikke stille over: sha0 er fortsatt gjeldende LKG, så bryteren kreves.
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")))).toEqual({ ok: false, reasons: ["lkg_manual_baseline_required"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")), { manualBaseline: true })).toMatchObject({ ok: true });
  });
  it("en tilbakerullet commit kan ikke merkes LKG ved å utelate `--release`: den må gjennom en ny utgivelse til `full`", async () => {
    await baseline(sha("0"));
    const bad = await plan(sha("2"));
    await writeRollback(admin, ACTOR, bad, "health_check_failed");
    expect(await writeManifest(admin, ACTOR, manifest(sha("2")))).toEqual({ ok: false, reasons: ["lkg_sha_rolled_back"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { release_id: bad }))).toEqual({ ok: false, reasons: ["lkg_requires_full_release"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { lkg: false }))).toMatchObject({ ok: true });
    const again = await toFullDeployed(sha("2"), 2);
    expect(await writeManifest(admin, ACTOR, manifest(sha("2")), { manualBaseline: true })).toEqual({ ok: false, reasons: ["lkg_sha_rolled_back"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { release_id: again }))).toMatchObject({ ok: true });
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("2"));
  });
  it("en dom som ikke er sunn for commiten stopper trinnet også uten `--release`; bare en senere sunn dom PÅ utgivelsen opphever den", async () => {
    await baseline(sha("0"));
    const id = await plan(sha("1"));
    for (const health of ["unhealthy", "unknown"] as const) {
      expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { health, lkg: false }))).toMatchObject({ ok: true });
      expect(await step(id), health).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
    }
    // En sunn dom uten `--release` opphever ikke (den kan ikke bevise noe om utgivelsen).
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { lkg: false }))).toMatchObject({ ok: true });
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id, lkg: false }))).toMatchObject({ ok: true });
    expect(await step(id)).toMatchObject({ ok: true });
    // Og en usunn dom etter det stopper igjen, selv om den siste PÅ utgivelsen var sunn.
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { health: "unhealthy", lkg: false }))).toMatchObject({ ok: true });
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["release_unhealthy"] });
    // Dommen for en ANNEN commit angår ikke denne utgivelsen.
    const other = await plan(sha("3"));
    expect(await step(other, { cmp: 3 })).toMatchObject({ ok: true });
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
    expect(await step(first, { caps: ONE_PER_HOUR })).toMatchObject({ ok: false, reasons: ["deploy_hour_budget_exhausted"] });
    expect(await step(second, { caps: ONE_PER_HOUR, cmp: 2 })).toMatchObject({ ok: false, reasons: ["deploy_hour_budget_exhausted"] });
    expect(await step(third, { caps: ONE_PER_HOUR, cmp: 3 })).toMatchObject({ ok: false, reasons: ["deploy_hour_budget_exhausted"] });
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
        writeAdvance(admin, ACTOR, a, input({ caps: ONE_PER_HOUR, cmp: 1, expected_to: "canary" })),
        writeAdvance(admin, ACTOR, b, input({ caps: ONE_PER_HOUR, cmp: 2, expected_to: "canary" }))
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

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Regler som gjelder COMMITEN (ikke bare én utgivelse), forlating, LKG-krav og budsjettet mot databasen
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
const CAPS_ONE_AUTO_MERGE = { max_deploys_per_day: 20, max_deploys_per_hour: 10, max_auto_merges_per_day: 1 };
const reasonsOf = (r: Awaited<ReturnType<typeof writeAdvance>>): readonly string[] => (r.ok ? [] : r.reasons);
const releaseCount = async (): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM release_runs")).rows[0].n as number;
/** Kjører `sql` med en egen advanced-hendelse i samme transaksjon (slik en admin kunne prøvd å flytte trinnet). */
async function advanceBehindTheRegister(id: string, stage: string): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO release_events (release_id, event_type, stage, actor, evidence) VALUES ($1, 'advanced', $2, 'person:x', '{}')", [id, stage]);
    await client.query("UPDATE release_runs SET stage = $2 WHERE release_id = $1", [id, stage]);
    await client.query("COMMIT");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

describe("en tilbakerulling gjelder commiten, ikke bare den ene utgivelsen", () => {
  it("en tilbakerulling av en ANNEN utgivelse av samme commit, registrert etter planen, stopper trinn og autorisasjon; en utgivelse planlagt etterpå går videre", async () => {
    await baseline();
    const first = await toFullDeployed(sha("1"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: first }))).toMatchObject({ ok: true });
    const second = await plan(sha("1")); // `first` er ferdig, så en ny kan planlegges
    await advanceTo(second, 1, 2);
    expect(await writeRollback(admin, ACTOR, first, "security_alarm")).toEqual({ ok: true });
    expect(await step(second, { cmp: 2 })).toMatchObject({ ok: false, reasons: ["release_rolled_back"] });
    expect((await getRelease(admin, second))!.stage).toBe("staging");
    expect(await writeDeploy(admin, ACTOR, second, "staging")).toEqual({ ok: true, authorized: false });
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("0")); // commiten er ikke lenger sist kjent god
    // En utgivelse planlagt ETTER tilbakerullingen er et nytt forsøk og går videre.
    const third = await plan(sha("1"));
    expect(await step(third, { cmp: 3 })).toMatchObject({ ok: true });
  });
  it("en utgivelse som var ferdig i `full` før en søskenutgivelse ble rullet tilbake, kan ikke lenger merkes LKG", async () => {
    await baseline();
    const first = await toFullDeployed(sha("1"));
    const second = await toFullDeployed(sha("1"), 2);
    expect(await writeRollback(admin, ACTOR, first, "error_spike")).toEqual({ ok: true });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: second }))).toEqual({ ok: false, reasons: ["lkg_rolled_back"] });
  });
  it("databasen nekter selv trinnskiftet (også for en admin med egen advanced-hendelse) for en commit rullet tilbake etter planen, og for en forlatt utgivelse", async () => {
    await baseline();
    const first = await toFullDeployed(sha("1"));
    const second = await plan(sha("1"));
    await writeRollback(admin, ACTOR, first, "owner_decision");
    await expect(advanceBehindTheRegister(second, "staging")).rejects.toThrow(/rullet tilbake etter at denne utgivelsen ble planlagt/);
    const closed = await plan(sha("2"));
    expect(await writeAbandon(admin, ACTOR, closed)).toEqual({ ok: true });
    await expect(advanceBehindTheRegister(closed, "staging")).rejects.toThrow(/forlatt utgivelse går aldri videre/);
    // Kontroll: uten noen av delene tillater databasen skiftet med hendelsen i samme transaksjon.
    const open = await plan(sha("3"));
    await advanceBehindTheRegister(open, "staging");
    expect((await getRelease(admin, open))!.stage).toBe("staging");
  });
  it("en tilbakerulling registrert FØR planen gjelder ikke utgivelsen i databasen heller", async () => {
    await baseline();
    const first = await plan(sha("1"));
    await writeRollback(admin, ACTOR, first, "owner_decision");
    const second = await plan(sha("1"));
    await advanceBehindTheRegister(second, "staging");
    expect((await getRelease(admin, second))!.stage).toBe("staging");
  });
});

describe("en ny utgivelse av en commit registeret kjenner", () => {
  it("nektes mens en annen står åpen (avslaget står i kjeden); en annen commit berøres ikke", async () => {
    await plan(sha("1"));
    const again = await writePlan(admin, ACTOR, decidePlan({ git_sha: sha("1"), change_class: "E0", kind: "config" }) as never);
    expect(again).toEqual({ ok: false, reasons: ["sha_has_open_release"] });
    expect(await releaseCount()).toBe(1);
    expect((await events()).at(-1)).toMatchObject({ event_type: "refused", stage: null, evidence: { action: "plan", git_sha: sha("1"), reasons: ["sha_has_open_release"] } });
    await plan(sha("2"));
    expect(await releaseCount()).toBe(2);
  });
  it("kan aldri få lavere klasse enn en tidligere utgivelse av samme commit - heller ikke når den er forlatt eller tilbakerullet", async () => {
    const e2 = await plan(sha("1"), "E2", "schema");
    expect(await writeAbandon(admin, ACTOR, e2)).toEqual({ ok: true });
    const lower = await writePlan(admin, ACTOR, decidePlan({ git_sha: sha("1"), change_class: "E0", kind: "config" }) as never);
    expect(lower).toEqual({ ok: false, reasons: ["sha_requires_at_least_e2"] });
    const e1 = await plan(sha("2"), "E1", "prompt");
    await writeRollback(admin, ACTOR, e1, "eval_regression");
    const lowerToo = await writePlan(admin, ACTOR, decidePlan({ git_sha: sha("2"), change_class: "E0", kind: "code" }) as never);
    expect(lowerToo).toEqual({ ok: false, reasons: ["sha_requires_at_least_e1"] });
    await plan(sha("1"), "E2", "schema");
    await plan(sha("2"), "E1", "code");
  });
});

describe("forlating: lukker uten å merke commiten dårlig, kun uten canary/full-utrulling og under `full`", () => {
  it("forlatt utgivelse går aldri videre, autoriserer ingen utrulling og kan ikke forlates igjen; commiten sperres ikke", async () => {
    await baseline();
    const id = await plan(sha("1"));
    await advanceTo(id, 1);
    expect(await writeDeploy(admin, ACTOR, id, "staging")).toEqual({ ok: true, authorized: true }); // staging er ikke produksjon
    expect(await writeAbandon(admin, ACTOR, id)).toEqual({ ok: true });
    expect((await events()).at(-1)).toMatchObject({ event_type: "abandoned", stage: "staging", evidence: { git_sha: sha("1"), source: "release_cli" } });
    expect(await step(id)).toMatchObject({ ok: false, reasons: ["release_abandoned"] });
    expect(await writeDeploy(admin, ACTOR, id, "staging")).toEqual({ ok: true, authorized: false });
    expect(await writeAbandon(admin, ACTOR, id)).toEqual({ ok: false, reasons: ["release_abandoned"] });
    expect((await verifyReleaseChain(admin)).ok).toBe(true);
    // Grunnlinje for commiten er nå mulig (den er ikke lenger «under vei»), men krever bryteren siden en annen commit er LKG.
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")))).toEqual({ ok: false, reasons: ["lkg_manual_baseline_required"] });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")), { manualBaseline: true })).toMatchObject({ ok: true });
    // Og en ny utgivelse av commiten kan planlegges.
    await plan(sha("1"));
  });
  it("kan forlates i canary når ingen utrulling dit er registrert", async () => {
    await baseline();
    const id = await plan(sha("1"));
    await advanceTo(id, 2);
    expect(await writeAbandon(admin, ACTOR, id)).toEqual({ ok: true });
  });
  it("nektes etter utrulling til canary eller full (autorisert eller ikke), i `full`, etter tilbakerulling og for ukjent utgivelse", async () => {
    await baseline();
    const canary = await plan(sha("1"));
    await advanceTo(canary, 2);
    await writeDeploy(admin, ACTOR, canary, "canary");
    expect(await writeAbandon(admin, ACTOR, canary)).toEqual({ ok: false, reasons: ["abandon_after_production_deploy"] });
    const unauthorized = await plan(sha("2"));
    expect(await writeDeploy(admin, ACTOR, unauthorized, "full")).toEqual({ ok: true, authorized: false });
    expect(await writeAbandon(admin, ACTOR, unauthorized)).toEqual({ ok: false, reasons: ["abandon_after_production_deploy"] });
    const full = await plan(sha("3"));
    await advanceTo(full, 3, 3);
    expect(await writeAbandon(admin, ACTOR, full)).toEqual({ ok: false, reasons: ["abandon_stage_full"] });
    const rolled = await plan(sha("4"));
    await writeRollback(admin, ACTOR, rolled, "owner_decision");
    expect(await writeAbandon(admin, ACTOR, rolled)).toEqual({ ok: false, reasons: ["release_rolled_back"] });
    expect(await writeAbandon(admin, ACTOR, "00000000-0000-0000-0000-000000000000")).toEqual({ ok: false, reasons: ["release_unknown"] });
    // Og for de som ikke kunne forlates, står registeret uendret (ingen forlatt-hendelse).
    expect((await events()).filter((e) => e.event_type === "abandoned")).toEqual([]);
  });
});

describe("hva som kan bli sist kjent god", () => {
  it("en utgivelses LKG krever en autorisert utrulling til `full` (en uautorisert teller ikke), og nektes i staging og canary", async () => {
    await baseline();
    const id = await plan(sha("1"));
    for (const stage of ["staging", "canary"] as const) {
      await advanceTo(id, 1);
      expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id })), stage).toEqual({ ok: false, reasons: ["lkg_requires_full_release"] });
    }
    expect(await writeDeploy(admin, ACTOR, id, "full")).toEqual({ ok: true, authorized: false });
    await advanceTo(id, 1);
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toEqual({ ok: false, reasons: ["lkg_requires_authorized_full_deploy"] });
    expect(await writeDeploy(admin, ACTOR, id, "canary")).toEqual({ ok: true, authorized: false });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toEqual({ ok: false, reasons: ["lkg_requires_authorized_full_deploy"] });
    expect(await writeDeploy(admin, ACTOR, id, "full")).toEqual({ ok: true, authorized: true });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: id }))).toMatchObject({ ok: true });
    expect(await currentLkg(admin, null)).toMatchObject({ git_sha: sha("1"), release_id: id, manual_baseline: false });
  });
  it("første grunnlinje trenger ingen bryter; en annen commit enn gjeldende LKG krever `--manual-baseline`, som huskes; gjeldende commit kan registreres igjen", async () => {
    await baseline(sha("0"));
    expect(await currentLkg(admin, null)).toMatchObject({ git_sha: sha("0"), release_id: null, manual_baseline: false });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")))).toEqual({ ok: false, reasons: ["lkg_manual_baseline_required"] });
    await baseline(sha("0")); // samme commit (f.eks. nye image-id-er): ingen bryter
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")), { manualBaseline: true })).toMatchObject({ ok: true });
    expect(await currentLkg(admin, null)).toMatchObject({ git_sha: sha("1"), release_id: null, manual_baseline: true });
    expect((await events()).at(-1)).toMatchObject({ event_type: "manifest", evidence: { manual_baseline: true, lkg: true } });
    // Bryteren hører kun til en grunnlinje som merkes LKG.
    expect(await writeManifest(admin, ACTOR, manifest(sha("2"), { lkg: false }), { manualBaseline: true })).toEqual({ ok: false, reasons: ["manual_baseline_requires_lkg_without_release"] });
    const id = await plan(sha("3"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("3"), { release_id: id, lkg: false }), { manualBaseline: true })).toEqual({ ok: false, reasons: ["manual_baseline_requires_lkg_without_release"] });
  });
  it("bryteren opphever aldri sperrene for en tilbakerullet commit eller en commit med åpen utgivelse", async () => {
    await baseline();
    const open = await plan(sha("1"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")), { manualBaseline: true })).toEqual({ ok: false, reasons: ["lkg_sha_has_open_release"] });
    await writeRollback(admin, ACTOR, open, "owner_decision");
    expect(await writeManifest(admin, ACTOR, manifest(sha("1")), { manualBaseline: true })).toEqual({ ok: false, reasons: ["lkg_sha_rolled_back"] });
  });
  it("et manifest som er endret etter registrering er aldri sist kjent god (den forrige gode gjelder)", async () => {
    await baseline(sha("0"));
    await baseline(sha("1"), true);
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("1"));
    await admin.query("ALTER TABLE release_manifests DISABLE TRIGGER release_manifests_no_update_delete");
    await admin.query("UPDATE release_manifests SET images = $1::jsonb WHERE git_sha = $2", [JSON.stringify({ api: `sha256:${"e".repeat(64)}` }), sha("1")]);
    await admin.query("ALTER TABLE release_manifests ENABLE TRIGGER release_manifests_no_update_delete");
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("0"));
    expect((await verifyReleaseChain(admin)).ok).toBe(false);
  });
  it("en senere dom `unknown` for commiten fjerner LKG (ikke bare `unhealthy`)", async () => {
    await baseline(sha("0"));
    expect((await currentLkg(admin, null))!.git_sha).toBe(sha("0"));
    expect(await writeManifest(admin, ACTOR, manifest(sha("0"), { health: "unknown", lkg: false }))).toMatchObject({ ok: true });
    expect(await currentLkg(admin, null)).toBeNull();
  });
});

describe("`--to` må være neste trinn", () => {
  it("en feil `--to` avslås og står i kjeden; samme kommando to ganger flytter aldri to trinn", async () => {
    await baseline();
    const id = await plan(sha("1"));
    const toStaging = input({ expected_to: "staging" });
    expect(await writeAdvance(admin, ACTOR, id, input({ expected_to: "canary" }))).toMatchObject({ ok: false, reasons: ["advance_stage_mismatch"] });
    expect((await events()).at(-1)).toMatchObject({ event_type: "refused", stage: "staging", evidence: { requested: "canary", reasons: ["advance_stage_mismatch"] } });
    expect(await writeAdvance(admin, ACTOR, id, toStaging)).toMatchObject({ ok: true });
    expect(await writeAdvance(admin, ACTOR, id, toStaging)).toMatchObject({ ok: false, reasons: ["advance_stage_mismatch"] });
    expect((await getRelease(admin, id))!.stage).toBe("staging");
  });
});

describe("budsjettet mot databasen", () => {
  /** Databasens klokke slik skriveren LESER den (`databaseNow`), styrt av testen: en egen søkesti foran pg_catalog på én pool. Triggernes faste søkesti (og dermed hendelsenes `at`) berøres ikke. */
  async function clocked(at: string): Promise<pg.Pool> {
    await admin.query("CREATE SCHEMA IF NOT EXISTS testclock");
    await admin.query(`CREATE OR REPLACE FUNCTION testclock.clock_timestamp() RETURNS timestamptz LANGUAGE sql STABLE AS $f$ SELECT timestamptz '${at}' $f$`);
    const pool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw", options: "-c search_path=testclock,pg_catalog,public", max: 2 });
    pool.on("error", () => undefined);
    return pool;
  }
  /** Flytter alle hendelsene til `at` og regner kjeden på nytt (kun i testen: en admin med triggerne av). */
  async function backdateEvents(at: string): Promise<void> {
    await admin.query("ALTER TABLE release_events DISABLE TRIGGER USER");
    await admin.query("UPDATE release_events SET at = $1::timestamptz", [at]);
    await admin.query(`DO $$ DECLARE r record; prev text := repeat('0', 64); h text; BEGIN
      FOR r IN SELECT * FROM release_events ORDER BY seq LOOP
        h := release_event_hash(prev, r.seq, r.release_id::text, r.event_type, r.stage, r.actor, r.evidence, release_at_text(r.at));
        UPDATE release_events SET prev_hash = prev, entry_hash = h WHERE seq = r.seq;
        prev := h;
      END LOOP; END $$`);
    await admin.query("ALTER TABLE release_events ENABLE TRIGGER USER");
  }
  it("døgngrensen teller hele UTC-døgnet (også hendelser fra en tidligere time), og neste døgn begynner på nytt", async () => {
    await baseline();
    const id = await plan(sha("1"));
    await advanceTo(id, 2); // staging -> canary bruker én utrulling
    await backdateEvents("2026-03-10T05:10:00.000Z");
    expect((await verifyReleaseChain(admin)).ok).toBe(true);
    const onePerDay = { max_deploys_per_day: 1, max_deploys_per_hour: 1, max_auto_merges_per_day: 5 };
    const decide = async (at: string, caps: typeof onePerDay): Promise<string[]> => {
      const pool = await clocked(at);
      try {
        return (await assessAdvance(pool, (await getRelease(admin, id))!, input({ caps, expected_to: "full" }))).decision.reasons;
      } finally {
        await pool.end();
      }
    };
    expect(await decide("2026-03-10T13:30:00.000Z", onePerDay)).toEqual(["deploy_budget_exhausted"]);
    expect(await decide("2026-03-10T13:30:00.000Z", { ...onePerDay, max_deploys_per_day: 2 })).toEqual([]);
    expect(await decide("2026-03-10T05:30:00.000Z", { ...onePerDay, max_deploys_per_day: 2 })).toEqual(["deploy_hour_budget_exhausted"]);
    expect(await decide("2026-03-11T00:00:00.000Z", onePerDay)).toEqual([]);
  });
  it("med høyst én E1 auto-merge pr. døgn fullfører den ene utgivelsen (canary -> full) og den andre må vente", async () => {
    await baseline();
    const a = await plan(sha("1"), "E1", "prompt");
    const b = await plan(sha("2"), "E1", "prompt");
    const one = { caps: CAPS_ONE_AUTO_MERGE, review_ref: "pr-1" };
    await advanceTo(a, 2, 1, { ...one, constitution: { verified: true, version: 1, digest: "d".repeat(64), caps: CAPS_ONE_AUTO_MERGE } });
    expect(await writeDeploy(admin, ACTOR, a, "canary")).toEqual({ ok: true, authorized: true });
    expect(await writeManifest(admin, ACTOR, manifest(sha("1"), { release_id: a, lkg: false }))).toMatchObject({ ok: true });
    expect(await step(a, { ...one, cmp: 1 })).toMatchObject({ ok: true });
    expect((await getRelease(admin, a))!.stage).toBe("full");
    expect(reasonsOf(await step(b, { ...one, cmp: 2 }))).toEqual(["auto_merge_budget_exhausted"]);
  });
});

describe("databasen verner review-referansen, og senteret får de NYESTE utgivelsene", () => {
  it("en ny utgivelse kan ikke opprettes med review, og en bundet referanse kan aldri byttes eller fjernes", async () => {
    await expect(admin.query("INSERT INTO release_runs (git_sha, change_class, kind, review_ref) VALUES ($1, 'E0', 'code', 'pr-1')", [sha("1")])).rejects.toThrow(/starter i shadow/);
    await baseline();
    const id = await plan(sha("1"), "E1", "prompt");
    await advanceTo(id, 1, 1, { review_ref: "pr-1" });
    await expect(admin.query("UPDATE release_runs SET review_ref = 'pr-2' WHERE release_id = $1", [id])).rejects.toThrow(/bundet evidens/);
    await expect(admin.query("UPDATE release_runs SET review_ref = NULL WHERE release_id = $1", [id])).rejects.toThrow(/bundet evidens/);
  });
  it("listen viser de nyeste utgivelsene først og kutter de eldste", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await plan(sha(String(i))));
    expect((await listReleases(app, 5)).map((r) => r.release_id)).toEqual(ids.slice(1).reverse());
  });
});
