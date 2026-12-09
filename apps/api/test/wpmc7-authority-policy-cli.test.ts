import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHORITY_AUDIT_TYPES, AUTHORITY_POLICY_MAX_BYTES, EXTERNAL_TENANT_POLICY_TEMPLATE, OWNER_DEFAULT_POLICY, authorityPolicyDigest, parseAuthorityPolicy, type AuthorityPolicy } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { AuthorityPolicyUsageError, describePolicy, diffPolicies, parseAuthorityPolicyArgs, runAuthorityPolicyCli } from "../src/authority-policy-cli.ts";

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
async function cli(argv: string[], over: { files?: Record<string, string>; stdin?: string; mode?: "off" | "observe" | "enforce"; owner?: string } = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAuthorityPolicyCli(argv, {
    owner: { owner_person_id: over.owner ?? OWNER, owner_tenant_id: "t-eier" }, pool: admin, io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    authorityV2Mode: over.mode ?? "enforce",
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

  it("med AV-flagget står det en tydelig merknad om at policyen ikke håndheves; med observe/enforce står modusen", async () => {
    const t = await tenant("external");
    expect((await cli(["status", "--tenant", t], { mode: "off" })).out).toContain("JARVIS_MC_AUTHORITY_V2 er AV");
    expect((await cli(["status", "--tenant", t], { mode: "enforce" })).out).toContain("håndheving: enforce");
    expect((await cli(["status", "--tenant", t], { mode: "enforce" })).out).not.toContain("er AV");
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
