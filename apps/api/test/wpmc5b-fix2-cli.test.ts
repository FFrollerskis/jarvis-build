import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { RecordingVaultSignalSink } from "../../../modules/core/test/support/vault-v2-fakes.ts";
import { fillPlaceholders, runbookSql } from "../../../modules/core/test/support/wpmc5b-runbook-sql.ts";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { runVaultRefsCli, type VaultRefsCliContext } from "../src/vault-refs-cli.ts";

/**
 * WP-MC5b fiksrunde 2 (N-L1, N-L2): register-CLI-en mot EKTE Postgres med en ADMIN-pool.
 *  - N-L1: en rad som IKKE lar seg tolke (`created_at`/`status_changed_at` er ikke en tid klienten kan lese; kun etter at databasevaktene er omgatt) hoppes over av `registry.list` (med vilje), men eierens verktoy skal aldri late som alt er
 *    i orden: hver kommando som leser via `list` (`list`, `stale`, `status`, `sweep`, `require-rotation`) skriver EN tydelig norsk linje med antallet og ref-id-ene som IKKE er med, og nodbremsen (`require-rotation`) gir exit 3 (plan og utfort
 *    kjoring: den har IKKE nadd alle). Med 0 slike rader er utskrift og exit-kode BYTE-LIKE hodet 4f85b620 (gullfasit `fixtures/wpmc5b-fix2-cli-golden.json`, tatt opp mot hodets kode FOR endringen).
 *  - N-L2: `migrate`-tjenesten far `INFISICAL_ENV`, sa `status` kjorer samme konfigurasjonssjekk som api og worker (uten den viste den en falsk `vault_infisical_env_missing` med enforce).
 * Rod-forst: mot 4f85b620 viser ingen kommando noe om en skjult rad, `require-rotation --all --confirm` ga exit 0 med den, og `SERVICE_ENV.migrate` mangler `INFISICAL_ENV`. Alle id-er og navn er sammensatt; ingen verdier som ligner hemmeligheter.
 */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const OWNER = "person-fix2-owner";
const CAPTURE = process.env["MC5B_FIX2_CAPTURE"] === "1";
const GOLDEN = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/wpmc5b-fix2-cli-golden.json", import.meta.url)), "utf8")) as Record<string, { code: number; out: string[]; err: string[] }>;
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
let db: Mc3Db;
const signals = new RecordingVaultSignalSink();

type Result = { code: number; out: string; err: string };
function context(over: Partial<VaultRefsCliContext>, io: { out: string[]; err: string[] }): VaultRefsCliContext {
  return {
    owner: { owner_person_id: OWNER }, pool: db.admin, env: { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod", INFISICAL_ENV: "prod" }, now: () => NOW, signals, io: { out: (l) => void io.out.push(l), err: (l) => void io.err.push(l) }, ...over
  };
}
async function cli(argv: string[], over: Partial<VaultRefsCliContext> = {}): Promise<Result> {
  const io = { out: [] as string[], err: [] as string[] };
  const code = await runVaultRefsCli(argv, context(over, io));
  return { code, out: io.out.join("\n"), err: io.err.join("\n") };
}
/** `lastRotated: null` = `--rotation-unknown` (ukjent baseline: refet er `stale`). */
const regArgs = (tenant: string, name: string, opts: { lastRotated?: string | null; maxAgeDays?: number; connector?: string } = {}): string[] => [
  "register", "--tenant", tenant, "--environment", "prod", "--purpose", "payments", "--name", name, "--risk-class", "C", "--job-classes", "interactive,background_job",
  ...(opts.lastRotated === null ? ["--rotation-unknown"] : ["--last-rotated", opts.lastRotated ?? "2026-11-20"]),
  ...(opts.maxAgeDays !== undefined ? ["--max-age-days", String(opts.maxAgeDays)] : []), ...(opts.connector !== undefined ? ["--connector", opts.connector] : []),
  "--credential-ref", name.toUpperCase().replace(/[^A-Z0-9]/g, "_")
];
async function register(tenant: string, name: string, opts: Parameters<typeof regArgs>[2] = {}): Promise<string> {
  const res = await cli([...regArgs(tenant, name, opts), "--confirm", tenant]);
  expect(res.code, res.err + res.out).toBe(0);
  return (res.out.match(/sref_[a-z2-7]{26}/) as RegExpMatchArray)[0];
}
/** Setter en kolonne utenom vaktene (superbruker + `replica`: vanlige triggere hoppes over): slik oppstar en rad som ikke lar seg tolke (restore, manuell endring). */
async function bypass(sql: string, params: unknown[] = []): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(sql, params);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
const statusOf = async (id: string): Promise<string> => (await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].status as string;
const normalize = (text: string, ids: Record<string, string>): string => Object.entries(ids).reduce((acc, [id, label]) => acc.split(id).join(label), text);
const lines = (text: string): string[] => (text === "" ? [] : text.split("\n"));
const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** Tenant med fire refs: to lesbare, en med `created_at = infinity` (kan IKKE tolkes) og en med ugyldige `last_*`-tider (kan tolkes: tiden er ukjent). */
interface BadTenant { tenant: string; good1: string; good2: string; bad: string; badName: string; badTime: string }
async function badTenant(tenant: string): Promise<BadTenant> {
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  const good1 = await register(tenant, "good-one");
  const good2 = await register(tenant, "good-two");
  const bad = await register(tenant, "bad-row");
  const badTime = await register(tenant, "bad-time");
  await bypass("UPDATE secret_refs SET created_at = 'infinity' WHERE secret_ref_id = $1", [bad]);
  await bypass("UPDATE secret_refs SET last_rotated_at = '-infinity', last_used_at = 'infinity' WHERE secret_ref_id = $1", [badTime]);
  return { tenant, good1, good2, bad, badName: "BAD_ROW", badTime };
}
const WARN = (n: number, ids: string): string => `ADVARSEL: rader som IKKE lot seg tolke og IKKE er med i dette resultatet: ${n} (ref-id: ${ids}).`;
const BRAKE = (n: number, ids: string, phase: "planen" | "kjøringen"): string => `NØDBREMSEN HAR IKKE NÅDD ALLE: rader som IKKE lot seg tolke og IKKE er med i ${phase}: ${n} (ref-id: ${ids}).`;
const HELP = "docs/runbooks/WPMC5B_VAULT_V2.md, «Rad som ikke lar seg tolke»";

/** En pool som svarer pa registerlesingen med fabrikkerte rader (kun lesing; alt annet er tomt): gir rader med en ugyldig id og en ugyldig status uten en ekte database. */
function stubPool(rows: Array<Record<string, unknown>>): pg.Pool {
  return {
    connect: async () => ({ query: async (text: string) => ({ rows: /FROM secret_refs/.test(text) ? rows : [] }), release: () => undefined })
  } as unknown as pg.Pool;
}
const goodRaw = (id: string): Record<string, unknown> => ({
  secret_ref_id: id, tenant_id: "tenant-stub", environment: "prod", purpose: "payments", connector_id: null, credential_ref: null, vault_locator: `orgs/tenant-stub/prod/${id.slice(5, 12)}`, risk_class: "C", rotation_max_age_days: null,
  status: "active", allowed_job_classes: ["interactive"], created_at: new Date("2026-11-01T00:00:00Z"), last_rotated_at: new Date("2026-11-20T00:00:00Z"), last_used_at: null, status_changed_at: new Date("2026-11-01T00:00:00Z")
});
const refId = (n: number): string => `sref_${"abcdefghijklmnopqrstuvwxyz234567".slice(0, 25)}${"abcdefg"[n % 7]}`;

beforeAll(async () => {
  db = await startMc3Db("mc5b-fix2-cli", 2);
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-fix2-ok', 'Ok', 'business'), ('tenant-fix2-ok2', 'Ok2', 'business')");
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("N-L1: en frisk tenant gir BYTE-LIK utskrift og exit-kode som hodet 4f85b620 (ingen ny linje uten en rad som ikke lar seg tolke)", () => {
  it("status, list, stale (tekst og JSON), sweep og require-rotation (plan og utfort) for tenanter uten skjulte rader", async () => {
    const t = "tenant-fix2-ok";
    const ids: Record<string, string> = {};
    ids[await register(t, "ok-fresh", { connector: "conn_fresh" })] = "<ref-fresh>";
    ids[await register(t, "ok-overdue", { lastRotated: "2026-09-01", maxAgeDays: 30 })] = "<ref-overdue>";
    ids[await register(t, "ok-unknown", { lastRotated: null })] = "<ref-unknown>";
    const commands: Record<string, string[]> = {
      status: ["status"], statusTenant: ["status", "--tenant", t], list: ["list", "--tenant", t], listFiltered: ["list", "--tenant", t, "--environment", "prod", "--status", "active"], stale: ["stale", "--tenant", t],
      staleJson: ["stale", "--tenant", t, "--json"], sweepDry: ["sweep", "--tenant", t], requireAllDry: ["require-rotation", "--tenant", t, "--trigger", "leak", "--all"],
      requireCredDry: ["require-rotation", "--tenant", t, "--trigger", "offboarding", "--credential-ref", "OK_FRESH"]
    };
    const runs: Record<string, { code: number; out: string[]; err: string[] }> = {};
    for (const [name, argv] of Object.entries(commands)) {
      const r = await cli(argv);
      runs[name] = { code: r.code, out: lines(normalize(r.out, ids)), err: lines(normalize(r.err, ids)) };
    }
    // utforte kjoringer (skriver): en egen frisk tenant, sa fasiten over ikke paavirkes
    const t2 = "tenant-fix2-ok2";
    const ids2: Record<string, string> = {};
    ids2[await register(t2, "ok-fresh", { connector: "conn_fresh" })] = "<ref-fresh>";
    ids2[await register(t2, "ok-overdue", { lastRotated: "2026-09-01", maxAgeDays: 30 })] = "<ref-overdue>";
    ids2[await register(t2, "ok-unknown", { lastRotated: null })] = "<ref-unknown>";
    const done: Record<string, string[]> = {
      sweepDo: ["sweep", "--tenant", t2, "--confirm", t2], sweepDoAgain: ["sweep", "--tenant", t2, "--confirm", t2],
      requireAllDo: ["require-rotation", "--tenant", t2, "--trigger", "leak", "--all", "--confirm", t2], requireAllDoAgain: ["require-rotation", "--tenant", t2, "--trigger", "leak", "--all", "--confirm", t2]
    };
    for (const [name, argv] of Object.entries(done)) {
      const r = await cli(argv);
      runs[name] = { code: r.code, out: lines(normalize(r.out, ids2)), err: lines(normalize(r.err, ids2)) };
    }
    if (CAPTURE) console.log(`GOLDEN ${JSON.stringify(runs)}`);
    expect(Object.keys(runs).sort()).toEqual(Object.keys(GOLDEN).sort());
    for (const name of Object.keys(GOLDEN)) expect(runs[name], name).toEqual(GOLDEN[name]);
    for (const [name, run] of Object.entries(runs)) expect(run.out.join("\n"), name).not.toContain("ADVARSEL");
  });
});

describe("N-L1: rader som IKKE lar seg tolke er synlige i hver kommando som leser via list (og aldri «ok»)", () => {
  let bt: BadTenant;
  beforeAll(async () => {
    bt = await badTenant("tenant-fix2-bad");
  });

  it("list viser de lesbare radene, IKKE den skjulte, og EN advarsel med antall og ref-id (exit 0)", async () => {
    const r = await cli(["list", "--tenant", bt.tenant]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Refs i ${bt.tenant} (3):`);
    for (const id of [bt.good1, bt.good2, bt.badTime]) expect(r.out).toContain(`  ${id}  prod`);
    expect(r.out).not.toContain(`  ${bt.bad}  prod`);
    expect(count(r.out, "ADVARSEL")).toBe(1);
    expect(r.out).toContain(`  ${WARN(1, bt.bad)}`);
    expect(r.out).toContain(HELP);
    expect(r.out).toContain("De kan ikke tilbakekalles, roteres eller vurderes via dette verktøyet");
    // advarselen kommer ETTER radene (en leser som kun ser siste linjer far den med)
    expect(r.out.indexOf("ADVARSEL")).toBeGreaterThan(r.out.indexOf(`  ${bt.badTime}  prod`));
    expect(r.err).toBe("");
  });

  it("en rad med kun ugyldige last_*-tider KAN tolkes: den er med (alder ukjent) og gir ingen advarsel", async () => {
    const r = await cli(["list", "--tenant", bt.tenant]);
    expect(r.out).toMatch(new RegExp(`  ${bt.badTime}  prod  klasse C  active  rotasjon=stale \\(alder ukjent\\)`));
    expect(r.out).toContain(`(ref-id: ${bt.bad}).`);
    const only = await badTenant("tenant-fix2-timeonly");
    await bypass("UPDATE secret_refs SET created_at = clock_timestamp() WHERE secret_ref_id = $1", [only.bad]);
    const list = await cli(["list", "--tenant", only.tenant]);
    expect(list.out).toContain(`Refs i ${only.tenant} (4):`);
    expect(list.out).not.toContain("ADVARSEL");
    const brake = await cli(["require-rotation", "--tenant", only.tenant, "--trigger", "leak", "--all"]);
    expect(brake.code).toBe(0);
    expect(brake.out).not.toContain("NØDBREMSEN");
  });

  it("status --tenant teller kun de lesbare radene og viser advarselen etter tellingene", async () => {
    const r = await cli(["status", "--tenant", bt.tenant]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`  refs i ${bt.tenant}: 3`);
    expect(r.out).toContain("    per status: active=3");
    expect(count(r.out, "ADVARSEL")).toBe(1);
    expect(r.out).toContain(`  ${WARN(1, bt.bad)}`);
    expect(r.out.indexOf("ADVARSEL")).toBeGreaterThan(r.out.indexOf("levende refs per rotasjonsstatus"));
    // uten --tenant leses ingen rader: ingen advarsel
    expect((await cli(["status"])).out).not.toContain("ADVARSEL");
  });

  it("stale (tekst): advarselen star mellom funnene og kalendermerknaden; --json: stdout er gyldig JSON uten advarselen, og advarselen gar til stderr", async () => {
    const text = await cli(["stale", "--tenant", bt.tenant]);
    expect(text.code).toBe(0);
    expect(count(text.out, "ADVARSEL")).toBe(1);
    expect(text.out).toContain(`  ${WARN(1, bt.bad)}`);
    expect(text.out.indexOf("ADVARSEL")).toBeLessThan(text.out.indexOf("Kalenderen er en MÅLING"));
    expect(text.out).toContain("3 levende refs");
    const json = await cli(["stale", "--tenant", bt.tenant, "--json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as { counts: { live: number }; findings: Array<{ secret_ref_id: string }> };
    expect(parsed.counts.live).toBe(3);
    expect(parsed.findings.map((f) => f.secret_ref_id)).not.toContain(bt.bad);
    expect(json.out).not.toContain("ADVARSEL");
    expect(json.err).toContain(`  ${WARN(1, bt.bad)}`);
    expect(count(json.err, "ADVARSEL")).toBe(1);
  });

  it("sweep: advarselen star i planen (dry-run) og i resultatet (utfort), aldri to ganger i en utfort kjoring; exit 0 og ingen statusendring", async () => {
    const dry = await cli(["sweep", "--tenant", bt.tenant]);
    expect(dry.code).toBe(0);
    expect(count(dry.out, "ADVARSEL")).toBe(1);
    expect(dry.out).toContain(`  ${WARN(1, bt.bad)}`);
    expect(dry.out.indexOf("ADVARSEL")).toBeLessThan(dry.out.indexOf("DRY-RUN: ingenting er skrevet"));
    const done = await cli(["sweep", "--tenant", bt.tenant, "--confirm", bt.tenant]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Utført: 3 levende refs vurdert");
    expect(count(done.out, "ADVARSEL")).toBe(1);
    expect(done.out.indexOf("ADVARSEL")).toBeGreaterThan(done.out.indexOf("Utført:"));
    expect(await statusOf(bt.bad)).toBe("active");
  });

  it("require-rotation (dry-run): exit 3 og en tydelig linje om at nodbremsen IKKE har nadd alle; planen skriver ingenting", async () => {
    const dry = await cli(["require-rotation", "--tenant", bt.tenant, "--trigger", "leak", "--all"]);
    expect(dry.code).toBe(3);
    expect(count(dry.out, "NØDBREMSEN")).toBe(1);
    expect(dry.out).toContain(`  ${BRAKE(1, bt.bad, "planen")}`);
    expect(dry.out).toContain("De er ikke endret og kan ikke tilbakekalles eller roteres via dette verktøyet (exit 3)");
    expect(dry.out).toContain(HELP);
    expect(dry.out).toContain("3 levende refs treffer filteret");
    expect(dry.out).toContain("DRY-RUN: ingenting er skrevet");
    for (const id of [bt.good1, bt.good2, bt.badTime, bt.bad]) expect(await statusOf(id)).toBe("active");
  });

  it("require-rotation --connector og --credential-ref: samme exit 3 (en skjult rad kan ha truffet filteret)", async () => {
    const byCred = await cli(["require-rotation", "--tenant", bt.tenant, "--trigger", "leak", "--credential-ref", bt.badName]);
    expect(byCred.code).toBe(3);
    expect(byCred.out).toContain("0 levende refs treffer filteret");
    expect(byCred.out).toContain(`  ${BRAKE(1, bt.bad, "planen")}`);
    const byConnector = await cli(["require-rotation", "--tenant", bt.tenant, "--trigger", "leak", "--connector", "conn_none"]);
    expect(byConnector.code).toBe(3);
  });

  it("require-rotation --ref pa den skjulte raden: avvist (exit 3, secret_ref_row_invalid); show og revoke likesa (uendret fra hodet)", async () => {
    for (const argv of [
      ["require-rotation", "--tenant", bt.tenant, "--trigger", "leak", "--ref", bt.bad], ["show", "--tenant", bt.tenant, "--ref", bt.bad],
      ["revoke", "--tenant", bt.tenant, "--ref", bt.bad, "--reason", "leak"], ["revoke", "--tenant", bt.tenant, "--ref", bt.bad, "--reason", "leak", "--confirm", bt.bad]
    ]) {
      const r = await cli(argv);
      expect(r.code, argv.join(" ")).toBe(3);
      expect(r.err + r.out, argv.join(" ")).toContain("secret_ref_row_invalid");
    }
    expect(await statusOf(bt.bad)).toBe("active");
  });

  it("require-rotation --all --confirm: de lesbare radene faar rotation_required (nodbremsen stoppes ikke), den skjulte star igjen, og kommandoen gir exit 3 med linjen under resultatet", async () => {
    const t = await badTenant("tenant-fix2-brake");
    const r = await cli(["require-rotation", "--tenant", t.tenant, "--trigger", "leak", "--all", "--confirm", t.tenant]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("Utført: 3 levende refs traff filteret, 3 endret til rotation_required.");
    expect(count(r.out, "NØDBREMSEN")).toBe(1);
    expect(r.out).toContain(`  ${BRAKE(1, t.bad, "kjøringen")}`);
    expect(r.out.indexOf("NØDBREMSEN")).toBeGreaterThan(r.out.indexOf("Utført:"));
    for (const id of [t.good1, t.good2, t.badTime]) expect(await statusOf(id)).toBe("rotation_required");
    expect(await statusOf(t.bad)).toBe("active");
    // en ny kjoring: ingenting a gjore for de lesbare, men den skjulte raden gjor fortsatt at nodbremsen ikke er ferdig (aldri en stille exit 0)
    const again = await cli(["require-rotation", "--tenant", t.tenant, "--trigger", "leak", "--all", "--confirm", t.tenant]);
    expect(again.code).toBe(3);
    expect(again.out).toContain("Utført: 0 levende refs traff filteret, 0 endret til rotation_required.");
  });

  it("feil --confirm gir fortsatt exit 2 (ingenting skrives), ogsa med en skjult rad", async () => {
    const r = await cli(["require-rotation", "--tenant", bt.tenant, "--trigger", "leak", "--all", "--confirm", "feil-tenant"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--confirm må være NØYAKTIG");
    expect(await statusOf(bt.good1)).toBe("active");
  });
});

describe("N-L1: onInvalid-stien (en pool som svarer med fabrikkerte rader: ugyldig id og ugyldig status)", () => {
  it("en rad uten gyldig ref-id vises som «-», en med gyldig id men ugyldig status vises med id-en; kun lesbare rader er med", async () => {
    const a = refId(0);
    const b = refId(1);
    const pool = stubPool([goodRaw(a), { ...goodRaw(b), status: "bogus" }, { ...goodRaw(refId(2)), secret_ref_id: "ikke-en-ref-id" }]);
    const r = await cli(["list", "--tenant", "tenant-stub"], { pool });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Refs i tenant-stub (1):");
    expect(r.out).toContain(`  ${a}  prod`);
    expect(r.out).toContain(`  ${WARN(2, `${b}, -`)}`);
    expect(r.out).not.toContain("bogus");
    expect(r.out).not.toContain("ikke-en-ref-id");
  });

  it("høyst fem id-er vises, resten er «og N til» (linjen vokser aldri med antallet)", async () => {
    const raws: Array<Record<string, unknown>> = Array.from({ length: 8 }, (_unused, i) => ({ ...goodRaw(refId(i)), environment: "ukjent" }));
    const r = await cli(["status", "--tenant", "tenant-stub"], { pool: stubPool(raws) });
    const ids = raws.map((x) => x["secret_ref_id"] as string);
    expect(r.out).toContain(`  ${WARN(8, `${ids.slice(0, 5).join(", ")} og 3 til`)}`);
    expect(r.out).toContain("  refs i tenant-stub: 0");
  });

  it("grensen er fem: noyaktig fem id-er vises uten «og N til», seks gir «og 1 til»", async () => {
    const raws = (n: number): Array<Record<string, unknown>> => Array.from({ length: n }, (_unused, i) => ({ ...goodRaw(refId(i)), risk_class: "Z" }));
    const five = await cli(["list", "--tenant", "tenant-stub"], { pool: stubPool(raws(5)) });
    expect(five.out).toContain(`  ${WARN(5, [0, 1, 2, 3, 4].map(refId).join(", "))}`);
    const six = await cli(["list", "--tenant", "tenant-stub"], { pool: stubPool(raws(6)) });
    expect(six.out).toContain(`  ${WARN(6, `${[0, 1, 2, 3, 4].map(refId).join(", ")} og 1 til`)}`);
  });

  it("styretegn i en rad kommer aldri ut: id-en valideres mot ref-id-formen (ellers «-»), og utskriften gar uansett gjennom terminalSafe", async () => {
    const esc = String.fromCharCode(27);
    const r = await cli(["list", "--tenant", "tenant-stub"], { pool: stubPool([{ ...goodRaw(refId(0)), secret_ref_id: `sref_${esc}[31mrod` }]) });
    expect(r.out).toContain(`  ${WARN(1, "-")}`);
    expect(r.out).not.toContain(esc);
  });

  it("require-rotation med en stub-rad som ikke lar seg tolke: exit 3 selv om ingen rad ellers treffer", async () => {
    const r = await cli(["require-rotation", "--tenant", "tenant-stub", "--trigger", "leak", "--all"], { pool: stubPool([{ ...goodRaw(refId(0)), risk_class: "Z" }]) });
    expect(r.code).toBe(3);
    expect(r.out).toContain("0 levende refs treffer filteret");
    expect(r.out).toContain(`  ${BRAKE(1, refId(0), "planen")}`);
  });
});

describe("N-L1: eierens reparasjon (runbook-blokken «reparer-rad») er KJORT ordrett, ikke antatt", () => {
  const REPAIR = runbookSql("reparer-rad");
  const CHECK = runbookSql("kontroll-tgenabled");
  const triggers = async (): Promise<Record<string, string>> =>
    Object.fromEntries(((await db.admin.query(CHECK)).rows as Array<{ tgname: string; tgenabled: string }>).map((r) => [r.tgname, r.tgenabled]));
  /** Kjorer en blokk med flere setninger (enkel protokoll) og rydder en ev. avbrutt transaksjon. */
  const run = async (pool: pg.Pool, sql: string): Promise<void> => {
    const client = await pool.connect();
    try {
      await client.query(sql);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  };
  const row = async (id: string): Promise<{ created_at: Date; status_changed_at: Date; first_ev: Date; last_ev: Date }> =>
    (await db.admin.query(
      `SELECT s.created_at, s.status_changed_at, (SELECT min(e.occurred_at) FROM secret_ref_events e WHERE e.secret_ref_id = s.secret_ref_id) AS first_ev,
              (SELECT max(e.occurred_at) FROM secret_ref_events e WHERE e.secret_ref_id = s.secret_ref_id) AS last_ev FROM secret_refs s WHERE s.secret_ref_id = $1`, [id]
    )).rows[0] as never;
  const expectedTriggers = (): Record<string, string> => ({
    secret_ref_events_append_only: "A", secret_ref_events_insert_guard: "O", secret_ref_events_no_truncate: "A", secret_refs_insert_guard: "O", secret_refs_no_delete: "A", secret_refs_no_truncate: "A", secret_refs_requires_event_trg: "O",
    secret_refs_update_guard: "O"
  });

  it("som superbruker: kun den ugyldige tiden settes fra hendelseshistorikken, en gyldig verdi star urort, vakten er paa igjen, og de fire ALWAYS-triggerne er urort", async () => {
    const t = await badTenant("tenant-fix2-repair");
    // en andre skjult rad der KUN status_changed_at er uleselig (created_at er gyldig og skal staa urort)
    const second = await register(t.tenant, "bad-second");
    await bypass("UPDATE secret_refs SET status_changed_at = '-infinity' WHERE secret_ref_id = $1", [second]);
    const createdBefore = (await row(second)).created_at;
    // FOR: skjult, og vaktene kan ikke reparere den (DEFERRED paa vaktnivaa): begge kolonnene er avvist selv for en superbruker
    const before = await cli(["list", "--tenant", t.tenant]);
    expect(before.out).toContain("IKKE er med i dette resultatet: 2 (ref-id: ");
    expect(before.out).toContain(t.bad);
    expect(before.out).toContain(second);
    expect((await cli(["require-rotation", "--tenant", t.tenant, "--trigger", "leak", "--all"])).code).toBe(3);
    await expect(db.admin.query("UPDATE secret_refs SET created_at = clock_timestamp() WHERE secret_ref_id = $1", [t.bad])).rejects.toThrow(/secret_ref_registration_is_immutable/);
    await expect(db.admin.query("UPDATE secret_refs SET status_changed_at = clock_timestamp() WHERE secret_ref_id = $1", [second])).rejects.toThrow(/secret_ref_status_time_is_db_owned/);
    expect(await triggers()).toEqual(expectedTriggers());
    // reparasjonen: blokken ordrett, en gang per rad
    for (const id of [t.bad, second]) await run(db.admin, fillPlaceholders(REPAIR, { tenant: t.tenant, ref: id }));
    const fixedBad = await row(t.bad);
    expect(fixedBad.created_at.getTime()).toBe(fixedBad.first_ev.getTime());
    const fixedSecond = await row(second);
    expect(fixedSecond.status_changed_at.getTime()).toBe(fixedSecond.last_ev.getTime());
    expect(fixedSecond.created_at.getTime()).toBe(createdBefore.getTime());
    // ETTER: raden er lesbar overalt, nodbremsen nar alle (exit 0), show virker, og vakten er paa igjen
    const after = await cli(["list", "--tenant", t.tenant]);
    expect(after.out).toContain(`Refs i ${t.tenant} (5):`);
    expect(after.out).not.toContain("ADVARSEL");
    expect((await cli(["require-rotation", "--tenant", t.tenant, "--trigger", "leak", "--all"])).code).toBe(0);
    for (const id of [t.bad, second]) expect((await cli(["show", "--tenant", t.tenant, "--ref", id])).code, id).toBe(0);
    expect(await triggers()).toEqual(expectedTriggers());
    await expect(db.admin.query("UPDATE secret_refs SET created_at = clock_timestamp() WHERE secret_ref_id = $1", [t.bad])).rejects.toThrow(/secret_ref_registration_is_immutable/);
    // en frisk rad gjennom blokken er en no-op (ingen verdi endres)
    const healthyBefore = await row(t.good1);
    await run(db.admin, fillPlaceholders(REPAIR, { tenant: t.tenant, ref: t.good1 }));
    const healthyAfter = await row(t.good1);
    expect(healthyAfter.created_at.getTime()).toBe(healthyBefore.created_at.getTime());
    expect(healthyAfter.status_changed_at.getTime()).toBe(healthyBefore.status_changed_at.getTime());
  });

  it("som en ren eier-rolle (ikke superbruker, FORCE RLS): samme blokk virker, og den tilbakekallingen som var umulig for CLI-en virker etterpa", async () => {
    const t = await badTenant("tenant-fix2-repair-owner");
    await db.admin.query("CREATE ROLE rb_owner LOGIN PASSWORD 'pw3' NOSUPERUSER NOBYPASSRLS");
    await db.admin.query("ALTER TABLE secret_refs OWNER TO rb_owner");
    await db.admin.query("ALTER TABLE secret_ref_events OWNER TO rb_owner");
    const owner = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_test", user: "rb_owner", password: "pw3", max: 1 });
    owner.on("error", () => undefined);
    try {
      await run(owner, fillPlaceholders(REPAIR, { tenant: t.tenant, ref: t.bad }));
    } finally {
      await owner.end();
      await db.admin.query("ALTER TABLE secret_refs OWNER TO postgres");
      await db.admin.query("ALTER TABLE secret_ref_events OWNER TO postgres");
    }
    const fixed = await row(t.bad);
    expect(fixed.created_at.getTime()).toBe(fixed.first_ev.getTime());
    expect(await triggers()).toEqual(expectedTriggers());
    const list = await cli(["list", "--tenant", t.tenant]);
    expect(list.out).toContain(`Refs i ${t.tenant} (4):`);
    expect(list.out).not.toContain("ADVARSEL");
    // tilbakekallingen av den reparerte raden virker na (exit 0), og nodbremsen nar alle
    const revoke = await cli(["revoke", "--tenant", t.tenant, "--ref", t.bad, "--reason", "leak", "--confirm", t.bad]);
    expect(revoke.code, revoke.err + revoke.out).toBe(0);
    expect(await statusOf(t.bad)).toBe("revoked");
    expect((await cli(["require-rotation", "--tenant", t.tenant, "--trigger", "leak", "--all", "--confirm", t.tenant])).code).toBe(0);
  });

  it("runtime-rollen kan IKKE kjore blokken (kun admin/eier): ALTER TABLE ... DISABLE TRIGGER avvises, og raden er uendret", async () => {
    const t = await badTenant("tenant-fix2-repair-denied");
    await expect(run(db.app, fillPlaceholders(REPAIR, { tenant: t.tenant, ref: t.bad }))).rejects.toThrow(/must be owner|permission denied/);
    expect((await cli(["list", "--tenant", t.tenant])).out).toContain("ADVARSEL");
    expect(await triggers()).toEqual(expectedTriggers());
  });
});

describe("N-L2: migrate-tjenesten far INFISICAL_ENV, sa status ikke viser en falsk vault_infisical_env_missing", () => {
  it("SERVICE_ENV.migrate har INFISICAL_ENV (og kun miljonavnet: ingen klienthemmelighet), og compose videresender det til migrate-blokken", () => {
    expect(SERVICE_ENV.migrate).toContain("INFISICAL_ENV");
    expect(SERVICE_ENV.migrate).not.toContain("INFISICAL_CLIENT_SECRET");
    const composeLines = readFileSync(`${ROOT}infra/local/docker-compose.yml`, "utf8").split("\n");
    const start = composeLines.findIndex((l) => l.trim().startsWith("# GENERERT fra infra/local/service-env.mjs (SERVICE_ENV.migrate)"));
    expect(start).toBeGreaterThan(-1);
    const block: string[] = [];
    for (let i = start + 1; i < composeLines.length && /^ {6}\S/.test(composeLines[i] as string); i += 1) block.push(composeLines[i] as string);
    expect(block).toContain('      INFISICAL_ENV: "${INFISICAL_ENV:-}"');
    expect(block.join("\n")).not.toContain("INFISICAL_CLIENT_SECRET");
  });

  it("status med {enforce, prod, INFISICAL_ENV=prod} gir «ingen» problemer og ingen advarsel; uten INFISICAL_ENV (som migrate fikk for fiksen) viser den fortsatt vault_infisical_env_missing", async () => {
    const withEnv = await cli(["status"], { env: { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "prod" } });
    expect(withEnv.code).toBe(0);
    expect(withEnv.out).toContain("  konfigurasjonsproblemer: ingen");
    expect(withEnv.out).not.toContain("vault_infisical_env_missing");
    expect(withEnv.out).not.toContain("advarsler:");
    const without = await cli(["status"], { env: { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod" } });
    expect(without.out).toContain("  konfigurasjonsproblemer: vault_infisical_env_missing");
    const mismatch = await cli(["status"], { env: { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" } });
    expect(mismatch.out).toContain("  konfigurasjonsproblemer: vault_infisical_env_mismatch");
  });

  it("den foreldede teksten «usatt eller lik» er borte overalt der enforce-regelen er beskrevet (service-env.mjs, .env.example, runbooken, CLI-en, kontrakten)", () => {
    for (const file of ["infra/local/service-env.mjs", ".env.example", "docs/runbooks/WPMC5B_VAULT_V2.md", "apps/api/src/vault-refs-cli.ts", "apps/api/src/vault-v2-wiring.ts", "packages/contracts/src/vault-v2.ts"]) {
      expect(readFileSync(`${ROOT}${file}`, "utf8"), file).not.toMatch(/usatt eller lik/);
    }
    expect(readFileSync(`${ROOT}infra/local/service-env.mjs`, "utf8")).toContain("enforce krever at `INFISICAL_ENV` er eksplisitt satt og lik `JARVIS_ENV`");
  });
});
