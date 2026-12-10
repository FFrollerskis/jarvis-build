import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { EXPORT_ALLOWLIST, allowlistDigest, validateSanitizedExport } from "@jarvis/core";
import { RecordingVaultSignalSink } from "../../../modules/core/test/support/vault-v2-fakes.ts";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { SANITIZED_EXPORT_COMMANDS, SanitizedExportCliUsageError, parseSanitizedExportCliArgs, runSanitizedExportCli, type SanitizedExportCliContext } from "../src/sanitized-export-cli.ts";

/**
 * WP-MC5b (K7, VT6): eier-CLI-en for det sanitert eksport-gatet mot to EKTE Postgres-instanser (kilde = «prod», mal = «staging»). Bruksfeil FOER databasen, miljovakten avviser FOER noe leses eller skrives (med revisjon og signal), dry-run som aldri skriver (export: ingen fil og
 * ingen revisjon; import: rullet tilbake), typet bekreftelse, revisjon FOER filen frigis (en revisjonsfeil = ingen fil), saltet forkastes, og hele veien prod -> fil -> staging uten at noen ekte verdi kommer med. Alle «ekte» verdier er markorer.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const SRC_TENANT = "tenant-kilde-gamma";
const PERSONAL = "tenant-kilde-privat";
const OWNER = "person-eier";
const NOW = new Date("2026-12-01T12:00:00.000Z");
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;
const MARKERS = ["MARKOR-GAMMA-ORG", "MARKOR-GAMMA-PERSON-A", "MARKOR-GAMMA-PERSON-B", "p-markor-ga", "p-markor-gb", "org-markor-gamma", "bu-markor-gamma", "MARKOR-GAMMA-ENHET", "MARKOR-GAMMA-JURIDISK", "976543210", SRC_TENANT, "kilde-gamma"];

let src: Mc3Db;
let dst: Mc3Db;
const signals = new RecordingVaultSignalSink();

interface Run { code: number; out: string; err: string; artifact: string[]; }

function ctxOf(pool: pg.Pool, env: Record<string, string | undefined>, over: Partial<SanitizedExportCliContext> = {}): { ctx: SanitizedExportCliContext; io: { out: string[]; err: string[]; artifact: string[] } } {
  const io = { out: [] as string[], err: [] as string[], artifact: [] as string[] };
  return {
    io,
    ctx: { owner: { owner_person_id: OWNER }, pool, env, now: () => NOW, signals, io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l), artifact: (t) => io.artifact.push(t) }, ...over }
  };
}
async function run(argv: string[], pool: pg.Pool, env: Record<string, string | undefined>, over: Partial<SanitizedExportCliContext> = {}): Promise<Run> {
  const { ctx, io } = ctxOf(pool, env, over);
  const code = await runSanitizedExportCli(argv, ctx);
  return { code, out: io.out.join("\n"), err: io.err.join("\n"), artifact: io.artifact };
}
const exportArgs = (over: string[] = []): string[] => ["export", "--tenant", SRC_TENANT, "--target-environment", "staging", ...over];
const auditCount = async (db: Mc3Db, type: string): Promise<number> => (await db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = $1", [type])).rows[0].n as number;
const rowCounts = async (db: Mc3Db): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  for (const t of EXPORT_ALLOWLIST) out[t.table] = (await db.admin.query(`SELECT count(*)::int AS n FROM ${t.table}`)).rows[0].n as number;
  return out;
};

beforeAll(async () => {
  [src, dst] = await Promise.all([startMc3Db("mc5b-expcli-src"), startMc3Db("mc5b-expcli-dst")]);
  const q = (text: string, params: unknown[] = []) => src.admin.query(text, params);
  await q("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'MARKOR-GAMMA-ORG', 'business'), ($2, 'MARKOR-PRIVAT', 'person')", [SRC_TENANT, PERSONAL]);
  await q("INSERT INTO people (person_id, display_name) VALUES ('p-markor-ga', 'MARKOR-GAMMA-PERSON-A'), ('p-markor-gb', 'MARKOR-GAMMA-PERSON-B')");
  await q("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ('p-markor-ga', $1, 'owner', ARRAY['owner']::text[]), ('p-markor-gb', $1, 'member', '{}')", [SRC_TENANT]);
  await q("INSERT INTO organizations (org_id, tenant_id, name, legal_name, registration_id, jurisdiction, owner_person_id) VALUES ('org-markor-gamma', $1, 'MARKOR-GAMMA-ORG', 'MARKOR-GAMMA-JURIDISK', '976543210', 'NO', 'p-markor-ga')", [SRC_TENANT]);
  await q("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('bu-markor-gamma', $1, 'MARKOR-GAMMA-ENHET')", [SRC_TENANT]);
}, 300_000);

afterAll(async () => {
  await Promise.all([src?.stop(), dst?.stop()]);
}, 120_000);

describe("bruksfeil avvises FOER databasen (exit 2, pool aldri rort)", () => {
  const cases: Array<[string, string[]]> = [
    ["ingen kommando", []], ["ukjent kommando", ["dump"]], ["feil store bokstaver", ["EXPORT"]], ["export uten flagg", ["export"]], ["export uten maal", ["export", "--tenant", SRC_TENANT]],
    ["export uten tenant", ["export", "--target-environment", "staging"]], ["ukjent flagg", ["export", "--tenant", SRC_TENANT, "--target-environment", "staging", "--salt", "x"]], ["flagg uten verdi", ["export", "--tenant"]],
    ["duplikat", ["export", "--tenant", SRC_TENANT, "--tenant", SRC_TENANT, "--target-environment", "staging"]], ["uventet argument", ["export", "--tenant", SRC_TENANT, "--target-environment", "staging", "ekstra"]],
    ["maal er ikke et miljonavn", ["export", "--tenant", SRC_TENANT, "--target-environment", "production"]], ["maal tomt", ["export", "--tenant", SRC_TENANT, "--target-environment", ""]],
    ["tenant med mellomrom", ["export", "--tenant", "tenant x", "--target-environment", "staging"]], ["confirm med skall-tegn", ["export", "--tenant", SRC_TENANT, "--target-environment", "staging", "--confirm", "a;b"]],
    ["allowlist med flagg", ["allowlist", "--tenant", SRC_TENANT]], ["import med ukjent flagg", ["import", "--in", "x"]], ["import med tenant", ["import", "--tenant", SRC_TENANT]]
  ];
  for (const [name, argv] of cases) {
    it(name, async () => {
      const res = await run(argv, explode, { JARVIS_ENV: "prod" });
      expect(res.code).toBe(2);
      expect(res.err).toContain("bruk:");
    });
  }

  it("saltet kan ikke oppgis utenfra: ingen flagg heter salt, og parseren avviser det", () => {
    expect(() => parseSanitizedExportCliArgs(["export", "--tenant", "t", "--target-environment", "staging", "--salt", "abc"])).toThrow(SanitizedExportCliUsageError);
    expect(() => parseSanitizedExportCliArgs(["export", "--tenant", "t", "--target-environment", "staging", "--seed", "abc"])).toThrow(SanitizedExportCliUsageError);
    expect(SANITIZED_EXPORT_COMMANDS).toEqual(["allowlist", "export", "import"]);
  });

  it("en eier-id som ikke kan vaere en aktor gir exit 2 uten a rore databasen", async () => {
    const res = await run(exportArgs(), explode, { JARVIS_ENV: "prod" }, { owner: { owner_person_id: "person eier" } });
    expect(res.code).toBe(2);
    expect(res.err).toContain("aktør");
  });
});

describe("allowlist-kommandoen", () => {
  it("viser den lukkede allowlisten og avtrykket uten a ra databasen", async () => {
    const res = await run(["allowlist"], explode, { JARVIS_ENV: "prod" });
    expect(res.code).toBe(0);
    expect(res.out).toContain(allowlistDigest());
    for (const t of EXPORT_ALLOWLIST) expect(res.out).toContain(t.table);
    expect(res.out).toContain("Fritekst eksporteres aldri");
    expect(res.artifact).toEqual([]);
  });
});

describe("miljovakten: avslag FOER noe leses, med revisjon og signal", () => {
  const spyPool = (db: Mc3Db): { pool: pg.Pool; seen: string[] } => {
    const seen: string[] = [];
    const pool = { connect: async () => { const c = await db.admin.connect(); return { query: (text: string, params?: unknown[]) => { seen.push(text); return c.query(text, params as never); }, release: () => c.release() }; } } as unknown as pg.Pool;
    return { pool, seen };
  };

  it("eksport i en prosess som IKKE er prod (dev, staging, recovery, usatt, production) avvises med source_environment_not_prod; kun revisjonsraden skrives, aldri en tabellesing", async () => {
    for (const env of ["dev", "staging", "recovery", undefined, "production", "PROD"]) {
      const { pool, seen } = spyPool(src);
      const before = await auditCount(src, "vault.export_refused");
      const sigBefore = signals.signals.length;
      const res = await run(exportArgs(["--confirm", SRC_TENANT]), pool, { JARVIS_ENV: env });
      expect(res.code, String(env)).toBe(3);
      expect(res.err).toContain("avvist: source_environment_not_prod");
      expect(res.artifact).toEqual([]);
      expect(res.err).toContain("avslaget er revidert");
      expect(await auditCount(src, "vault.export_refused")).toBe(before + 1);
      expect(signals.signals.slice(sigBefore).map((s) => [s.kind, s.code])).toEqual([["export_refused", "source_environment_not_prod"]]);
      // kun revisjonsinnsettingen kom til databasen: ingen lesing av tenants/people/... og ingen eksport-revisjon
      expect(seen.filter((s) => /FROM (tenants|people|person_tenants|organizations|business_units)/.test(s))).toEqual([]);
      expect(await auditCount(src, "vault.export_run")).toBe(0);
    }
  });

  it("eksport til et annet maal enn staging (dev, prod, recovery) avvises med target_environment_invalid, selv i prod", async () => {
    for (const target of ["dev", "prod", "recovery"]) {
      const res = await run(["export", "--tenant", SRC_TENANT, "--target-environment", target, "--confirm", SRC_TENANT], src.admin, { JARVIS_ENV: "prod" });
      expect(res.code, target).toBe(3);
      expect(res.err).toContain("avvist: target_environment_invalid");
      expect(res.artifact).toEqual([]);
    }
    expect(await auditCount(src, "vault.export_run")).toBe(0);
  });

  it("innlasting i en prosess som IKKE er staging avvises FOER stdin leses (prod, dev, recovery, usatt)", async () => {
    for (const env of ["prod", "dev", "recovery", undefined, "Staging"]) {
      let read = 0;
      const res = await run(["import"], explode, { JARVIS_ENV: env }, { readInput: async () => { read += 1; return "{}"; } });
      expect(res.code, String(env)).toBe(3);
      expect(res.err).toContain("avvist: import_environment_not_staging");
      expect(read).toBe(0);
    }
  });

  it("en personlig tenant og en ukjent tenant kan ikke eksporteres: tenant_not_exportable / tenant_not_found, revidert", async () => {
    const before = await auditCount(src, "vault.export_refused");
    const personal = await run(["export", "--tenant", PERSONAL, "--target-environment", "staging"], src.admin, { JARVIS_ENV: "prod" });
    expect(personal.code).toBe(3);
    expect(personal.err).toContain("avvist: tenant_not_exportable");
    const unknown = await run(["export", "--tenant", "tenant-finnes-ikke", "--target-environment", "staging"], src.admin, { JARVIS_ENV: "prod" });
    expect(unknown.err).toContain("avvist: tenant_not_found");
    expect(await auditCount(src, "vault.export_refused")).toBe(before + 2);
    const reasons = (await src.admin.query("SELECT reason, payload FROM audit_events WHERE type = 'vault.export_refused' ORDER BY audit_id DESC LIMIT 2")).rows;
    expect(reasons.map((r) => r.reason).sort()).toEqual(["tenant_not_exportable", "tenant_not_found"]);
    for (const r of reasons) expect(JSON.stringify(r.payload)).not.toMatch(/markor|kilde-/i);
  });
});

describe("export: dry-run, bekreftelse og revisjon FOER filen", () => {
  it("DRY-RUN (uten --confirm) kjorer hele rorledningen i minnet: oppsummering og skannerresultat, men INGEN fil, INGEN revisjon, ingen skriving; saltet er nullstilt etterpa", async () => {
    const salt = Buffer.alloc(32, 5);
    const before = await rowCounts(src);
    const runsBefore = await auditCount(src, "vault.export_run");
    const res = await run(exportArgs(), src.admin, { JARVIS_ENV: "prod" }, { newSalt: () => salt });
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("DRY-RUN: ingenting er skrevet (ingen fil, ingen revisjon)");
    expect(res.out).toContain(`--confirm ${SRC_TENANT}`);
    expect(res.out).toContain("skanner (hemmeligheter og PII): 0 funn");
    expect(res.out).toMatch(/tenants: 1 rader/);
    expect(res.out).toMatch(/sum 7 rader/);
    expect(res.artifact).toEqual([]);
    expect(await rowCounts(src)).toEqual(before);
    expect(await auditCount(src, "vault.export_run")).toBe(runsBefore);
    expect(salt.equals(Buffer.alloc(32, 0))).toBe(true); // saltet er forkastet (nullstilt)
    // oppsummeringen nevner kun det eieren selv skrev (tenant-id-en i overskriften), aldri en ekte verdi fra databasen
    for (const m of MARKERS.filter((x) => !x.includes("kilde-gamma"))) expect(`${res.out}\n${res.err}`, m).not.toContain(m);
  });

  it("feil --confirm gir exit 2 uten fil og uten revisjon", async () => {
    const res = await run(exportArgs(["--confirm", "tenant-annet"]), src.admin, { JARVIS_ENV: "prod" });
    expect(res.code).toBe(2);
    expect(res.err).toContain(`--confirm må være NØYAKTIG tenant-id-en (${SRC_TENANT})`);
    expect(res.artifact).toEqual([]);
    expect(await auditCount(src, "vault.export_run")).toBe(0);
  });

  it("bekreftet eksport: revisjonsraden finnes allerede NAAR filen frigis, filen er gyldig, saltet er nullstilt, og ingen ekte verdi er med noe sted", async () => {
    const salt = Buffer.alloc(32, 3);
    // rekkefolgen av hendelser: revisjonen er innsatt OG committet FOER filen frigis
    const events: string[] = [];
    const ordered = {
      connect: async () => {
        const c = await src.admin.connect();
        return {
          query: (text: string, params?: unknown[]) => {
            if (/INSERT INTO audit_events/.test(text) && Array.isArray(params) && params.includes("vault.export_run")) events.push("audit_insert");
            if (text === "COMMIT" && events.at(-1) === "audit_insert") events.push("audit_commit");
            return c.query(text, params as never);
          },
          release: () => c.release()
        };
      }
    } as unknown as pg.Pool;
    const { ctx, io } = ctxOf(ordered, { JARVIS_ENV: "prod" }, { newSalt: () => salt, newExportId: () => `exp_${"11".repeat(16)}` });
    const record = ctx.io.artifact;
    ctx.io = { ...ctx.io, artifact: (t) => { events.push("artifact"); record(t); } };
    const code = await runSanitizedExportCli(exportArgs(["--confirm", SRC_TENANT]), ctx);
    expect(code, io.err.join("\n")).toBe(0);
    expect(io.artifact).toHaveLength(1);
    expect(events).toEqual(["audit_insert", "audit_commit", "artifact"]); // aldri en fil uten revisjonsrad
    const text = io.artifact[0] as string;
    expect(text.endsWith("\n")).toBe(true);
    expect(text.trim().split("\n")).toHaveLength(1); // kompakt: en linje
    const artifact = validateSanitizedExport(JSON.parse(text));
    expect(artifact.export_id).toBe(`exp_${"11".repeat(16)}`);
    expect(artifact.created_at).toBe(NOW.toISOString());
    for (const m of MARKERS) expect(text, m).not.toContain(m);
    expect(`${io.out.join("\n")}\n${io.err.join("\n")}`).not.toMatch(/markor/i);
    expect(salt.equals(Buffer.alloc(32, 0))).toBe(true);
    const audit = (await src.admin.query("SELECT payload, person_id, decision, reason FROM audit_events WHERE type = 'vault.export_run'")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ person_id: OWNER, decision: "ALLOW", reason: "sanitized_export_created" });
    expect(audit[0].payload).toMatchObject({ phase: "export", export_id: artifact.export_id, source_environment: "prod", target_environment: "staging", total_rows: 7, checksum: artifact.checksum });
    expect(io.out.join("\n")).toContain("Utført:");
  });

  it("en revisjonsfeil gir INGEN fil (exit 3, artifact-kanalen er tom) - filen frigis aldri uten at revisjonen er skrevet", async () => {
    const failingAudit = { connect: async () => { const c = await src.admin.connect(); return { query: (text: string, params?: unknown[]) => { if (/INSERT INTO audit_events/.test(text)) throw new Error("audit nede"); return c.query(text, params as never); }, release: () => c.release() }; } } as unknown as pg.Pool;
    const res = await run(exportArgs(["--confirm", SRC_TENANT]), failingAudit, { JARVIS_ENV: "prod" });
    expect(res.code).toBe(3);
    expect(res.artifact).toEqual([]);
    expect(res.err).toContain("filen er IKKE frigitt");
    expect(res.err).toContain("avvist: io_error");
  });

  it("en kilde som ikke lar seg lese gir exit 3 med en REDIGERT melding (aldri en verdi), og ingen fil", async () => {
    const secretish = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const broken = { connect: async () => { throw new Error(`connection failed ${secretish}`); } } as unknown as pg.Pool;
    const res = await run(exportArgs(["--confirm", SRC_TENANT]), broken, { JARVIS_ENV: "prod" });
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist:");
    expect(res.err).not.toContain(secretish);
    expect(res.artifact).toEqual([]);
  });
});

describe("hele veien: prod -> fil -> staging", () => {
  let fileText = "";
  let exportId = "";
  beforeAll(async () => {
    const res = await run(exportArgs(["--confirm", SRC_TENANT]), src.admin, { JARVIS_ENV: "prod" }, { newExportId: () => `exp_${"22".repeat(16)}` });
    expect(res.code, res.err).toBe(0);
    fileText = res.artifact[0] as string;
    exportId = `exp_${"22".repeat(16)}`;
  });

  it("import uten --confirm er en tørrkjøring: innlastingen kjøres og RULLES TILBAKE (staging er uendret), med de faktiske tallene", async () => {
    const before = await rowCounts(dst);
    const res = await run(["import"], dst.admin, { JARVIS_ENV: "staging" }, { readInput: async () => fileText });
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("DRY-RUN: innlastingen er kjørt og RULLET TILBAKE");
    expect(res.out).toContain(`--confirm ${exportId}`);
    expect(res.out).toMatch(/sum 7 rader/);
    expect(await rowCounts(dst)).toEqual(before);
    expect(await auditCount(dst, "vault.export_run")).toBe(0);
  });

  it("feil --confirm (tenant-id i stedet for eksport-id) gir exit 2 og skriver ingenting", async () => {
    const res = await run(["import", "--confirm", SRC_TENANT], dst.admin, { JARVIS_ENV: "staging" }, { readInput: async () => fileText });
    expect(res.code).toBe(2);
    expect(res.err).toContain(`--confirm må være NØYAKTIG eksport-id-en (${exportId})`);
    expect(await auditCount(dst, "vault.export_run")).toBe(0);
  });

  it("bekreftet import skriver radene i en transaksjon med revisjon (fase import, kjørt av eieren), og ingen ekte verdi finnes i staging", async () => {
    const res = await run(["import", "--confirm", exportId], dst.admin, { JARVIS_ENV: "staging" }, { readInput: async () => fileText });
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("Utført: radene er skrevet i én transaksjon");
    expect(await rowCounts(dst)).toEqual({ tenants: 1, people: 2, person_tenants: 2, organizations: 1, business_units: 1 });
    const audit = (await dst.admin.query("SELECT payload, person_id FROM audit_events WHERE type = 'vault.export_run'")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].person_id).toBe(OWNER);
    expect(audit[0].payload).toMatchObject({ phase: "import", export_id: exportId, total_rows: 7 });
    for (const t of EXPORT_ALLOWLIST) {
      const rows = (await dst.admin.query(`SELECT row_to_json(x)::text AS j FROM ${t.table} x`)).rows as Array<{ j: string }>;
      for (const r of rows) for (const m of MARKERS) expect(r.j, `${t.table}: ${m}`).not.toContain(m);
    }
    // kilden er uendret av hele forlopet (kun revisjonsraden fra eksporten er ny)
    expect(await rowCounts(src)).toEqual({ tenants: 2, people: 2, person_tenants: 2, organizations: 1, business_units: 1 });
  });

  it("en ny innlasting av samme fil er target_conflict (exit 3), reviderer avslaget i staging, og lar staging uendret", async () => {
    const before = await rowCounts(dst);
    const refusedBefore = await auditCount(dst, "vault.export_refused");
    const res = await run(["import", "--confirm", exportId], dst.admin, { JARVIS_ENV: "staging" }, { readInput: async () => fileText });
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist: target_conflict");
    expect(await rowCounts(dst)).toEqual(before);
    expect(await auditCount(dst, "vault.export_refused")).toBe(refusedBefore + 1);
  });

  it("ugyldige filer avvises FOER staging røres (exit 3, ingen skriving): ikke JSON, tom, feil skjema, endret verdi (kontrollsum), ekte navn, for stor", async () => {
    const before = await rowCounts(dst);
    const tampered = JSON.parse(fileText) as { tables: { people: { rows: Array<Record<string, unknown>> } } };
    const real = JSON.parse(fileText) as { tables: { people: { rows: Array<Record<string, unknown>> } } };
    (real.tables.people.rows[0] as Record<string, unknown>)["display_name"] = "Ola Nordmann";
    tampered.tables.people.rows.pop();
    const cases: Array<[string, string, string]> = [
      ["ikke JSON", "{ikke json", "artifact_invalid"], ["tom", "", "artifact_invalid"], ["feil skjema", JSON.stringify({ schema: "noe-annet" }), "artifact_invalid"],
      ["ekte navn", JSON.stringify(real), "closed_value_violation"], ["endret innhold", JSON.stringify(tampered), "artifact_invalid"]
    ];
    for (const [name, text, code] of cases) {
      const res = await run(["import", "--confirm", exportId], dst.admin, { JARVIS_ENV: "staging" }, { readInput: async () => text });
      expect(res.code, name).toBe(3);
      expect(res.err, name).toContain(`avvist: ${code}`);
    }
    const huge = "x".repeat(64 * 1024 * 1024 + 1);
    const tooBig = await run(["import"], dst.admin, { JARVIS_ENV: "staging" }, { readInput: async () => huge });
    expect(tooBig.code).toBe(3);
    expect(tooBig.err).toContain("avvist: row_limit_exceeded");
    expect(await rowCounts(dst)).toEqual(before);
  }, 60_000);

  it("uten inndata-kilde (ingen stdin) er import en bruksfeil (exit 2), og en lesefeil på stdin gir exit 3 uten skriving", async () => {
    const noInput = await run(["import"], dst.admin, { JARVIS_ENV: "staging" });
    expect(noInput.code).toBe(2);
    const failing = await run(["import"], dst.admin, { JARVIS_ENV: "staging" }, { readInput: async () => { throw new Error("stdin lukket"); } });
    expect(failing.code).toBe(3);
  });
});

describe("utskrift og kildevakt", () => {
  it("selve filen er det eneste som gar til artifact-kanalen; oppsummering og feil gar gjennom terminalSafe", async () => {
    const esc = String.fromCharCode(27);
    const rlo = String.fromCodePoint(0x202e);
    // et argument som gjentas i en bruksfeil kan bære styre- og retningstegn: de nar aldri terminalen raatt
    const res = await run(["export", "--tenant", "t", "--target-environment", "staging", `--x${esc}[31m${rlo}`, "v"], explode, { JARVIS_ENV: "prod" });
    expect(res.code).toBe(2);
    expect(res.out + res.err).not.toContain(esc);
    expect(res.out + res.err).not.toContain(rlo);
    expect(res.err).toContain("\\u{1b}");
    expect(res.artifact).toEqual([]);
  });

  it("CLI-en leser ikke process.env, skriver ikke til konsollen, importerer ingen leverandorklient, har ingen salt-kilde (kun injiserbar i tester) og alt gaar via biblioteket (ingen egen SQL)", () => {
    const source = readFileSync(resolve(REPO, "apps/api/src/sanitized-export-cli.ts"), "utf8");
    const code = source.split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/**")).join("\n");
    expect(code).not.toMatch(/process\.env|console\.|fetch\(|@jarvis\/tool-gateway|InfisicalSecretProvider/);
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|SELECT)\b/);
    expect(code).not.toMatch(/--salt|JARVIS_EXPORT_SALT|SALT/);
    // saltet er alltid randomBytes(32) med mindre en test injiserer det
    expect(code).toContain("ctx.newSalt?.() ?? randomBytes(32)");
    const main = readFileSync(resolve(REPO, "apps/api/src/sanitized-export-main.ts"), "utf8");
    expect(main).not.toContain("newSalt");
    expect(main).not.toContain("newExportId");
    expect(main).toContain("stdout er KUN eksportfilen");
  });
});
