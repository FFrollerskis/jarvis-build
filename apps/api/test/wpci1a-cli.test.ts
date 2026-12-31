import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { retentionWindows, runExperienceProjection } from "@jarvis/learning";
import { runExperienceLedgerCli, type ExperienceCliDeps } from "../src/experience-ledger-cli.ts";
import { freshTenant, insertExpiredDelta, insertExpiredExperience, insertSituation, insertSignal, insertTask, startCiDb, testPorts, CANARY, type CiDb } from "../../../modules/learning/test/support/ci-db.ts";

/**
 * WP-CI1a: eierens kommandolinje (status, list, show, forget, purge) mot ekte Postgres. Logikken kjøres direkte med en ekte runtime-rolle; prosessinngangen (`experience-ledger-main.ts`) startes én gang som egen prosess.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const ON = { JARVIS_CI_EXPERIENCE: "true" };

let db: CiDb;
let tenant = "";
let person = "";

beforeAll(async () => {
  db = await startCiDb("wpci1a-cli");
  ({ tenant, person } = await freshTenant(db.admin));
  await insertTask(db.admin, { tenant, person });
  const situationId = await insertSituation(db.admin, { tenant, space: "home" });
  await insertSignal(db.admin, { tenant, person, space: "home", situationId });
  await runExperienceProjection({ pool: db.app, tenantId: tenant, ports: testPorts(), windows: retentionWindows() });
}, 420_000);

afterAll(async () => { await db?.stop(); }, 120_000);

async function cli(argv: string[], env: Record<string, string | undefined> = ON): Promise<{ code: number; out: unknown[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const deps: ExperienceCliDeps = { pool: db.app, env, owner: { owner_person_id: person }, io: { out: (l) => out.push(l), err: (l) => err.push(l) } };
  const code = await runExperienceLedgerCli(argv, deps);
  return { code, out: out.map((l) => JSON.parse(l) as unknown), err };
}
const experiences = async (): Promise<Array<Record<string, unknown>>> => ((await cli(["list", "--tenant", tenant])).out[0] as { experiences: Array<Record<string, unknown>> }).experiences;
const rows = async (): Promise<number> => (await db.admin.query("SELECT count(*)::int AS n FROM ci_experiences WHERE tenant_id = $1", [tenant])).rows[0].n as number;

describe("argumenter og flagg", () => {
  it("ukjent kommando, ukjent eller gjentatt flagg, manglende verdi eller tenant gir bruksmelding og exit 2", async () => {
    for (const argv of [[], ["slett"], ["list"], ["list", "--tenant"], ["list", "--tenant", tenant, "--confirm", tenant], ["list", "--tenant", tenant, "--tenant", tenant], ["show", "--id"], ["status", "--tenant", ""], ["list", "--tenant", tenant, "ekstra", "x"]]) {
      const r = await cli(argv);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.out, argv.join(" ")).toEqual([]);
    }
  });

  it("innsyn og sletting virker uansett flagg: av og feilskrevet flagg stopper aldri list, show, forget eller purge; kun `status` leser flagget", async () => {
    const off = await cli(["status", "--tenant", tenant], {});
    expect(off).toMatchObject({ code: 0, out: [{ flag: "off", tenant, stats: {} }] });
    for (const value of ["on", "TRUE"]) {
      const r = await cli(["status", "--tenant", tenant], { JARVIS_CI_EXPERIENCE: value });
      expect({ code: r.code, out: r.out }, value).toEqual({ code: 4, out: [] });
      expect(r.err.join(" "), value).toContain("ci_experience_flag_invalid");
    }
    const target = await insertExpiredExperience(db.admin, tenant);
    for (const env of [{}, { JARVIS_CI_EXPERIENCE: "TRUE" }]) {
      const listed = await cli(["list", "--tenant", tenant], env);
      expect(listed.code).toBe(0);
      expect(((listed.out[0] as { experiences: unknown[] }).experiences).length).toBeGreaterThan(0);
      expect((await cli(["show", "--tenant", tenant, "--id", target], env)).code).toBe(0);
      expect((await cli(["forget", "--tenant", tenant, "--id", target], env)).out[0]).toMatchObject({ dry_run: true, would_forget: target });
    }
    const before = await rows();
    const forgotten = await cli(["forget", "--tenant", tenant, "--id", target, "--confirm", tenant], {});
    expect(forgotten.out[0]).toMatchObject({ forgotten: true });
    expect(await rows()).toBe(before - 1);
  });

  it("purge: tørrkjøring teller de utløpte radene uten å slette; kun med --confirm <tenant> slettes de, og de andre beholdes (flagget AV)", async () => {
    await insertExpiredExperience(db.admin, tenant);
    await insertExpiredDelta(db.admin, tenant);
    const before = await rows();
    const audits = async (): Promise<Array<Record<string, unknown>>> => (await db.admin.query("SELECT person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'ci.retention_purged'", [tenant])).rows;
    for (const argv of [["purge", "--tenant", tenant], ["purge", "--tenant", tenant, "--confirm", "feil-tenant"]]) {
      const dry = await cli(argv, {});
      expect(dry.code).toBe(0);
      expect(dry.out[0]).toMatchObject({ dry_run: true, would_purge: { experiences: 1, deltas: 1 } });
    }
    expect(await rows()).toBe(before);
    expect(await audits()).toEqual([]);
    const done = await cli(["purge", "--tenant", tenant, "--confirm", tenant], {});
    expect(done).toMatchObject({ code: 0, out: [{ purged: { experiences: 1, deltas: 1 } }] });
    expect(await rows()).toBe(before - 1);
    expect((await db.admin.query("SELECT 1 FROM ci_session_deltas WHERE tenant_id = $1 AND retain_until <= now()", [tenant])).rows).toHaveLength(0);
    expect(await audits()).toMatchObject([{ person_id: person, payload: { experiences: 1, deltas: 1 } }]);
  });
});

describe("lesing og glemming", () => {
  it("status, list og show gir referanser og lukkede felt, aldri rå nyttelast; ugyldig filter og id gir exit 2, ukjent id exit 4", async () => {
    const status = await cli(["status", "--tenant", tenant]);
    expect(status.out[0]).toMatchObject({ flag: "on", stats: {} });
    const list = await experiences();
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(list)).not.toContain(CANARY);
    const shown = await cli(["show", "--tenant", tenant, "--id", list[0]!["experience_id"] as string]);
    expect(shown.code).toBe(0);
    expect(JSON.stringify(shown.out)).not.toContain(CANARY);
    expect((await cli(["list", "--tenant", tenant, "--space", "health"])).code).toBe(2);
    expect((await cli(["list", "--tenant", tenant, "--limit", "0"])).code).toBe(2);
    expect((await cli(["show", "--tenant", tenant, "--id", "exp_x"])).code).toBe(2);
    expect((await cli(["show", "--tenant", tenant, "--id", `exp_${"0".repeat(32)}`])).code).toBe(4);
    const other = await cli(["list", "--tenant", (await freshTenant(db.admin)).tenant]);
    expect(other.out[0]).toEqual({ experiences: [] });
  });

  it("forget er en dry-run uten riktig --confirm, og sletter (og merker) kun med den; en gjentatt glemming finner ingenting", async () => {
    const id = (await experiences())[0]!["experience_id"] as string;
    const before = await rows();
    for (const argv of [["forget", "--tenant", tenant, "--id", id], ["forget", "--tenant", tenant, "--id", id, "--confirm", "feil-tenant"]]) {
      const r = await cli(argv);
      expect(r.code).toBe(0);
      expect(r.out[0]).toMatchObject({ dry_run: true, would_forget: id });
    }
    expect(await rows()).toBe(before);
    const done = await cli(["forget", "--tenant", tenant, "--id", id, "--confirm", tenant]);
    expect(done.code).toBe(0);
    expect(done.out[0]).toMatchObject({ forgotten: true });
    expect(await rows()).toBe(before - 1);
    expect((await cli(["forget", "--tenant", tenant, "--id", id, "--confirm", tenant])).code).toBe(4);
    await runExperienceProjection({ pool: db.app, tenantId: tenant, ports: testPorts(), windows: retentionWindows() });
    expect(await rows()).toBe(before - 1);
  });

  it("prosessinngangen kobler til som runtime-rolle og viser status (eier fra konfig)", async () => {
    const role = `jarvis_ci1a_cli_${randomBytes(4).toString("hex")}`;
    const password = `rt-${randomBytes(9).toString("hex")}`;
    await db.admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`);
    await db.admin.query(`GRANT jarvis_app TO ${role}`);
    const { port } = (db.app as unknown as { options: { port: number } }).options;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(port), JARVIS_DB_NAME: "jarvis_test",
      JARVIS_DB_USER: role, JARVIS_DB_PASSWORD: password, JARVIS_DB_ADMIN_USER: "postgres", JARVIS_TENANT_ID: tenant, JARVIS_OWNER_PERSON_ID: person, JARVIS_OWNER_NAME: "CLI", JARVIS_CI_EXPERIENCE: "true"
    };
    const { stdout } = await run(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "experience-ledger-main.ts"), "status", "--tenant", tenant], { env, cwd: API_DIR, timeout: 120_000 });
    expect(JSON.parse(stdout.trim())).toMatchObject({ flag: "on", tenant });
  }, 200_000);
});
