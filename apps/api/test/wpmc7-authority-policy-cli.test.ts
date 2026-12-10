import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_MAX_TTL_MS, APPROVAL_V2_DEFAULT_TTL_MS, AUTHORITY_AUDIT_TYPES, AUTHORITY_POLICY_MAX_BYTES, EXTERNAL_TENANT_POLICY_TEMPLATE, OWNER_DEFAULT_POLICY, authorityPolicyDigest, parseAuthorityPolicy, type AuthorityPolicy } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { resolveAuthority } from "@jarvis/policy";
import { AuthorityPolicyUsageError, describePolicy, diffPolicies, guardedIo, parseAuthorityPolicyArgs, policyWarnings, runAuthorityPolicyCli } from "../src/authority-policy-cli.ts";
import { readPolicyFile, readPolicyStream } from "../src/authority-policy-io.ts";

/**
 * WP-MC7 K9: eier-CLI-en for authority-policyer (`status`, `verify`, `template`, `seed`, `publish`) mot EKTE Postgres med en ADMIN-pool (som `migrate`-tjenesten på NAS): bruksfeil FØR databasen, dry-run som ikke skriver, typet bekreftelse, streng
 * validering av policyen, versjonskjeden, revisjonen og at begrunnelsen aldri skrives ut igjen. To tenants (en ekstern og en eierstyrt) og flere personer.
 */
const OWNER = "p-mc7cli-owner";
const OTHER = "p-mc7cli-other";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc7-cli-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  for (const p of [OWNER, OTHER]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
}, 240_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

let n = 0;
async function tenant(relation: "external" | "owner_controlled" | null): Promise<string> {
  n += 1;
  const id = `t-cli7-${n}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [id]);
  for (const person of [OWNER, OTHER]) await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $2, 'member', 'active')", [person, id]);
  if (relation !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ($1, $2, $2, $3, 'active')", [`org-${id}`, id, relation]);
  return id;
}

interface Run { code: number; out: string; err: string }
async function cli(argv: string[], over: { files?: Record<string, string>; stdin?: string; owner?: string; ownerTenant?: string } = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAuthorityPolicyCli(argv, {
    owner: { owner_person_id: over.owner ?? OWNER, owner_tenant_id: over.ownerTenant ?? "t-eier" }, pool: admin, io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    readFile: (path) => { const text = over.files?.[path]; if (text === undefined) throw new Error("ENOENT"); return text; },
    readStdin: async () => { if (over.stdin === undefined) throw new Error("no_stdin"); return over.stdin; }
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const rows = async (id: string): Promise<Array<{ version: number; supersedes: number | null; created_by: string; reason: string; policy_digest: string }>> =>
  (await admin.query("SELECT version, supersedes, created_by, reason, policy_digest FROM authority_policies WHERE tenant_id = $1 ORDER BY version", [id])).rows;
const json = (policy: AuthorityPolicy): string => JSON.stringify(policy, null, 2);
const derived = (patch: (p: AuthorityPolicy) => void): AuthorityPolicy => { const copy = JSON.parse(JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE)) as AuthorityPolicy; patch(copy); return copy; };

describe("A: bruksfeil før databasen", () => {
  const bad: Array<[string[], RegExp]> = [
    [[], /kommando mangler/], [["slett"], /ukjent kommando/], [["status"], /--tenant er påkrevd/], [["status", "--tenant"], /mangler verdi/], [["status", "--tenant", "t-x", "--tenant", "t-y"], /flere ganger/],
    [["status", "--tenant", "t-x", "--x", "1"], /ukjent flagg/], [["status", "tenant"], /uventet argument/], [["status", "--tenant", "a b"], /--tenant må være/],
    [["template"], /--kind er påkrevd/], [["template", "--kind", "alle"], /--kind må være owner eller external/],
    [["seed", "--tenant", "t-xx", "--kind", "external"], /--reason er påkrevd/], [["seed", "--tenant", "t-xx", "--reason", "x"], /--kind er påkrevd/], [["seed", "--tenant", "t-xx", "--kind", "external", "--reason", "   "], /--reason må være/],
    [["seed", "--tenant", "t-xx", "--kind", "external", "--reason", "x".repeat(501)], /--reason må være/],
    [["publish", "--tenant", "t-xx", "--reason", "x"], /NØYAKTIG én av/], [["publish", "--tenant", "t-xx", "--reason", "x", "--file", "p", "--stdin"], /NØYAKTIG én av/],
    [["publish", "--tenant", "t-xx", "--reason", "x", "--stdin", "--stdin"], /flere ganger/], [["status", "--tenant", "t-xx", "--stdin"], /ukjent flagg/], [["verify", "--tenant", "t-xx", "--confirm", "t-xx"], /ukjent flagg/]
  ];
  for (const [argv, pattern] of bad) {
    it(`${JSON.stringify(argv)} -> exit 2`, async () => {
      const before = (await admin.query("SELECT count(*)::int AS c FROM authority_policies")).rows[0].c as number;
      const r = await cli(argv);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(pattern);
      expect(r.err).toContain("bruk: authority-policy-main.ts");
      expect((await admin.query("SELECT count(*)::int AS c FROM authority_policies")).rows[0].c).toBe(before);
    });
  }

  it("parseren kaster AuthorityPolicyUsageError (og kun den) for ugyldig bruk", () => {
    expect(() => parseAuthorityPolicyArgs(["slett"])).toThrow(AuthorityPolicyUsageError);
    expect(parseAuthorityPolicyArgs(["publish", "--tenant", "t-xx", "--stdin", "--reason", "grunn"])).toEqual({ command: "publish", flags: { tenant: "t-xx", reason: "grunn" }, stdin: true });
  });
});

describe("B: template", () => {
  it("skriver standardpolicyen som gyldig JSON for begge typer (ingen database), og den parses av den strenge validatoren", async () => {
    for (const [kind, expected] of [["owner", OWNER_DEFAULT_POLICY], ["external", EXTERNAL_TENANT_POLICY_TEMPLATE]] as const) {
      const r = await cli(["template", "--kind", kind]);
      expect(r.code).toBe(0);
      const parsed = parseAuthorityPolicy(JSON.parse(r.out));
      expect(parsed.ok).toBe(true);
      expect(parsed.ok ? authorityPolicyDigest(parsed.policy) : "").toBe(authorityPolicyDigest(expected));
    }
  });
});

describe("C: status og verify", () => {
  it("uten policy: eierens tenant = dagens oppførsel (versjon 0), ekstern = nektet, ukjent tenant = exit 3", async () => {
    const own = await tenant("owner_controlled");
    const external = await tenant("external");
    const personal = await tenant(null);
    const a = await cli(["status", "--tenant", own]);
    expect(a.code).toBe(0);
    expect(a.out).toContain("implisitt versjon 0");
    expect(a.out).toContain("relasjon:   owner_controlled");
    const b = await cli(["status", "--tenant", external]);
    expect(b.out).toContain("no_policy_external_tenant");
    expect((await cli(["status", "--tenant", personal])).out).toContain("ingen organisasjonsprofil");
    const missing = await cli(["status", "--tenant", "t-finnes-ikke"]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("finnes ikke");
    expect((await cli(["verify", "--tenant", "t-finnes-ikke"])).code).toBe(3);
  });

  it("A-F4/B-L4: modusen er UKJENT her (flagget settes kun i api og worker, ikke i migrate-tjenesten): merkelappen og merknaden sier det ærlig, og ingen utskrift påstår at policyen «ikke håndheves» eller at flagget er AV - uansett hva CLI-prosessens eget miljø inneholder", async () => {
    const t = await tenant("external");
    const saved = process.env["JARVIS_MC_AUTHORITY_V2"];
    try {
      for (const value of [undefined, "off", "observe", "enforce"]) {
        if (value === undefined) delete process.env["JARVIS_MC_AUTHORITY_V2"];
        else process.env["JARVIS_MC_AUTHORITY_V2"] = value;
        const status = await cli(["status", "--tenant", t]);
        expect(status.out, String(value)).toContain("håndheving: modus ukjent her: se api/worker");
        expect(status.out, String(value)).toContain("settes kun i api og worker, ikke i denne tjenesten (migrate): modusen er ukjent her");
        expect(status.out, String(value)).toContain("håndheves av api/worker når de kjører med enforce");
        const dry = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "x"]);
        expect(dry.out, String(value)).toContain("modusen er ukjent her");
        for (const text of [status.out, dry.out]) {
          expect(text, String(value)).not.toMatch(/håndheves ikke|er AV\b|håndheving: (off|observe|enforce)\b/);
        }
      }
    } finally {
      if (saved === undefined) delete process.env["JARVIS_MC_AUTHORITY_V2"];
      else process.env["JARVIS_MC_AUTHORITY_V2"] = saved;
    }
  });

  it("verify: alle versjoner leselige = exit 0; en uleselig rad (feil kontrollsum) = exit 3 og versjonen nevnes", async () => {
    const t = await tenant("external");
    await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", t]);
    const ok = await cli(["verify", "--tenant", t]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("1 versjon(er), 0 uleselig(e)");
    await admin.query(
      "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 2, $2::jsonb, $3, 'system:test_seed', 'korrupt', 1)",
      [t, JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE), "0".repeat(64)]
    );
    const bad = await cli(["verify", "--tenant", t]);
    expect(bad.code).toBe(3);
    expect(bad.out).toContain("1 uleselig(e) (v2)");
    const status = await cli(["status", "--tenant", t]);
    expect(status.out).toContain("ULESELIG");
    expect(status.out).toContain("policy_unreadable");
  });
});

describe("D: seed", () => {
  it("dry-run skriver ingenting; en feil bekreftelse er exit 2; med riktig bekreftelse skrives versjon 1, og en andre seed avvises", async () => {
    const t = await tenant("external");
    const dry = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect(dry.out).toContain(`kontrollsum ${authorityPolicyDigest(EXTERNAL_TENANT_POLICY_TEMPLATE)}`);
    expect(await rows(t)).toHaveLength(0);
    const wrong = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", "t-annen"]);
    expect(wrong.code).toBe(2);
    expect(await rows(t)).toHaveLength(0);
    const done = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", t]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Utført: versjon 1");
    const stored = await rows(t);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ version: 1, supersedes: null, created_by: `person:${OWNER}`, reason: "oppstart", policy_digest: authorityPolicyDigest(EXTERNAL_TENANT_POLICY_TEMPLATE) });
    const again = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "igjen", "--confirm", t]);
    expect(again.code).toBe(3);
    expect(again.err).toContain("har allerede en policy");
    expect(await rows(t)).toHaveLength(1);
  });

  it("eier-standarden (dagens oppførsel) kan aldri seedes på en EKSTERN organisasjon, men på en eierstyrt tenant og en tenant uten profil", async () => {
    const external = await tenant("external");
    const refused = await cli(["seed", "--tenant", external, "--kind", "owner", "--reason", "x", "--confirm", external]);
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("EKSTERN");
    expect(await rows(external)).toHaveLength(0);
    for (const relation of ["owner_controlled", null] as const) {
      const t = await tenant(relation);
      expect((await cli(["seed", "--tenant", t, "--kind", "owner", "--reason", "x", "--confirm", t])).code).toBe(0);
      expect((await rows(t))[0]?.policy_digest).toBe(authorityPolicyDigest(OWNER_DEFAULT_POLICY));
    }
  });

  it("seeding i en tenant berører aldri en annen tenant (to tenants)", async () => {
    const a = await tenant("external");
    const b = await tenant("external");
    await cli(["seed", "--tenant", a, "--kind", "external", "--reason", "a", "--confirm", a]);
    expect(await rows(a)).toHaveLength(1);
    expect(await rows(b)).toHaveLength(0);
  });
});

describe("E: publish", () => {
  const FILE = "/policy/ny.json";

  it("en avvist skriving (aktøren finnes ikke) gir exit 3 og `avvist: actor_invalid`, aldri «Utført», og ingenting skrives", async () => {
    const t = await tenant("external");
    const seeded = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", t], { owner: "p-finnes-ikke" });
    expect(seeded.code).toBe(3);
    expect(seeded.err).toContain("avvist: actor_invalid");
    expect(seeded.out).not.toContain("Utført");
    expect(await rows(t)).toEqual([]);
    const ok = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", t]);
    expect(ok.code).toBe(0);
    const next = derived((p) => { p.approval.max_ttl_ms = 120_000; });
    const refused = await cli(["publish", "--tenant", t, "--file", FILE, "--reason", "forsøk", "--confirm", t], { files: { [FILE]: json(next) }, owner: "p-finnes-ikke" });
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("avvist: actor_invalid");
    expect((await rows(t)).map((r) => r.version)).toEqual([1]);
  });

  it("neste versjon fra fil: dry-run viser endringene mot gjeldende, bekreftelse skriver versjon 2 (forrige + 1) med kjeden ubrutt", async () => {
    const t = await tenant("external");
    await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", t]);
    const next = derived((p) => { p.classes.B = { authority: "roles", roles: ["owner", "system", "admin"], min_auth_strength: "active" }; p.approval.approver_roles = ["owner", "finance"]; p.thresholds = [{ currency: "NOK", at_least_minor: 100_000, approver_roles: ["owner"], require_distinct_device: false }]; });
    const dry = await cli(["publish", "--tenant", t, "--file", FILE, "--reason", "utvid"], { files: { [FILE]: json(next) } });
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect(dry.out).toMatch(/: versjon 2, kontrollsum [0-9a-f]{64}/);
    expect(dry.out).toContain("endringer mot v1:");
    expect(dry.out).toContain("classes.B.roles");
    expect(dry.out).toContain("approval.approver_roles");
    expect(dry.out).toContain("terskel: fra 100000 NOK");
    expect(await rows(t)).toHaveLength(1);
    const done = await cli(["publish", "--tenant", t, "--file", FILE, "--reason", "utvid", "--confirm", t], { files: { [FILE]: json(next) } });
    expect(done.code).toBe(0);
    expect(done.out).toContain("Utført: versjon 2 (etter v1)");
    const stored = await rows(t);
    expect(stored.map((r) => [r.version, r.supersedes])).toEqual([[1, null], [2, 1]]);
    expect(stored[1]?.policy_digest).toBe(authorityPolicyDigest(next));
    const status = await cli(["status", "--tenant", t]);
    expect(status.out).toContain("versjon 2");
    expect(status.out).toContain("v2 (etter v1)");
  });

  it("fra stdin virker likt; en tom endring sier at en ny versjon likevel ugyldiggjør utestående godkjenninger", async () => {
    const t = await tenant("external");
    await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", t]);
    const r = await cli(["publish", "--tenant", t, "--stdin", "--reason", "samme", "--confirm", t], { stdin: json(EXTERNAL_TENANT_POLICY_TEMPLATE) });
    expect(r.code).toBe(0);
    expect(r.out).toContain("ingen endring mot gjeldende policy");
    expect((await rows(t)).map((x) => x.version)).toEqual([1, 2]);
  });

  it("ugyldig policy avvises FØR noe skrives (exit 2): ikke JSON, ukjent nøkkel, kun-lese-rolle i en autoritetsliste, ukjent rolle, feil format, for stor, manglende fil", async () => {
    const t = await tenant("external");
    const base = ["publish", "--tenant", t, "--file", FILE, "--reason", "x", "--confirm", t];
    const withAuditor = derived((p) => { p.approval.approver_roles = ["viewer_auditor"]; });
    const unknownRole = JSON.parse(json(EXTERNAL_TENANT_POLICY_TEMPLATE)) as { approval: { approver_roles: string[] } };
    unknownRole.approval.approver_roles = ["superadmin"];
    const cases: Array<[string, string | undefined, RegExp]> = [
      ["ikke JSON", "{", /ikke gyldig JSON/],
      ["ukjent nøkkel", JSON.stringify({ ...EXTERNAL_TENANT_POLICY_TEMPLATE, ekstra: 1 }), /ugyldig/],
      ["kun-lese-rolle", json(withAuditor), /ugyldig/],
      ["ukjent rolle", JSON.stringify(unknownRole), /ugyldig/],
      ["feil format", JSON.stringify({ ...EXTERNAL_TENANT_POLICY_TEMPLATE, policy_format: 2 }), /ugyldig/],
      ["for stor", ` ${json(EXTERNAL_TENANT_POLICY_TEMPLATE)}${" ".repeat(AUTHORITY_POLICY_MAX_BYTES)}`, /for stor/],
      ["tomt objekt", "{}", /ugyldig/],
      ["manglende fil", undefined, /kunne ikke lese/]
    ];
    for (const [name, content, pattern] of cases) {
      const r = await cli(base, { files: content === undefined ? {} : { [FILE]: content } });
      expect(r.code, name).toBe(2);
      expect(r.err, name).toMatch(pattern);
    }
    expect(await rows(t)).toHaveLength(0);
    expect((await cli(["publish", "--tenant", t, "--stdin", "--reason", "x", "--confirm", t])).err).toContain("kunne ikke lese");
  });

  it("publish uten seed (ingen policy) gir versjon 1; en uleselig gjeldende versjon erstattes av en ny gyldig (historikken beholdes)", async () => {
    const t = await tenant("external");
    const first = await cli(["publish", "--tenant", t, "--file", FILE, "--reason", "første", "--confirm", t], { files: { [FILE]: json(EXTERNAL_TENANT_POLICY_TEMPLATE) } });
    expect(first.out).toContain("Utført: versjon 1");
    await admin.query("INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 2, $2::jsonb, $3, 'system:test_seed', 'korrupt', 1)", [t, JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE), "1".repeat(64)]);
    const fix = await cli(["publish", "--tenant", t, "--file", FILE, "--reason", "rett opp", "--confirm", t], { files: { [FILE]: json(EXTERNAL_TENANT_POLICY_TEMPLATE) } });
    expect(fix.code).toBe(0);
    expect(fix.out).toContain("er uleselig");
    expect(fix.out).toContain("Utført: versjon 3 (etter v2)");
    expect((await rows(t)).map((r) => r.version)).toEqual([1, 2, 3]);
    expect((await cli(["status", "--tenant", t])).out).toContain("Gjeldende policy er versjon 3");
  });

  it("revisjon: `authority.policy_published` med faste felt, aktøren er den konfigurerte eieren; begrunnelsen skannes for hemmeligheter og skrives aldri ut igjen", async () => {
    const t = await tenant("external");
    const token = `ghp_${"Cd2".repeat(14)}`;
    const r = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", `oppstart ${token} ferdig`, "--confirm", t]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(token);
    expect(r.out).not.toContain("oppstart");
    expect((await rows(t))[0]?.reason).not.toContain(token);
    const audit = (await admin.query("SELECT person_id, decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2", [t, AUTHORITY_AUDIT_TYPES.policy_published])).rows as Array<{ person_id: string; decision: string; reason: string; payload: Record<string, unknown> }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ person_id: OWNER, decision: "ALLOW", reason: "policy_seeded" });
    expect(Object.keys(audit[0]?.payload ?? {}).sort()).toEqual(["contract_min", "policy_digest", "supersedes", "version"]);
  });
});

describe("F: visningsfunksjonene er rene og deterministiske", () => {
  it("describePolicy dekker alle regler og diffPolicies gir kun faktiske endringer", () => {
    const lines = describePolicy(EXTERNAL_TENANT_POLICY_TEMPLATE);
    expect(lines.join("\n")).toContain("klasse D: approval_only");
    expect(lines.join("\n")).toContain("kontrakt>=2");
    expect(diffPolicies(EXTERNAL_TENANT_POLICY_TEMPLATE, EXTERNAL_TENANT_POLICY_TEMPLATE)).toEqual([]);
    const changed = derived((p) => { p.approval.contract_min = 1; });
    expect(diffPolicies(EXTERNAL_TENANT_POLICY_TEMPLATE, changed)).toEqual(["approval.contract_min: 2 -> 1"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// G. advarsler (fiks-runde 1: B-L2, B-L5, B-M2, B-L3)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const ownerBase = (patch: (p: AuthorityPolicy) => void): AuthorityPolicy => { const copy = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as AuthorityPolicy; patch(copy); return copy; };
const warnings = (policy: AuthorityPolicy, ownerTenant = false): string[] => policyWarnings(policy, { ownerTenant });
const hasWarning = (policy: AuthorityPolicy, needle: string | RegExp, ownerTenant = false): boolean => warnings(policy, ownerTenant).some((w) => (typeof needle === "string" ? w.includes(needle) : needle.test(w)));

describe("G: policyWarnings (rene advarsler, aldri en blokkering)", () => {
  it("standardpolicyene har INGEN advarsler (verken for en eier-tenant eller en ekstern), og hver advarsel starter med `ADVARSEL: `", () => {
    expect(warnings(OWNER_DEFAULT_POLICY, true)).toEqual([]);
    expect(warnings(OWNER_DEFAULT_POLICY, false)).toEqual([]);
    expect(warnings(EXTERNAL_TENANT_POLICY_TEMPLATE, false)).toEqual([]);
    const loud = ownerBase((p) => {
      p.classes.D = { authority: "deny", min_auth_strength: "passive" };
      p.approval.approver_roles = ["finance"];
      p.approval.distinct_device_always = true;
      p.cross_entity.extra_actions = [{ tool_id: "crm", action: "share_contact" }];
    });
    const all = warnings(loud, true);
    expect(all.length).toBeGreaterThanOrEqual(4);
    for (const line of all) expect(line.startsWith("ADVARSEL: ")).toBe(true);
  });

  it("B-L2: klasse D = legacy og contract_min = 1: egne godkjennerroller, terskler, krav om beløpsgrense og distinkt enhet gjelder KUN v2-godkjenninger (en v1-godkjenning omgår dem); ikke ved contract_min 2, approval_only eller standardverdiene", () => {
    const needle = "gjelder KUN v2-godkjenninger";
    expect(hasWarning(ownerBase((p) => { p.approval.approver_roles = ["owner", "system"]; }), needle)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.approval.approver_roles = ["system"]; }), needle)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.thresholds = [{ currency: "NOK", at_least_minor: 5, approver_roles: ["owner"], require_distinct_device: false }]; }), needle)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.approval.require_limit_for_amount = true; }), needle)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.approval.distinct_device_always = true; }), needle)).toBe(true);
    // ingen av de fire: standardverdiene
    expect(hasWarning(OWNER_DEFAULT_POLICY, needle)).toBe(false);
    // contract_min 2 eller klasse D = approval_only håndhever reglene (v1 er en nedgradering): ingen advarsel
    expect(hasWarning(ownerBase((p) => { p.approval.contract_min = 2; p.approval.approver_roles = ["owner", "system"]; p.approval.require_limit_for_amount = true; }), needle)).toBe(false);
    expect(hasWarning(ownerBase((p) => { p.classes.D = { authority: "approval_only", min_auth_strength: "passive" }; p.approval.approver_roles = ["owner", "system"]; }), needle)).toBe(false);
    // PC-1 krever alltid v2, så et distinkt-enhet-krav for kryss-enhet alene er ikke omgåelig med v1
    expect(hasWarning(ownerBase((p) => { p.cross_entity.require_distinct_device = true; }), needle)).toBe(false);
  });

  it("B-L5: distinkt enhet uten kilde (alltid, i en terskel eller for PC-1) gir advarselen `second_device_unavailable`; uten kravet er den borte", () => {
    const needle = "second_device_unavailable";
    expect(hasWarning(ownerBase((p) => { p.approval.distinct_device_always = true; }), needle)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.thresholds = [{ currency: "NOK", at_least_minor: 5, approver_roles: ["owner"], require_distinct_device: true }]; }), needle)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.cross_entity.require_distinct_device = true; }), needle)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.thresholds = [{ currency: "NOK", at_least_minor: 5, approver_roles: ["owner"], require_distinct_device: false }]; }), needle)).toBe(false);
    expect(hasWarning(OWNER_DEFAULT_POLICY, needle)).toBe(false);
  });

  it("B-L5: en terskel som ingen rolle kan oppfylle sammen med godkjennerlisten (også kumulativt: ALLE terskler fra beløpet må oppfylles av ÉN rolle) gir en advarsel per terskel; valutaer er uavhengige", () => {
    const needle = /terskel fra (\d+) (\w+) \(minste enhet\): ingen rolle står både i godkjennerlisten og i alle terskler/;
    const lines = (p: AuthorityPolicy): string[] => warnings(p).filter((w) => needle.test(w));
    // disjunkt: godkjennerlisten [owner], terskelen [system]
    const disjoint = ownerBase((p) => { p.thresholds = [{ currency: "NOK", at_least_minor: 100, approver_roles: ["system"], require_distinct_device: false }]; });
    expect(lines(disjoint)).toHaveLength(1);
    expect(lines(disjoint)[0]).toContain("fra 100 NOK");
    // overlapp: ingen advarsel
    expect(lines(ownerBase((p) => { p.approval.approver_roles = ["owner", "system"]; p.thresholds = [{ currency: "NOK", at_least_minor: 100, approver_roles: ["system"], require_distinct_device: false }]; }))).toEqual([]);
    // kumulativt: T1 (fra 100) kan oppfylles av owner, men fra 500 gjelder BEGGE og felles rolle finnes ikke
    const cumulative = ownerBase((p) => {
      p.approval.approver_roles = ["owner", "system"];
      p.thresholds = [
        { currency: "NOK", at_least_minor: 100, approver_roles: ["owner"], require_distinct_device: false },
        { currency: "NOK", at_least_minor: 500, approver_roles: ["system"], require_distinct_device: false }
      ];
    });
    expect(lines(cumulative)).toHaveLength(1);
    expect(lines(cumulative)[0]).toContain("fra 500 NOK");
    // en annen valuta er uavhengig: terskelen i EUR bryr seg ikke om NOK-terskelen
    const twoCurrencies = ownerBase((p) => {
      p.approval.approver_roles = ["owner", "system"];
      p.thresholds = [
        { currency: "NOK", at_least_minor: 100, approver_roles: ["owner"], require_distinct_device: false },
        { currency: "EUR", at_least_minor: 500, approver_roles: ["system"], require_distinct_device: false }
      ];
    });
    expect(lines(twoCurrencies)).toEqual([]);
  });

  it("fiks-runde 1 (N75, N79): advarslene er rene funksjoner av policyobjektet også for et objekt skjemaet ville avvist: en duplisert terskel gir EN advarsel (ikke to), og en roller-liste som ikke er i kraft (klasse B/C er ikke `roles`) gir ingen rolleadvarsel", () => {
    const needle = /terskel fra (\d+) (\w+) \(minste enhet\)/;
    const duplicated = ownerBase((p) => {
      p.thresholds = [
        { currency: "NOK", at_least_minor: 100, approver_roles: ["system"], require_distinct_device: false },
        { currency: "NOK", at_least_minor: 100, approver_roles: ["system"], require_distinct_device: false }
      ];
    });
    expect(warnings(duplicated).filter((line) => needle.test(line))).toHaveLength(1);
    // klasse B/C har en roller-liste med en modellert, ikke-aktivert rolle, men reglene er `legacy`/`deny`: listen er ikke i kraft, så ingen rolleadvarsel
    const notInForce = ownerBase((p) => {
      p.classes.B = { authority: "legacy", roles: ["support"], min_auth_strength: "passive" };
      p.classes.C = { authority: "deny", roles: ["marketing"], min_auth_strength: "passive" };
    });
    expect(warnings(notInForce).filter((line) => /support|marketing|klasse B \(roles\)|klasse C \(roles\)/.test(line))).toEqual([]);
    // kontroll: er reglene `roles`, kommer advarslene (listen er i kraft)
    const inForce = ownerBase((p) => {
      p.classes.B = { authority: "roles", roles: ["support"], min_auth_strength: "passive" };
      p.classes.C = { authority: "roles", roles: ["marketing"], min_auth_strength: "passive" };
    });
    const loud = warnings(inForce).filter((line) => /support|marketing/.test(line));
    expect(loud.some((line) => line.includes("support"))).toBe(true);
    expect(loud.some((line) => line.includes("marketing"))).toBe(true);
  });

  it("B-L5: roller som er modellert men ikke aktivert (MC-2) gir en advarsel per rolle, og en liste uten NOEN aktiv rolle gir en egen advarsel (godkjennerlisten: klasse D via v2 er låst); aktive roller gir ingen", () => {
    const inactive = (p: AuthorityPolicy, role: string): boolean => warnings(p).some((w) => w.includes(`rollen ${role} er modellert men ikke aktivert`));
    expect(inactive(ownerBase((p) => { p.approval.approver_roles = ["owner", "finance"]; }), "finance")).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.approval.approver_roles = ["owner", "finance"]; }), "har ingen aktiv rolle")).toBe(false);
    const onlyFinance = ownerBase((p) => { p.approval.approver_roles = ["finance"]; });
    expect(hasWarning(onlyFinance, "godkjennerlisten har ingen aktiv rolle (finance)")).toBe(true);
    expect(hasWarning(onlyFinance, "klasse D via v2 er låst")).toBe(true);
    expect(inactive(ownerBase((p) => { p.thresholds = [{ currency: "NOK", at_least_minor: 5, approver_roles: ["owner", "marketing"], require_distinct_device: false }]; }), "marketing")).toBe(true);
    const roleB = ownerBase((p) => { p.classes.B = { authority: "roles", roles: ["marketing"], min_auth_strength: "active" }; });
    expect(hasWarning(roleB, "klasse B (roles) har ingen aktiv rolle (marketing)")).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.classes.C = { authority: "roles", roles: ["developer", "owner"], min_auth_strength: "active" }; }), "klasse C (roles) har ingen aktiv rolle")).toBe(false);
    expect(inactive(ownerBase((p) => { p.classes.C = { authority: "roles", roles: ["developer", "owner"], min_auth_strength: "active" }; }), "developer")).toBe(true);
    // aktive roller (owner, system) gir ingen slik advarsel
    expect(warnings(ownerBase((p) => { p.approval.approver_roles = ["owner", "system"]; p.classes.B = { authority: "roles", roles: ["owner", "system"], min_auth_strength: "active" }; }), false).some((w) => /modellert men ikke aktivert|ingen aktiv rolle/.test(w))).toBe(false);
    // ingen aktive roller i en `legacy`-regel (roller ignoreres da): ingen advarsel
    expect(hasWarning(ownerBase((p) => { p.classes.B = { authority: "legacy", roles: [], min_auth_strength: "passive" }; }), /ingen aktiv rolle/)).toBe(false);
  });

  it("B-M2/B-L5: klasse D = deny/approval_only i en EIER-tenant gir en advarsel som sier ærlig hva som er unntatt (sikkerhetsbryterne er unntatt klassereglene, min_styrke gjelder frigjøring) uten å påstå at nødbryterne «virker uansett»; ikke i en ekstern tenant og ikke for legacy", () => {
    for (const authority of ["deny", "approval_only"] as const) {
      const policy = ownerBase((p) => { p.classes.D = { authority, min_auth_strength: "passive" }; });
      const lines = warnings(policy, true).filter((w) => w.includes("i en eier-tenant"));
      expect(lines, authority).toHaveLength(1);
      expect(lines[0], authority).toContain(`klasse D = ${authority}`);
      expect(lines[0], authority).toContain("Sikkerhetsbryterne (kill switch, selvgjenoppretting, direkte bremser og containment) er unntatt klassereglene");
      expect(lines[0], authority).toContain("policyens min_styrke gjelder frigjøring og gjenoppretting, ikke stramming");
      expect(lines[0], authority).not.toContain("virker uansett");
      expect(warnings(policy, false).some((w) => w.includes("i en eier-tenant")), authority).toBe(false);
    }
    expect(warnings(ownerBase((p) => { p.classes.D = { authority: "deny", min_auth_strength: "passive" }; }), true)[0]).toContain("nektes alminnelige klasse D-handlinger");
    expect(warnings(ownerBase((p) => { p.classes.D = { authority: "approval_only", min_auth_strength: "passive" }; }), true).join("\n")).toContain("må ha en v2-godkjenning for alminnelige klasse D-handlinger");
    expect(warnings(OWNER_DEFAULT_POLICY, true).some((w) => w.includes("i en eier-tenant"))).toBe(false);
  });

  it("B-L3: PC-1-utvidelsen (`extra_actions`) har en advarsel om målnøkkel og sammendrag; uten utvidelse er den borte", () => {
    expect(hasWarning(ownerBase((p) => { p.cross_entity.extra_actions = [{ tool_id: "crm", action: "share_contact" }]; }), "PC-1-utvidelsen (extra_actions)")).toBe(true);
    expect(hasWarning(OWNER_DEFAULT_POLICY, "PC-1-utvidelsen")).toBe(false);
  });

  it("dB-L3 a: «kun v2»-advarselen trigges også av en strammere `max_ttl_ms` (v1 bruker alltid `APPROVAL_MAX_TTL_MS`): grensen er nøyaktig det globale taket, og advarselen er borte for contract_min 2 og approval_only", () => {
    const needle = "gjelder KUN v2-godkjenninger";
    for (const ttl of [1_000, 30_000, APPROVAL_MAX_TTL_MS - 1]) expect(hasWarning(ownerBase((p) => { p.approval.max_ttl_ms = ttl; }), needle), String(ttl)).toBe(true);
    expect(hasWarning(ownerBase((p) => { p.approval.max_ttl_ms = APPROVAL_MAX_TTL_MS; }), needle)).toBe(false);
    expect(hasWarning(ownerBase((p) => { p.approval.max_ttl_ms = 30_000; p.approval.contract_min = 2; }), needle)).toBe(false);
    expect(hasWarning(ownerBase((p) => { p.approval.max_ttl_ms = 30_000; p.classes.D = { authority: "approval_only", min_auth_strength: "passive" }; }), needle)).toBe(false);
    expect(warnings(ownerBase((p) => { p.approval.max_ttl_ms = 30_000; })).find((w) => w.includes(needle))).toContain("en kortere maks levetid");
  });

  it("L-1: en for kort `max_ttl_ms` (kortere enn standardlevetiden til en signert v2-godkjenning) gir en advarsel for ALLE tenant-typer, med grensen eksakt `APPROVAL_V2_DEFAULT_TTL_MS`; standardverdiene gir ingen", () => {
    for (const ownerTenant of [true, false]) {
      for (const ttl of [1_000, 30_000, APPROVAL_V2_DEFAULT_TTL_MS - 1]) {
        const lines = warnings(ownerBase((p) => { p.approval.max_ttl_ms = ttl; }), ownerTenant).filter((w) => w.includes("standardlevetiden til en signert v2-godkjenning"));
        expect(lines, `${ttl} ${ownerTenant}`).toHaveLength(1);
        expect(lines[0]).toContain(`maks levetid ${ttl / 1000} s`);
        expect(lines[0]).toContain("ttl_exceeded");
        expect(lines[0]).toContain(`${APPROVAL_V2_DEFAULT_TTL_MS / 1000} s`);
      }
      for (const ttl of [APPROVAL_V2_DEFAULT_TTL_MS, 120_000, APPROVAL_MAX_TTL_MS]) expect(hasWarning(ownerBase((p) => { p.approval.max_ttl_ms = ttl; }), "standardlevetiden", ownerTenant), `${ttl} ${ownerTenant}`).toBe(false);
    }
  });

  it("L-1: i en EIER-tenant advares det når B eller C nekter den suverene eieren: `deny` og `roles` uten owner (også med andre roller); ikke med owner i listen, ikke for legacy og ikke i en ekstern tenant", () => {
    for (const cls of ["B", "C"] as const) {
      const denied = ownerBase((p) => { p.classes[cls] = { authority: "deny", roles: [], min_auth_strength: "passive" }; });
      const lines = warnings(denied, true).filter((w) => w.includes("i en eier-tenant"));
      expect(lines, cls).toHaveLength(1);
      expect(lines[0]).toContain(`klasse ${cls} = deny i en eier-tenant`);
      expect(lines[0]).toContain(`nektes alminnelige klasse ${cls}-handlinger`);
      expect(lines[0]).toContain("class_denied_by_policy");
      expect(lines[0]).toContain("Sikkerhetsbryterne (kill switch, selvgjenoppretting, direkte bremser og containment) er unntatt klassereglene");
      expect(warnings(denied, false).some((w) => w.includes("i en eier-tenant")), `${cls} ekstern`).toBe(false);
      for (const roles of [["system"], ["finance"], ["system", "support"]] as const) {
        const noOwner = ownerBase((p) => { p.classes[cls] = { authority: "roles", roles: [...roles], min_auth_strength: "passive" }; });
        const noOwnerLines = warnings(noOwner, true).filter((w) => w.includes("uten owner"));
        expect(noOwnerLines, `${cls} ${roles.join(",")}`).toHaveLength(1);
        expect(noOwnerLines[0]).toContain(`klasse ${cls} = roles [${roles.join(",")}] uten owner i en eier-tenant`);
        expect(noOwnerLines[0]).toContain("role_not_permitted");
        expect(warnings(noOwner, false).some((w) => w.includes("uten owner")), `${cls} ekstern`).toBe(false);
      }
      for (const roles of [["owner"], ["owner", "system"], ["system", "owner"]] as const) {
        expect(warnings(ownerBase((p) => { p.classes[cls] = { authority: "roles", roles: [...roles], min_auth_strength: "passive" }; }), true).some((w) => w.includes("i en eier-tenant")), `${cls} ${roles.join(",")}`).toBe(false);
      }
      expect(warnings(ownerBase((p) => { p.classes[cls] = { authority: "legacy", roles: [], min_auth_strength: "passive" }; }), true)).toEqual([]);
    }
  });

  it("L-1: en `min_auth_strength` som en svakere økt ikke oppfyller gir en advarsel per klasse (eier-tenant): `active` nekter passive økter, `signed` nekter passive og aktive; `passive` gir ingen; ikke i en ekstern tenant; teksten sier at stramming er unntatt og frigjøring ikke", () => {
    for (const cls of ["B", "C", "D"] as const) {
      const make = (need: "passive" | "active" | "signed") => ownerBase((p) => { (p.classes as Record<string, unknown>)[cls] = { ...p.classes[cls], min_auth_strength: need }; });
      expect(warnings(make("passive"), true), cls).toEqual([]);
      const active = warnings(make("active"), true).filter((w) => w.includes("krever min_styrke"));
      expect(active, cls).toHaveLength(1);
      expect(active[0]).toContain(`klasse ${cls} krever min_styrke=active: økter med styrke passive nektes (auth_strength_insufficient)`);
      expect(active[0]).toContain("Strammende sikkerhetsbrytere (kill switch på, pause, frys, tilbakekall) er unntatt; frigjøring og gjenoppretting er det ikke");
      const signed = warnings(make("signed"), true).filter((w) => w.includes("krever min_styrke"));
      expect(signed, cls).toHaveLength(1);
      expect(signed[0]).toContain(`klasse ${cls} krever min_styrke=signed: økter med styrke passive og active nektes (auth_strength_insufficient)`);
      expect(warnings(make("signed"), false).some((w) => w.includes("krever min_styrke")), `${cls} ekstern`).toBe(false);
    }
  });

  it("L-1: ORAKELET: for hver kombinasjon av regel og styrkekrav i klasse B, C og D (51 kombinasjoner) er advarslene det resolveren faktisk gjør for den suverene eieren: klasseadvarsel hvis og bare hvis `resolveAuthority` ikke sier `allow` med en signert økt, og styrkeadvarsel hvis og bare hvis en svakere økt nektes av styrken", () => {
    const strengths = ["passive", "active", "signed"] as const;
    const roleSets: Array<string[]> = [["owner"], ["system"], ["owner", "system"], ["finance"], ["support", "owner"]];
    const variants: Array<{ cls: "B" | "C" | "D"; label: string; rule: (need: (typeof strengths)[number]) => AuthorityPolicy["classes"]["B"] | AuthorityPolicy["classes"]["D"]; expectClassWarning: boolean }> = [];
    for (const cls of ["B", "C"] as const) {
      variants.push({ cls, label: "legacy", rule: (need) => ({ authority: "legacy", roles: [], min_auth_strength: need }), expectClassWarning: false });
      variants.push({ cls, label: "deny", rule: (need) => ({ authority: "deny", roles: [], min_auth_strength: need }), expectClassWarning: true });
      for (const roles of roleSets) variants.push({ cls, label: `roles ${roles.join(",")}`, rule: (need) => ({ authority: "roles", roles: [...roles], min_auth_strength: need }) as never, expectClassWarning: !roles.includes("owner") });
    }
    for (const authority of ["legacy", "deny", "approval_only"] as const) variants.push({ cls: "D", label: authority, rule: (need) => ({ authority, min_auth_strength: need }) as never, expectClassWarning: authority !== "legacy" });
    let cells = 0;
    for (const variant of variants) {
      for (const need of strengths) {
        const policy = ownerBase((p) => { (p.classes as Record<string, unknown>)[variant.cls] = variant.rule(need); });
        const label = `${variant.cls} ${variant.label} ${need}`;
        const record = { tenant_id: "t-orakel", version: 1, policy, policy_digest: authorityPolicyDigest(policy) };
        const probe = (strength: (typeof strengths)[number]) => resolveAuthority({
          tenant_id: "t-orakel", tenant_control: "owner_sovereign", sovereign: true, delegated: false, auth_strength: strength, capability_class: variant.cls, tool_id: "orakel", action: "vanlig", parameters: {},
          requester_roles: ["owner"], policy: record, policy_unreadable: false, approval_shape: "none"
        });
        // orakelet (selve resolveren) og den håndskrevne forventningen er enige
        expect(probe("signed").decision !== "allow", `${label}: orakel`).toBe(variant.expectClassWarning);
        const lines = warnings(policy, true);
        expect(lines.some((w) => w.includes("i en eier-tenant")), `${label}: klasseadvarsel`).toBe(variant.expectClassWarning);
        const weaker = (["passive", "active"] as const).filter((strength) => probe(strength).reasons.includes("auth_strength_insufficient"));
        expect(weaker, `${label}: orakel (styrke)`).toEqual(strengths.slice(0, strengths.indexOf(need)));
        expect(lines.some((w) => w.includes("krever min_styrke")), `${label}: styrkeadvarsel`).toBe(weaker.length > 0);
        if (weaker.length > 0) expect(lines.find((w) => w.includes("krever min_styrke"))).toContain(`økter med styrke ${weaker.join(" og ")} nektes`);
        // ingen advarsel for en ekstern tenant (eier-reglene gjelder kun en eier-tenant)
        expect(warnings(policy, false).some((w) => w.includes("i en eier-tenant") || w.includes("krever min_styrke")), `${label}: ekstern`).toBe(false);
        cells += 1;
      }
    }
    expect(cells).toBe(51);
  });
});

describe("H: advarslene i selve CLI-utskriften (status, dry-run og bekreftet publisering); de blokkerer aldri", () => {
  const FILE = "/policy/streng.json";

  it("dry-run og bekreftet publisering på en EIER-tenant (relasjon owner_controlled) med klasse D = deny skriver advarselen FØR «DRY-RUN»/«Utført», exit 0, og policyen lagres", async () => {
    const t = await tenant("owner_controlled");
    const strict = ownerBase((p) => { p.classes.D = { authority: "deny", min_auth_strength: "passive" }; });
    const dry = await cli(["publish", "--tenant", t, "--file", FILE, "--reason", "streng"], { files: { [FILE]: json(strict) } });
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("ADVARSEL: klasse D = deny i en eier-tenant");
    expect(dry.out.indexOf("ADVARSEL:")).toBeLessThan(dry.out.indexOf("DRY-RUN"));
    expect(await rows(t)).toHaveLength(0);
    const done = await cli(["publish", "--tenant", t, "--file", FILE, "--reason", "streng", "--confirm", t], { files: { [FILE]: json(strict) } });
    expect(done.code).toBe(0);
    expect(done.out).toContain("ADVARSEL: klasse D = deny i en eier-tenant");
    expect(done.out).toContain("Utført: versjon 1");
    expect(await rows(t)).toHaveLength(1);
    // status viser advarselen for den GJELDENDE policyen
    expect((await cli(["status", "--tenant", t])).out).toContain("ADVARSEL: klasse D = deny i en eier-tenant");
  });

  it("eierens egen konfigurerte tenant (uten organisasjonsprofil) er også en eier-tenant; en ekstern tenant med samme policy får ikke den advarselen, men v1-advarselen gjelder begge", async () => {
    const own = await tenant(null);
    const external = await tenant("external");
    const strict = ownerBase((p) => { p.classes.D = { authority: "approval_only", min_auth_strength: "passive" }; p.approval.contract_min = 2; });
    const forOwn = await cli(["publish", "--tenant", own, "--file", FILE, "--reason", "x"], { files: { [FILE]: json(strict) }, ownerTenant: own });
    expect(forOwn.out).toContain("ADVARSEL: klasse D = approval_only i en eier-tenant");
    const unprofiled = await cli(["publish", "--tenant", own, "--file", FILE, "--reason", "x"], { files: { [FILE]: json(strict) } });
    expect(unprofiled.out).not.toContain("i en eier-tenant");
    const forExternal = await cli(["publish", "--tenant", external, "--file", FILE, "--reason", "x"], { files: { [FILE]: json(strict) } });
    expect(forExternal.out).not.toContain("i en eier-tenant");
    const loose = ownerBase((p) => { p.approval.require_limit_for_amount = true; });
    expect((await cli(["publish", "--tenant", external, "--file", FILE, "--reason", "x"], { files: { [FILE]: json(loose) } })).out).toContain("gjelder KUN v2-godkjenninger");
  });

  it("seed av standardpolicyene gir ingen advarsler", async () => {
    for (const [relation, kind] of [["owner_controlled", "owner"], ["external", "external"]] as const) {
      const t = await tenant(relation);
      const r = await cli(["seed", "--tenant", t, "--kind", kind, "--reason", "oppstart"]);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("ADVARSEL");
    }
  });
});

describe("I: overlevende mutanter fra reviewene (L04, L07, L13)", () => {
  it("L04: `seed` over en ULESELIG gjeldende versjon avvises (exit 3, `har allerede en policy (versjon 2)`), og ingenting skrives; `publish` er veien videre", async () => {
    const t = await tenant("external");
    await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "oppstart", "--confirm", t]);
    await admin.query(
      "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 2, $2::jsonb, $3, 'system:test_seed', 'korrupt', 1)",
      [t, JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE), "2".repeat(64)]
    );
    const before = await rows(t);
    const refused = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "igjen", "--confirm", t]);
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("har allerede en policy (versjon 2)");
    expect(refused.err).toContain("bruk «publish»");
    expect(refused.out).not.toContain("Utført");
    expect(await rows(t)).toEqual(before);
    // også uten --confirm (dry-run) er det et avslag, ikke en «DRY-RUN» som lover noe som ikke kan skje
    const dry = await cli(["seed", "--tenant", t, "--kind", "external", "--reason", "igjen"]);
    expect(dry.code).toBe(3);
    expect(dry.out).not.toContain("DRY-RUN");
  });

  it("L07: tenant-id har ankre i begge ender (ingen etterfølgende tegn, ingen store bokstaver), 2-64 tegn", () => {
    const parse = (id: string): string => { try { parseAuthorityPolicyArgs(["status", "--tenant", id]); return "OK"; } catch (err) { return (err as Error).message; } };
    expect(parse("t-ok")).toBe("OK");
    expect(parse("ab")).toBe("OK");
    expect(parse("a".repeat(64))).toBe("OK");
    for (const bad of ["a", "a".repeat(65), "t-ok\n", "t-ok;drop", "t-okA", "t-ok æ", "t ok", " t-ok", "-t-ok", "_ab", "t-ok/..", `t-ok${String.fromCodePoint(0)}`]) {
      expect(parse(bad), JSON.stringify(bad)).toMatch(/--tenant må være/);
    }
  });
});

describe("K (fiks-runde 2, I-7): utskriften går gjennom `terminalSafe` (MC-4a); kun `template` er rå JSON", () => {
  const ESC = String.fromCharCode(0x1b);
  const RLO = String.fromCharCode(0x202e);

  it("argumenter med ESC eller retningsstyring gjentas aldri rått i en feilmelding (ukjent kommando, ukjent flagg, uventet argument): de vises som `\\u{hex}`, og exit-koden er uendret (2)", async () => {
    const cases: Array<[string[], string]> = [
      [[`slett${ESC}[2J`], "\\u{1b}"], [["status", "--tenant", "t-x", `--flagg${ESC}[31m`], "\\u{1b}"], [["status", `uventet${RLO}gnp`], "\\u{202e}"], [[`kommando${RLO}`], "\\u{202e}"]
    ];
    for (const [argv, shown] of cases) {
      const r = await cli(argv);
      expect(r.code, JSON.stringify(argv)).toBe(2);
      expect(r.err, JSON.stringify(argv)).toContain(shown);
      expect(r.err, JSON.stringify(argv)).not.toContain(ESC);
      expect(r.err, JSON.stringify(argv)).not.toContain(RLO);
    }
  });

  it("`guardedIo` pakker BEGGE kanalene: ESC, retningsstyring og usynlige tegn i en `out`- eller `err`-linje vises som `\\u{hex}` (kildene til `out` er lukkede ordforråd i dag, så vakten er forsvar i dybden og testes direkte), og vanlig tekst (æøå, kolon, parenteser) er uendret", () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = guardedIo({ out: (line) => out.push(line), err: (line) => err.push(line) });
    io.out(`a${ESC}[31mb${RLO}c`);
    io.err(`x${ESC}y${String.fromCharCode(0x200b)}z`);
    io.out("Bruk: æøå ÆØÅ (1.0): ok");
    expect(out).toEqual(["a\\u{1b}[31mb\\u{202e}c", "Bruk: æøå ÆØÅ (1.0): ok"]);
    expect(err).toEqual(["x\\u{1b}y\\u{200b}z"]);
  });

  it("vanlig utskrift er uendret av vakten (æøå, kolon, punktum), og `template` er fortsatt FLERLINJET maskinlesbar JSON (ikke escapet: newline er et styretegn som `terminalSafe` ellers ville vist som `\\u{a}`)", async () => {
    const t = await tenant("owner_controlled");
    const status = await cli(["status", "--tenant", t]);
    expect(status.code).toBe(0);
    expect(status.out).toContain("Authority-policy for");
    expect(status.out).not.toContain("\\u{");
    const template = await cli(["template", "--kind", "owner"]);
    expect(template.out.split("\n").length).toBeGreaterThan(10);
    expect(template.out).not.toContain("\\u{");
    expect(JSON.parse(template.out)).toEqual(JSON.parse(json(OWNER_DEFAULT_POLICY)));
  });
});

describe("J: policyfil og stdin (grensene i `authority-policy-io.ts`)", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-policy-io-"));
  const file = (name: string, content: string | Buffer): string => { const path = join(dir, name); writeFileSync(path, content); return path; };

  it("en vanlig fil innenfor taket leses; en katalog, en enhet, en for stor fil og en manglende fil kastes (L13: filtype og størrelse), og taket er INKLUSIVT", () => {
    expect(readPolicyFile(file("ok.json", json(OWNER_DEFAULT_POLICY)))).toBe(json(OWNER_DEFAULT_POLICY));
    expect(readPolicyFile(file("exact.json", Buffer.alloc(AUTHORITY_POLICY_MAX_BYTES, 0x20))).length).toBe(AUTHORITY_POLICY_MAX_BYTES);
    expect(() => readPolicyFile(file("big.json", Buffer.alloc(AUTHORITY_POLICY_MAX_BYTES + 1, 0x20)))).toThrow("not_a_regular_policy_file");
    const sub = join(dir, "katalog");
    mkdirSync(sub);
    expect(() => readPolicyFile(sub)).toThrow("not_a_regular_policy_file");
    expect(() => readPolicyFile("/dev/null")).toThrow("not_a_regular_policy_file");
    expect(() => readPolicyFile("/dev/zero")).toThrow("not_a_regular_policy_file");
    expect(() => readPolicyFile(join(dir, "finnes-ikke.json"))).toThrow(/ENOENT/);
  });

  it("stdin: en liten strøm leses ordrett (også tekstbiter); en strøm over taket stoppes etter første bit som passerer taket + 1 (resten leses aldri)", async () => {
    async function* chunks(parts: Array<Buffer | string>, pulled: { n: number }): AsyncGenerator<Buffer | string> { for (const part of parts) { pulled.n += 1; yield part; } }
    const small = { n: 0 };
    expect(await readPolicyStream(chunks(["{\"a\":", Buffer.from("1}"), "\n"], small))).toBe("{\"a\":1}\n");
    expect(small.n).toBe(3);
    const big = { n: 0 };
    const half = Buffer.alloc(AUTHORITY_POLICY_MAX_BYTES / 2 + 1, 0x20);
    const text = await readPolicyStream(chunks([half, half, half, half], big));
    expect(Buffer.byteLength(text)).toBe(half.length * 2);
    expect(Buffer.byteLength(text)).toBeGreaterThan(AUTHORITY_POLICY_MAX_BYTES + 1);
    expect(big.n).toBe(2);
    // grensen er «mer enn taket + 1 byte»: taket + 2 byte i første bit stopper lesingen med én gang (CLI-en avviser den som «for stor»), taket + 1 gjør det ikke
    const over = { n: 0 };
    const stopped = await readPolicyStream(chunks([Buffer.alloc(AUTHORITY_POLICY_MAX_BYTES + 2, 0x20), Buffer.from("x")], over));
    expect(stopped.length).toBe(AUTHORITY_POLICY_MAX_BYTES + 2);
    expect(over.n).toBe(1);
    const atLimit = { n: 0 };
    const continued = await readPolicyStream(chunks([Buffer.alloc(AUTHORITY_POLICY_MAX_BYTES + 1, 0x20), Buffer.from("x")], atLimit));
    expect(atLimit.n).toBe(2);
    expect(continued.length).toBe(AUTHORITY_POLICY_MAX_BYTES + 2);
  });
});

describe("L (fiks-runde 3, dB2-3): E04 - orakelet bak eier-advarslene er den SUVERENE eieren (`ownerOutcome`)", () => {
  const resolveFor = (policy: AuthorityPolicy, cls: "B" | "C" | "D", sovereign: boolean) => resolveAuthority({
    tenant_id: "t-e04", tenant_control: "owner_sovereign", sovereign, delegated: false, auth_strength: "signed", capability_class: cls, tool_id: "orakel", action: "vanlig", parameters: {},
    requester_roles: ["owner"], policy: { tenant_id: "t-e04", version: 1, policy, policy_digest: authorityPolicyDigest(policy) }, policy_unreadable: false, approval_shape: "none"
  });

  it("E04 (reviewerens overlevende mutant: `sovereign: true` -> `false` i `ownerOutcome`): klasse D = legacy med contract_min = 2 krever IKKE en v2-godkjenning av den suverene eieren (resolveren sier allow), så CLI-en advarer ikke; en ikke-suveren trenger godkjenning (kontroll), og den eksterne malen i en eier-tenant gir advarselen", () => {
    const policy = ownerBase((p) => { p.approval.contract_min = 2; });
    expect(resolveFor(policy, "D", true).decision, "den suverene eieren").toBe("allow");
    expect(resolveFor(policy, "D", false).decision, "kontroll: en ikke-suveren krever godkjenning (orakelet skiller de to)").toBe("require_approval_v2");
    expect(warnings(policy, true).filter((w) => w.includes("v2-godkjenning")), "ingen falsk alarm for den suverene eieren").toEqual([]);
    const external = JSON.parse(JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE)) as AuthorityPolicy;
    expect(resolveFor(external, "D", true).decision).toBe("require_approval_v2");
    expect(warnings(external, true).some((w) => w.includes("må ha en v2-godkjenning")), "kontroll: advarselen finnes når resolveren faktisk krever godkjenning").toBe(true);
  });

  it("orakel over contract_min x klasse D-regel (legacy/approval_only/deny, passive/signed): «må ha en v2-godkjenning» hvis og bare hvis resolveren krever en v2-godkjenning av den suverene eieren, og «nektes alminnelige klasse D» hvis og bare hvis den sier deny", () => {
    let cells = 0;
    for (const authority of ["legacy", "approval_only", "deny"] as const) for (const contractMin of [1, 2] as const) for (const strength of ["passive", "signed"] as const) {
      const policy = ownerBase((p) => { p.classes.D = { authority, min_auth_strength: strength }; p.approval.contract_min = contractMin; });
      const decision = resolveFor(policy, "D", true).decision;
      const lines = warnings(policy, true);
      const label = `D=${authority} min=${strength} contract_min=${contractMin} -> ${decision}`;
      expect(lines.some((w) => w.startsWith("ADVARSEL: klasse D = ") && w.includes("må ha en v2-godkjenning")), label).toBe(decision === "require_approval_v2");
      expect(lines.some((w) => w.startsWith("ADVARSEL: klasse D ") && w.includes("nektes alminnelige klasse D")), label).toBe(decision === "deny");
      cells += 1;
    }
    expect(cells).toBe(12);
  });
});
