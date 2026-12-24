import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROTATION_TRIGGERS, SECRET_REF_ID_RE } from "@jarvis/contracts";
import { RecordingVaultSignalSink } from "../../../modules/core/test/support/vault-v2-fakes.ts";
import { CONNECTOR_REGISTRY } from "@jarvis/tool-gateway";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { VAULT_REFS_COMMANDS, VaultRefsCliUsageError, connectorCatalogFrom, jsonTerminalSafe, parseVaultRefsCliArgs, runVaultRefsCli, type VaultRefsCliContext } from "../src/vault-refs-cli.ts";

/**
 * WP-MC5b (K2/K6/K11): eier-CLI-en for per-org-registeret (`status`, `list`, `show`, `stale`, `register`, `require-rotation`, `start-/complete-/fail-rotation`, `revoke`, `retire`, `sweep`) mot EKTE Postgres med en ADMIN-pool (som `migrate`-tjenesten pa NAS):
 * bruksfeil FORAN databasen, dry-run som aldri skriver (selve operasjonen rulles tilbake), typet bekreftelse (ref-id eller tenant), fast arsak, tall i dry-run lik tall ved utforelse, og at ingen verdi eller (utenfor `show`) lokator noensinne skrives ut.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const NOW = new Date("2026-12-01T12:00:00.000Z");
const A = "tenant-a";
const B = "tenant-b";
const OWNER = "person-owner";
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;

let db: Mc3Db;
let signals: RecordingVaultSignalSink;
let nameSeq = 0;

function context(over: Partial<VaultRefsCliContext>, io: { out: string[]; err: string[] }): VaultRefsCliContext {
  return {
    owner: { owner_person_id: OWNER }, pool: db.admin, env: { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod" }, now: () => NOW, signals,
    knownConnectorIds: new Set(["stripe", "vipps", "fiken"]), connectorCredentialRefs: new Map([["fiken", new Set(["FIKEN_TOKEN", "FIKEN_COMPANY"])]]), reservedCredentialRefs: new Set(["RESERVED_INTERNAL_REF"]),
    // WP-SECFIX3 (L4): disse testene bruker stripe/fiken som KJENTE navn i en syntetisk katalog. Per-org-sperren (standard: den kanoniske listen, FAIL CLOSED) er dekket av `wpsecfix3-per-org-cli.test.ts`.
    perOrgUnsupported: new Map(),
    io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, ...over
  };
}
async function cli(argv: string[], over: Partial<VaultRefsCliContext> = {}): Promise<{ code: number; out: string; err: string }> {
  const io = { out: [] as string[], err: [] as string[] };
  const code = await runVaultRefsCli(argv, context(over, io));
  return { code, out: io.out.join("\n"), err: io.err.join("\n") };
}
const counts = async (): Promise<{ refs: number; events: number; audit: number }> => {
  const r = await db.admin.query("SELECT (SELECT count(*) FROM secret_refs)::int AS refs, (SELECT count(*) FROM secret_ref_events)::int AS events, (SELECT count(*) FROM audit_events WHERE type LIKE 'vault.%')::int AS audit");
  return r.rows[0] as { refs: number; events: number; audit: number };
};
const baseRegister = (over: string[] = []): string[] => {
  nameSeq += 1;
  return ["register", "--tenant", A, "--environment", "prod", "--purpose", "payments", "--name", `cli-key-${nameSeq}`, "--risk-class", "C", "--job-classes", "interactive,background_job", "--last-rotated", "2026-11-20", ...over];
};
async function registerRef(over: string[] = []): Promise<string> {
  const argv = baseRegister(over);
  const res = await cli([...argv, "--confirm", A]);
  expect(res.code, res.err + res.out).toBe(0);
  return (res.out.match(/sref_[a-z2-7]{26}/) as RegExpMatchArray)[0];
}
const statusOf = async (id: string): Promise<string> => (await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].status as string;

beforeAll(async () => {
  db = await startMc3Db("mc5b-cli");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business'), ($2, 'B', 'business')", [A, B]);
  signals = new RecordingVaultSignalSink();
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("bruksfeil avvises FORAN databasen (exit 2, pool aldri rort)", () => {
  const usage = async (argv: string[]): Promise<{ code: number; err: string }> => {
    const res = await cli(argv, { pool: explode });
    return { code: res.code, err: res.err };
  };
  const cases: Array<[string, string[]]> = [
    ["ingen kommando", []], ["ukjent kommando", ["slett"]], ["feil store bokstaver", ["STATUS"]],
    ["ukjent flagg", ["list", "--tenant", A, "--feil", "x"]], ["flagg uten verdi", ["list", "--tenant"]], ["verdi som ser ut som flagg", ["list", "--tenant", "--environment"]], ["duplikat", ["list", "--tenant", A, "--tenant", B]],
    ["uventet argument", ["list", "--tenant", A, "extra"]], ["pakrevd mangler", ["list"]], ["bool med duplikat", ["stale", "--tenant", A, "--json", "--json"]],
    ["ref feil form", ["show", "--tenant", A, "--ref", "sref_kort"]], ["ref store bokstaver", ["show", "--tenant", A, "--ref", `sref_${"A".repeat(26)}`]], ["ref med 8 og 9 (ikke base32)", ["show", "--tenant", A, "--ref", `sref_${"8".repeat(26)}`]],
    ["miljo ukjent", ["list", "--tenant", A, "--environment", "production"]], ["status ukjent", ["list", "--tenant", A, "--status", "alive"]], ["tom tenant", ["list", "--tenant", " "]],
    ["trigger ukjent", ["require-rotation", "--tenant", A, "--trigger", "boredom", "--all"]],
    ["revoke arsak ukjent", ["revoke", "--tenant", A, "--ref", `sref_${"a".repeat(26)}`, "--reason", "superseded"]], ["retire arsak ukjent", ["retire", "--tenant", A, "--ref", `sref_${"a".repeat(26)}`, "--reason", "leak"]],
    ["dato i gar", ["complete-rotation", "--tenant", A, "--ref", `sref_${"a".repeat(26)}`, "--rotated-at", "i gar"]], ["dato uten sone", ["complete-rotation", "--tenant", A, "--ref", `sref_${"a".repeat(26)}`, "--rotated-at", "2026-12-01T10:00:00"]],
    ["dato umulig", ["complete-rotation", "--tenant", A, "--ref", `sref_${"a".repeat(26)}`, "--rotated-at", "2026-13-45"]],
    ["register: purpose feil", baseRegister(["--purpose", "Betaling"]).map((x, i, a) => (a[i - 1] === "--purpose" ? "Betaling" : x))],
    ["register: risikoklasse ukjent", baseRegister().map((x, i, a) => (a[i - 1] === "--risk-class" ? "E" : x))],
    ["register: jobbklasse ukjent", baseRegister().map((x, i, a) => (a[i - 1] === "--job-classes" ? "interactive,hacker" : x))],
    ["register: jobbklasse duplikat", baseRegister().map((x, i, a) => (a[i - 1] === "--job-classes" ? "interactive,interactive" : x))],
    ["register: tom jobbklasseliste", baseRegister().map((x, i, a) => (a[i - 1] === "--job-classes" ? "" : x))],
    ["register: navn med ..", baseRegister().map((x, i, a) => (a[i - 1] === "--name" ? "a..b" : x))], ["register: navn med mellomrom", baseRegister().map((x, i, a) => (a[i - 1] === "--name" ? "a b" : x))],
    ["register: navn med skraastrek", baseRegister().map((x, i, a) => (a[i - 1] === "--name" ? "a/b" : x))], ["register: navn starter med -", baseRegister().map((x, i, a) => (a[i - 1] === "--name" ? "-a" : x))],
    ["register: statisk ref med smaa bokstaver", baseRegister(["--credential-ref", "stripe_key"])], ["register: statisk ref for kort", baseRegister(["--credential-ref", "AB"])],
    ["register: max-age 0", baseRegister(["--max-age-days", "0"])], ["register: max-age tekst", baseRegister(["--max-age-days", "abc"])], ["register: max-age desimal", baseRegister(["--max-age-days", "1.5"])],
    ["register: verken siste rotasjon eller ukjent", baseRegister().filter((x, i, a) => x !== "--last-rotated" && a[i - 1] !== "--last-rotated")],
    ["register: begge", baseRegister(["--rotation-unknown"])],
    ["register: special med maks-alder", baseRegister(["--max-age-days", "30"]).map((x, i, a) => (a[i - 1] === "--risk-class" ? "special" : x))],
    ["require-rotation: ingen omfang", ["require-rotation", "--tenant", A, "--trigger", "leak"]], ["require-rotation: to omfang", ["require-rotation", "--tenant", A, "--trigger", "leak", "--all", "--connector", "stripe"]],
    ["require-rotation: ref og miljo", ["require-rotation", "--tenant", A, "--trigger", "leak", "--ref", `sref_${"a".repeat(26)}`, "--environment", "prod"]],
    ["flagg fra en annen kommando", ["list", "--tenant", A, "--confirm", A]], ["bool-flagg til en kommando uten", ["list", "--tenant", A, "--json"]]
  ];
  for (const [name, argv] of cases) {
    it(`${name}`, async () => {
      const res = await usage(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain("bruk:");
    });
  }

  it("en feil verdi gjentas aldri i meldingen (en verdi-lignende tekst i --credential-ref/--purpose/--connector echoes ikke)", async () => {
    const tokenLike = ["wk", "live", "Abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    for (const flag of ["--credential-ref", "--purpose", "--connector"]) {
      const argv = baseRegister().map((x, i, a) => (a[i - 1] === flag ? tokenLike : x));
      if (!argv.includes(flag)) argv.push(flag, tokenLike);
      const res = await usage(argv);
      expect(res.code, flag).toBe(2);
      expect(res.err, flag).not.toContain(tokenLike);
    }
  });

  it("et verdi-lignende --name passerer formsjekken men avvises av registeret (value_like, exit 3) FØR planen skrives: verdien echoes verken i plan eller melding", async () => {
    const tokenLike = ["wk", "live", "Abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const argv = baseRegister().map((x, i, a) => (a[i - 1] === "--name" ? tokenLike : x));
    const before = await counts();
    const res = await cli(argv);
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist: value_like");
    expect(`${res.out}\n${res.err}`).not.toContain(tokenLike);
    expect(res.out).not.toContain("Plan");
    expect(await counts()).toEqual(before);
  });

  it("alle kommandoene i fortegnelsen kan parses med gyldige minimumsargumenter, og parseren kaster VaultRefsCliUsageError", () => {
    expect(VAULT_REFS_COMMANDS).toEqual(["status", "list", "show", "stale", "register", "require-rotation", "start-rotation", "complete-rotation", "fail-rotation", "revoke", "retire", "sweep"]);
    expect(() => parseVaultRefsCliArgs([])).toThrow(VaultRefsCliUsageError);
    expect(parseVaultRefsCliArgs(["status"]).command).toBe("status");
    expect(parseVaultRefsCliArgs(["stale", "--tenant", A, "--json"]).bools.has("json")).toBe(true);
    expect(parseVaultRefsCliArgs(baseRegister(["--rotation-unknown"]).filter((x, i, a) => x !== "--last-rotated" && a[i - 1] !== "--last-rotated")).bools.has("rotation-unknown")).toBe(true);
  });

  it("eier-id som ikke kan vaere en aktor (mellomrom) gir exit 2 uten a rore databasen", async () => {
    const res = await cli(["status", "--tenant", A], { pool: explode, owner: { owner_person_id: "person owner" } });
    expect(res.code).toBe(2);
    expect(res.err).toContain("aktør");
  });
});

describe("register: dry-run, typet bekreftelse og utforelse", () => {
  it("dry-run (uten --confirm) skriver ingenting (ingen ref, hendelse, revisjon eller signal) men kjorer de faktiske reglene og skriver planen", async () => {
    const before = await counts();
    const sigBefore = signals.signals.length;
    const res = await cli(baseRegister(["--connector", "stripe", "--credential-ref", "DRY_RUN_REF"]));
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("Plan (ingenting er skrevet ennå)");
    expect(res.out).toContain("DRY-RUN: ingenting er skrevet");
    expect(res.out).toContain(`--confirm ${A}`);
    expect(res.out).toContain("vurdering: lovlig");
    expect(res.out).toContain("MERK: en registrert statisk ref er STYRT");
    expect(await counts()).toEqual(before);
    expect(signals.signals.length).toBe(sigBefore);
  });

  it("feil --confirm gir exit 2 og skriver ingenting; riktig --confirm (tenant-id) registrerer, med hendelse og revisjon", async () => {
    const before = await counts();
    const wrong = await cli([...baseRegister(), "--confirm", B]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain(`--confirm må være NØYAKTIG ${A}`);
    expect(await counts()).toEqual(before);
    const id = await registerRef(["--connector", "stripe", "--credential-ref", "CLI_REF_ONE"]);
    expect(SECRET_REF_ID_RE.test(id)).toBe(true);
    const after = await counts();
    expect(after).toEqual({ refs: before.refs + 1, events: before.events + 1, audit: before.audit + 1 });
    const row = (await db.admin.query("SELECT tenant_id, environment, purpose, connector_id, credential_ref, risk_class, rotation_max_age_days, status, allowed_job_classes, created_by FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0];
    expect(row).toMatchObject({ tenant_id: A, environment: "prod", purpose: "payments", connector_id: "stripe", credential_ref: "CLI_REF_ONE", risk_class: "C", rotation_max_age_days: 90, status: "active", allowed_job_classes: ["interactive", "background_job"], created_by: `person:${OWNER}` });
    const audit = (await db.admin.query("SELECT payload, person_id FROM audit_events WHERE type = 'vault.ref_registered' AND payload->>'secret_ref_id' = $1", [id])).rows[0];
    expect(audit.person_id).toBe(OWNER);
    expect(JSON.stringify(audit.payload)).not.toContain("orgs/");
  });

  it("--rotation-unknown gir et ref som er stale med en gang (aldri ok uten en kjent baseline); --last-rotated gir malt alder", async () => {
    const argv = baseRegister().filter((x, i, a) => x !== "--last-rotated" && a[i - 1] !== "--last-rotated");
    const res = await cli([...argv, "--rotation-unknown", "--confirm", A]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("rotasjon: stale (alder ukjent)");
    const withDate = await cli([...baseRegister(), "--confirm", A]);
    expect(withDate.out).toContain("rotasjon: ok (11 d av maks 90 d)");
  });

  it("reglene gir exit 3 med KUN koden (aldri teksten du skrev): ukjent connector, feil ref under connector, reservert ref, konflikt, ukjent tenant, verdi-lignende navn, for lang frist", async () => {
    const dup = baseRegister(["--credential-ref", "DUP_REF_NAME"]);
    expect((await cli([...dup, "--confirm", A])).code).toBe(0);
    const longRun = ["ab", "cd".repeat(20)].join("");
    const cases: Array<[string[], string]> = [
      [baseRegister(["--connector", "notaconnector"]), "connector_unknown"],
      [baseRegister(["--connector", "fiken", "--credential-ref", "STRIPE_TOKEN"]), "connector_ref_mismatch"],
      [baseRegister(["--credential-ref", "RESERVED_INTERNAL_REF"]), "credential_ref_reserved"],
      [baseRegister(["--credential-ref", "DUP_REF_NAME"]), "conflict"],
      [baseRegister().map((x, i, a) => (a[i - 1] === "--tenant" ? "tenant-ukjent" : x)), "tenant_not_found"],
      [baseRegister().map((x, i, a) => (a[i - 1] === "--name" ? longRun : x)), "value_like"],
      [baseRegister().map((x, i, a) => (a[i - 1] === "--risk-class" ? "D" : x)).concat(["--max-age-days", "31"]), "input_invalid"]
    ];
    for (const [argv, code] of cases) {
      const before = await counts();
      const res = await cli([...argv, "--confirm", argv[argv.indexOf("--tenant") + 1] as string]);
      expect(res.code, `${code}: ${res.err}`).toBe(3);
      expect(res.err, code).toContain(`avvist: ${code}`);
      expect(res.err, code).not.toContain(longRun);
      expect(await counts(), code).toEqual(before);
    }
  });

  it("en dry-run av en ugyldig registrering avvises ogsa uten --confirm (exit 3) - reglene er de samme", async () => {
    const res = await cli(baseRegister(["--connector", "notaconnector"]));
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist: connector_unknown");
  });
});

describe("les: status, list, show, stale", () => {
  it("list viser rotasjon, connector og formal, men ALDRI lokatoren; show viser lokatoren med hash og hendelsene", async () => {
    const id = await registerRef(["--connector", "vipps", "--credential-ref", "LIST_REF_ONE"]);
    const listed = await cli(["list", "--tenant", A, "--environment", "prod"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(id);
    expect(listed.out).toContain("connector=vipps");
    expect(listed.out).toContain("statisk ref=LIST_REF_ONE");
    expect(listed.out).not.toContain("orgs/");
    const shown = await cli(["show", "--tenant", A, "--ref", id]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`orgs/${A}/prod/cli-key-`);
    expect(shown.out).toMatch(/hash [0-9a-f]{8,}/);
    expect(shown.out).toContain("en PEKER i hvelvet, aldri en verdi");
    expect(shown.out).toMatch(/registered {2}- -> active {2}årsak=registered {2}aktør=person:person-owner/);
  });

  it("list kan filtreres pa miljo og status; en annen tenant ser ingenting (RLS); et ukjent ref gir exit 3", async () => {
    const devArgv = baseRegister().map((x, i, a) => (a[i - 1] === "--environment" ? "dev" : x));
    const devReg = await cli([...devArgv, "--confirm", A]);
    expect(devReg.code, devReg.err).toBe(0);
    const dev = await cli(["list", "--tenant", A, "--environment", "dev"]);
    expect(dev.out).toContain(" dev ");
    expect(dev.out).not.toContain(" prod ");
    expect((await cli(["list", "--tenant", A, "--status", "revoked"])).out).not.toMatch(/sref_/);
    expect((await cli(["list", "--tenant", B])).out).not.toMatch(/sref_/);
    const missing = await cli(["show", "--tenant", B, "--ref", `sref_${"a".repeat(26)}`]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("finnes ikke");
  });

  it("show av et ref i en annen tenant er et vanlig «finnes ikke» (ingen kryss-tenant-lesing)", async () => {
    const id = await registerRef();
    const cross = await cli(["show", "--tenant", B, "--ref", id]);
    expect(cross.code).toBe(3);
    expect(cross.out).not.toContain(id.slice(5));
  });

  it("status viser modus og miljovakt; en ugyldig modus gjentas aldri; uten tenant ingen tellinger", async () => {
    const modes: Array<[Record<string, string>, string]> = [[{}, "off"], [{ JARVIS_MC_VAULT_V2: "off" }, "off"], [{ JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod" }, "observe"], [{ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "dev", INFISICAL_ENV: "dev" }, "enforce"]];
    for (const [env, mode] of modes) {
      const res = await cli(["status"], { env, pool: explode });
      expect(res.code).toBe(0);
      expect(res.out).toMatch(new RegExp(`JARVIS_MC_VAULT_V2 \\(sett fra migrate-tjenesten; api og worker har sin egen\\): ${mode}\\n`));
      expect(res.out).toContain("oppgi --tenant <id> for tellinger");
    }
    const invalid = await cli(["status"], { env: { JARVIS_MC_VAULT_V2: "Enforce!" }, pool: explode });
    expect(invalid.out).toContain("UGYLDIG verdi (api og worker nekter å starte)");
    expect(invalid.out).not.toContain("Enforce!");
    const noEnv = await cli(["status"], { env: { JARVIS_MC_VAULT_V2: "observe" }, pool: explode });
    expect(noEnv.out).toContain("prosessmiljø (JARVIS_ENV): ikke satt eller ukjent");
    expect(noEnv.out).toContain("vault_environment_missing");
    expect(noEnv.out).not.toContain("vault_v2_");
    // B-M2: enforce uten INFISICAL_ENV er et startproblem, og status peker på eierhandlingen (flytt de eldre hemmelighetene FØR enforce)
    const noInfisicalEnv = await cli(["status"], { env: { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod" }, pool: explode });
    expect(noInfisicalEnv.out).toContain("konfigurasjonsproblemer: vault_infisical_env_missing");
    expect(noInfisicalEnv.out).toContain("INFISICAL_ENV: enforce krever den EKSPLISITT og lik JARVIS_ENV");
    const observeNoEnv = await cli(["status"], { env: { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod" }, pool: explode });
    expect(observeNoEnv.out).toContain("advarsler: infisical_env_missing_for_enforce");
    expect(observeNoEnv.out).toContain("konfigurasjonsproblemer: ingen");
  });

  it("status --tenant teller refs per status, miljo og rotasjon", async () => {
    const res = await cli(["status", "--tenant", A]);
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/refs i tenant-a: \d+/);
    expect(res.out).toMatch(/per status: .*active=\d+/);
    expect(res.out).toMatch(/per miljø: .*prod=\d+/);
    expect(res.out).toMatch(/levende refs per rotasjonsstatus: .*ok=\d+/);
  });

  it("stale lister levende refs som ikke er ok og --json gir en versjonert fil UTEN lokator, formal, navn eller statisk ref", async () => {
    const id = await registerRef(["--connector", "fiken", "--credential-ref", "FIKEN_TOKEN"]); // 11 d gammel: ok
    const old = baseRegister(["--connector", "vipps", "--credential-ref", "STALE_REF_ONE"]).map((x, i, a) => (a[i - 1] === "--last-rotated" ? "2026-08-20" : x)); // 103 d av maks 90: overdue
    const oldRes = await cli([...old, "--confirm", A]);
    expect(oldRes.code, oldRes.err).toBe(0);
    const oldId = (oldRes.out.match(/sref_[a-z2-7]{26}/) as RegExpMatchArray)[0];
    const human = await cli(["stale", "--tenant", A]);
    expect(human.out).toContain(oldId);
    expect(human.out).not.toContain(` ${id} `);
    expect(human.out).toContain("Kalenderen er en MÅLING");
    const json = await cli(["stale", "--tenant", A, "--json"]);
    const parsed = JSON.parse(json.out) as { schema: string; generated_at: string; tenant_id: string; counts: { live: number; findings: number }; findings: Array<Record<string, unknown>> };
    expect(parsed.schema).toBe("vault-stale-report/v1");
    expect(parsed.generated_at).toBe(NOW.toISOString());
    expect(parsed.findings.map((f) => f["secret_ref_id"])).toContain(oldId);
    const finding = parsed.findings.find((f) => f["secret_ref_id"] === oldId) as Record<string, unknown>;
    expect(Object.keys(finding).sort()).toEqual(["age_days", "connector_id", "deadline", "environment", "max_age_days", "risk_class", "rotation_status", "secret_ref_id", "status"]);
    expect(finding).toMatchObject({ rotation_status: "overdue", risk_class: "C", environment: "prod", connector_id: "vipps" });
    for (const forbidden of ["orgs/", "STALE_REF_ONE", "payments", "cli-key-"]) expect(json.out).not.toContain(forbidden);
    expect(parsed.counts.findings).toBe(parsed.findings.length);
  });
});

describe("rotasjon og livssyklus pa ett ref (--confirm = ref-id)", () => {
  it("require-rotation --ref: dry-run endrer ikke, feil bekreftelse (tenant i stedet for ref-id) avvises, riktig bekreftelse setter rotation_required med hendelse, revisjon og signal", async () => {
    const id = await registerRef();
    const before = await counts();
    const sig = signals.signals.length;
    const dry = await cli(["require-rotation", "--tenant", A, "--trigger", "leak", "--ref", id]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`--confirm ${id}`);
    expect(dry.out).toContain("vurdering: lovlig (endrer status)");
    expect(await statusOf(id)).toBe("active");
    expect(await counts()).toEqual(before);
    expect(signals.signals.length).toBe(sig);
    const wrong = await cli(["require-rotation", "--tenant", A, "--trigger", "leak", "--ref", id, "--confirm", A]);
    expect(wrong.code).toBe(2);
    expect(await statusOf(id)).toBe("active");
    const done = await cli(["require-rotation", "--tenant", A, "--trigger", "leak", "--ref", id, "--confirm", id]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain(`Utført: ${id} er rotation_required.`);
    expect(await statusOf(id)).toBe("rotation_required");
    expect(await counts()).toEqual({ refs: before.refs, events: before.events + 1, audit: before.audit + 1 });
    expect(signals.signals.slice(sig).map((s) => [s.kind, s.code])).toEqual([["rotation_required", "leak"]]);
    const again = await cli(["require-rotation", "--tenant", A, "--trigger", "leak", "--ref", id, "--confirm", id]);
    expect(again.out).toContain("Ingen endring");
  });

  it("hele rotasjonsløpet: start (løses ikke), fullfor med ny baseline (løses igjen), feilet rotasjon holder kravet; hver er dry-run uten --confirm", async () => {
    const id = await registerRef();
    const started = await cli(["start-rotation", "--tenant", A, "--ref", id, "--confirm", id]);
    expect(started.code, started.err).toBe(0);
    expect(await statusOf(id)).toBe("rotating");
    const failed = await cli(["fail-rotation", "--tenant", A, "--ref", id]);
    expect(failed.out).toContain("DRY-RUN");
    expect(await statusOf(id)).toBe("rotating");
    expect((await cli(["fail-rotation", "--tenant", A, "--ref", id, "--confirm", id])).code).toBe(0);
    expect(await statusOf(id)).toBe("rotation_required");
    expect((await cli(["start-rotation", "--tenant", A, "--ref", id, "--confirm", id])).code).toBe(0);
    const early = await cli(["complete-rotation", "--tenant", A, "--ref", id, "--rotated-at", "2026-11-01", "--confirm", id]);
    expect(early.code).toBe(3);
    expect(early.err).toContain("avvist: rotated_at_invalid");
    expect(await statusOf(id)).toBe("rotating");
    const fresh = await cli(["complete-rotation", "--tenant", A, "--ref", id, "--rotated-at", "2026-11-30T09:00:00Z", "--confirm", id]);
    expect(fresh.code, fresh.err).toBe(0);
    expect(fresh.out).toContain(`Utført: ${id} er nå active`);
    const row = (await db.admin.query("SELECT status, last_rotated_at FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0];
    expect(row.status).toBe("active");
    expect(new Date(row.last_rotated_at as string).toISOString()).toBe("2026-11-30T09:00:00.000Z");
    const events = (await db.admin.query("SELECT event_type, reason_code FROM secret_ref_events WHERE secret_ref_id = $1 ORDER BY occurred_at, event_id", [id])).rows.map((r) => `${r.event_type}:${r.reason_code}`);
    expect(events).toEqual(["registered:registered", "rotation_started:rotation_started", "rotation_failed:rotation_failed", "rotation_started:rotation_started", "rotation_completed:rotation_done"]);
  });

  it("ulovlige overganger gir exit 3 med koden; revoke er endestasjon (aldri lovlig tilbake) og retire frigir navnet", async () => {
    const id = await registerRef(["--credential-ref", "LIFECYCLE_REF"]);
    const illegal = await cli(["fail-rotation", "--tenant", A, "--ref", id, "--confirm", id]);
    expect(illegal.code).toBe(3);
    expect(illegal.err).toContain("avvist: transition_illegal");
    const revoked = await cli(["revoke", "--tenant", A, "--ref", id, "--reason", "leak", "--confirm", id]);
    expect(revoked.code, revoked.err).toBe(0);
    expect(revoked.out).toContain("er nå revoked");
    expect(await statusOf(id)).toBe("revoked");
    // navnet er fortsatt styrt: kan ikke registreres pa nytt sa lenge det tilbakekalte refet ikke er avviklet
    const taken = await cli([...baseRegister(["--credential-ref", "LIFECYCLE_REF"]), "--confirm", A]);
    expect(taken.code).toBe(3);
    expect(taken.err).toContain("avvist: conflict");
    const back = await cli(["start-rotation", "--tenant", A, "--ref", id, "--confirm", id]);
    expect(back.code).toBe(3);
    expect(back.err).toContain("transition_illegal");
    // B-L7: avvikling av et ref MED statisk navn frigir navnet til den eldre stien og krever derfor en ekstra, typet bekreftelse (--confirm-name <NAVN>)
    const noName = await cli(["retire", "--tenant", A, "--ref", id, "--reason", "superseded", "--confirm", id]);
    expect(noName.code).toBe(2);
    expect(noName.err).toContain("--confirm-name må være NØYAKTIG LIFECYCLE_REF");
    expect(await statusOf(id)).toBe("revoked");
    expect((await cli(["retire", "--tenant", A, "--ref", id, "--reason", "superseded", "--confirm", id, "--confirm-name", "LIFECYCLE_REF"])).code).toBe(0);
    expect(await statusOf(id)).toBe("retired");
    expect((await cli([...baseRegister(["--credential-ref", "LIFECYCLE_REF"]), "--confirm", A])).code).toBe(0);
    const noop = await cli(["retire", "--tenant", A, "--ref", id, "--reason", "superseded", "--confirm", id]);
    expect(noop.out).toContain("Ingen endring");
  });

  it("et ukjent ref (eller et ref i en annen tenant) gir exit 3 uten endring", async () => {
    const id = await registerRef();
    const res = await cli(["revoke", "--tenant", B, "--ref", id, "--reason", "owner_decision", "--confirm", id]);
    expect(res.code).toBe(3);
    expect(res.err).toContain("finnes ikke");
    expect(await statusOf(id)).toBe("active");
  });
});

describe("require-rotation med filter og sweep", () => {
  it("--connector/--credential-ref/--all (+ --environment): dry-run-tallet er lik tallet ved utforelse, og kun levende refs i omfanget endres", async () => {
    const t = "tenant-b";
    const mk = async (extra: string[], environment = "prod"): Promise<string> => {
      const argv = baseRegister(extra).map((x, i, a) => (a[i - 1] === "--tenant" ? t : a[i - 1] === "--environment" ? environment : x));
      const res = await cli([...argv, "--confirm", t]);
      expect(res.code, res.err).toBe(0);
      return (res.out.match(/sref_[a-z2-7]{26}/) as RegExpMatchArray)[0];
    };
    const a = await mk(["--connector", "stripe"]);
    const b = await mk(["--connector", "stripe"]);
    const c = await mk(["--connector", "vipps", "--credential-ref", "FILTER_REF_ONE"]);
    const d = await mk(["--connector", "stripe"]);
    await cli(["revoke", "--tenant", t, "--ref", d, "--reason", "owner_decision", "--confirm", d]);
    const devRef = await mk(["--connector", "stripe"], "dev");
    const dry = await cli(["require-rotation", "--tenant", t, "--trigger", "offboarding", "--connector", "stripe", "--environment", "prod"]);
    expect(dry.out).toContain("2 levende refs treffer filteret, 2 ville bli endret");
    expect(dry.out).toContain(`--confirm ${t}`);
    for (const id of [a, b, c, d, devRef]) expect(await statusOf(id)).toBe(id === d ? "revoked" : "active");
    const done = await cli(["require-rotation", "--tenant", t, "--trigger", "offboarding", "--connector", "stripe", "--environment", "prod", "--confirm", t]);
    expect(done.out).toContain("2 levende refs traff filteret, 2 endret til rotation_required");
    expect([await statusOf(a), await statusOf(b), await statusOf(c), await statusOf(d), await statusOf(devRef)]).toEqual(["rotation_required", "rotation_required", "active", "revoked", "active"]);
    const byRef = await cli(["require-rotation", "--tenant", t, "--trigger", "tenant_change", "--credential-ref", "FILTER_REF_ONE", "--confirm", t]);
    expect(byRef.out).toContain("1 levende refs traff filteret, 1 endret");
    const all = await cli(["require-rotation", "--tenant", t, "--trigger", "tenant_change", "--all", "--confirm", t]);
    expect(all.out).toContain("levende refs traff filteret");
    expect(all.out).toMatch(/1 endret til rotation_required/); // kun dev-refet var igjen som active
    expect(await statusOf(devRef)).toBe("rotation_required");
    const again = await cli(["require-rotation", "--tenant", t, "--trigger", "tenant_change", "--all", "--confirm", t]);
    expect(again.out).toContain("0 endret");
    const sentTriggers = signals.signals.filter((s) => s.kind === "rotation_required").map((s) => s.code);
    for (const code of sentTriggers) expect([...ROTATION_TRIGGERS, "rotation_failed"]).toContain(code);
  });

  it("sweep: dry-run teller uten a skrive; utforelse skriver vault.rotation_overdue (en gang per dogn) og endrer aldri en status", async () => {
    const t = A;
    const old = baseRegister(["--connector", "vipps", "--credential-ref", "SWEEP_REF_ONE"]).map((x, i, a) => (a[i - 1] === "--last-rotated" ? "2026-03-01" : x));
    const reg = await cli([...old, "--confirm", t]);
    const id = (reg.out.match(/sref_[a-z2-7]{26}/) as RegExpMatchArray)[0];
    const before = await counts();
    const dry = await cli(["sweep", "--tenant", t]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toMatch(/\d+ levende refs, [1-9]\d* ville bli meldt/);
    expect(await counts()).toEqual(before);
    const done = await cli(["sweep", "--tenant", t, "--confirm", t]);
    expect(done.code).toBe(0);
    const reported = Number((done.out.match(/(\d+) meldt/) as RegExpMatchArray)[1]);
    expect(reported).toBeGreaterThan(0);
    expect((await counts()).audit).toBe(before.audit + reported);
    const again = await cli(["sweep", "--tenant", t, "--confirm", t]);
    expect(again.out).toMatch(/0 meldt, \d+ allerede meldt/);
    expect(await statusOf(id)).toBe("active");
    const wrong = await cli(["sweep", "--tenant", t, "--confirm", B]);
    expect(wrong.code).toBe(2);
  });
});

describe("utskrift og sikkerhet", () => {
  it("styre- og retningstegn i en argumentverdi som gjentas (tenant) nar aldri terminalen rått", async () => {
    // styretegnene bygges ved kjoring (ingen rå styre- eller retningstegn i kildefilen)
    const esc = String.fromCharCode(27);
    const rlo = String.fromCodePoint(0x202e);
    const evil = `tenant-x${esc}[31m${rlo}`;
    for (const argv of [["list", "--tenant", evil], ["stale", "--tenant", evil], ["status", "--tenant", evil]]) {
      const res = await cli(argv);
      const all = `${res.out}\n${res.err}`;
      expect(all).not.toContain(esc);
      expect(all).not.toContain(rlo);
      if (argv[0] === "list") expect(all).toContain("\\u{1b}");
    }
    const bad = await cli(["list", "--tenant", A, `--x${esc}[31m`, "v"]);
    expect(bad.code).toBe(2);
    expect(bad.err).not.toContain(esc);
  });

  it("stale --json er gyldig JSON uten raa styre-/retningstegn selv om tenant-id-en har dem (jsonTerminalSafe), og linjeskift beholdes", async () => {
    const esc = String.fromCharCode(27);
    const rlo = String.fromCodePoint(0x202e);
    const evil = `tenant-y${esc}${rlo}`;
    const res = await cli(["stale", "--tenant", evil, "--json"]);
    expect(res.code).toBe(0);
    expect(res.out).not.toContain(esc);
    expect(res.out).not.toContain(rlo);
    expect(res.out).toContain("\n");
    const parsed = JSON.parse(res.out) as { tenant_id: string };
    expect(parsed.tenant_id).toBe(evil); // JSON-escapene gir tilbake nøyaktig den opprinnelige verdien
    expect(jsonTerminalSafe(`{"a": "x${rlo}y"}\n{"b": 1}`)).toBe('{"a": "x\\u202ey"}\n{"b": 1}');
    expect(jsonTerminalSafe(`"${String.fromCodePoint(0xe0041)}"`)).toBe('"\\udb40\\udc41"'); // tag-tegn (astralt plan) = surrogatpar
    expect(jsonTerminalSafe("ren tekst aeoa\n")).toBe("ren tekst aeoa\n");
  });

  it("en databasefeil skrives REDIGERT (aldri en verdi i meldingen) som en avvisning (exit 3)", async () => {
    const secretish = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const broken = { connect: async () => { throw new Error(`connection failed with ${secretish}`); } } as never;
    const res = await cli(["list", "--tenant", A], { pool: broken });
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist:");
    expect(res.err).not.toContain(secretish);
  });

  it("ingen kommando skriver ut en hemmelighetsverdi eller leser fra hvelvet: CLI-en importerer ingen leverandorklient og leser ikke process.env selv (statisk vakt)", () => {
    const source = readFileSync(resolve(REPO, "apps/api/src/vault-refs-cli.ts"), "utf8");
    const code = source.split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/**")).join("\n");
    expect(code).not.toMatch(/process\.env|console\.|fetch\(|InfisicalSecretProvider|InfisicalOrgVaultReader|\bsdk\b/i);
    expect(code).not.toMatch(/@jarvis\/tool-gateway/);
    expect(code).not.toMatch(/\bINSERT\b|\bUPDATE\b|\bDELETE\b/i); // all skriving går via SecretRefRegistry (en transaksjon med hendelse og revisjon)
  });

  it("connectorCatalogFrom bygger den lukkede katalogen fra connector-registeret (alle id-er gyldige connector-id-er; alle statiske refs gyldige ref-navn)", () => {
    const catalog = connectorCatalogFrom(CONNECTOR_REGISTRY);
    expect(catalog.knownConnectorIds.size).toBe(CONNECTOR_REGISTRY.length);
    for (const id of catalog.knownConnectorIds) expect(id).toMatch(/^[a-z][a-z0-9_]{1,39}$/);
    for (const [id, refs] of catalog.connectorCredentialRefs) {
      for (const ref of refs) expect(ref, id).toMatch(/^[A-Z][A-Z0-9_]{2,80}$/);
    }
    expect(catalog.connectorCredentialRefs.get("github")?.has("JARVIS_GITHUB_TOKEN")).toBe(true);
    expect(connectorCatalogFrom([{ id: "x_conn", credential_refs: ["A_REF"], optional_credential_refs: ["B_REF"] }]).connectorCredentialRefs.get("x_conn")).toEqual(new Set(["A_REF", "B_REF"]));
  });
});
