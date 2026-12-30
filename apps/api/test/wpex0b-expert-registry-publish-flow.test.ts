import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OWNER_DEFAULT_POLICY, authorityPolicyDigest, signApprovalV2, type AuthorityPolicy, type SignedApprovalV2 } from "@jarvis/contracts";
import { canonicalizeManifest, publicKeyFingerprint } from "@jarvis/self-modification";
import { runExpertRegistryCli, type ExpertRegistryContext, type ExpertRegistryPorts, type SigningRequest } from "../src/expert-registry-cli.ts";
import { openNewFile, readRegularFile, readStreamCapped } from "../src/expert-registry-io.ts";
import { expertRegistryPorts } from "../src/expert-registry-wiring.ts";
import { candidate, type Candidate, type DossierOptions } from "../../../modules/expert-registry/test/support/evidence.ts";
import { seedTenants } from "../../../modules/expert-registry/test/support/db.ts";
import { companyScope, privateScope, type DraftOptions } from "../../../modules/expert-registry/test/support/fixtures.ts";
import { P_A, T_A, T_B, startHarness, type Harness } from "../../../modules/expert-registry/test/support/harness.ts";
import { asApp, insertApproval, sha256 } from "../../../modules/expert-registry/test/support/seed.ts";

/**
 * WP-EX0b del b: FLYT- OG KOBLINGSTESTENE for publiseringsveien. Alt går gjennom den ekte eier-CLI-en (`runExpertRegistryCli`), de ekte portene (`expert-registry-wiring.ts`: konstitusjonen verifisert med `loadConstitution`, modellkatalogen og MC-7s EGNE
 * autoritetsdeler med `AuthorityV2Gate` mot Postgres) og ekte embedded Postgres med ALLE migrasjoner, som runtime-rollen (`jarvis_app`: RLS, GRANT og triggerne gjelder). KUN to ting byttes ut mot testmateriale: konstitusjonskatalogen (en kopi av det
 * innsjekkede manifestet, signert med en kastbar nøkkel) og enheten som signerer (generert i minnet). Testen rører aldri `config/evolution/` og forutsetter ikke at det innsjekkede manifestet er usignert. Ingen personnavn, ingen faste nøkler.
 * Flytnavn: `ex.registry.publish`, `ex.registry.publish_denied`, `ex.registry.publish_professional`, `ex.registry.route_recall`, `ex.registry.publish_backstop`.
 */
const REPO_CONFIG = fileURLToPath(new URL("../../../config/evolution/", import.meta.url));
const DEVICE_A = "dev-owner-a";
const DEVICE_B = "dev-owner-b";
const realClock = { now: (): Date => new Date() };

let h: Harness;
let work: string;
let signedDir: string;
let pin: string;
let keyA: KeyObject;
let keyB: KeyObject;
const logs: Array<Record<string, unknown>> = [];

/** En test-signert kopi av det innsjekkede manifestet (fast versjon 2) med kastbar nøkkel; `pin` er fingeravtrykket miljøet festet. */
function signConstitution(dir: string): string {
  const manifest = JSON.stringify({ ...(JSON.parse(readFileSync(join(REPO_CONFIG, "constitution.v1.json"), "utf8")) as Record<string, unknown>), version: 2 });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(join(dir, "constitution.v1.json"), manifest);
  writeFileSync(join(dir, "constitution.pub.pem"), publicKey.export({ type: "spki", format: "pem" }).toString());
  writeFileSync(join(dir, "constitution.v1.sig"), sign(null, Buffer.from(canonicalizeManifest(JSON.parse(manifest)), "utf8"), privateKey).toString("base64"));
  return publicKeyFingerprint(publicKey);
}

async function seedApprover(tenant: string, device: string): Promise<KeyObject> {
  const pair = generateKeyPairSync("ed25519");
  await h.db.adminPool.query("UPDATE person_tenants SET org_roles = ARRAY['owner']::text[], status = 'active' WHERE person_id = $1 AND tenant_id = $2", [P_A, tenant]);
  await h.db.adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'iphone', 'trusted_provisioning')", [
    device, tenant, P_A, pair.publicKey.export({ type: "spki", format: "pem" }).toString()
  ]);
  return pair.privateKey;
}

async function publishPolicy(tenant: string, policy: AuthorityPolicy): Promise<number> {
  const latest = Number((await h.db.adminPool.query<{ v: number }>("SELECT COALESCE(max(version), 0) AS v FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0]?.v);
  await h.db.adminPool.query("INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, 'system:test_seed', 'test publish', $5)", [
    tenant, latest + 1, JSON.stringify(policy), authorityPolicyDigest(policy), latest === 0 ? null : latest
  ]);
  return latest + 1;
}

beforeAll(async () => {
  h = await startHarness("ex0b-publish-flow");
  // eieren er medlem av begge tenantene (slik eieren opererer sine tenanter i drift); tenant B får ingen policy til egen test
  await seedTenants(h.db.adminPool, [{ tenant_id: T_B, person_id: P_A }]);
  keyA = await seedApprover(T_A, DEVICE_A);
  keyB = await seedApprover(T_B, DEVICE_B);
  await publishPolicy(T_A, OWNER_DEFAULT_POLICY);
  work = mkdtempSync(join(tmpdir(), "wpex0b-publish-"));
  signedDir = mkdtempSync(join(work, "constitution-"));
  pin = signConstitution(signedDir);
}, 240_000);

afterAll(async () => {
  if (work !== undefined) rmSync(work, { recursive: true, force: true });
  await h?.stop();
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Hjelpere
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

interface Run {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
  readonly raw: string[];
  readonly text: string;
  readonly errText: string;
}

interface CliOptions {
  readonly stdin?: string;
  /** `false`: portene leser repoets egen `config/evolution/` i stedet for den test-signerte kopien. */
  readonly signed?: boolean;
  /** Ekstra miljø (flagget er på og den festede nøkkelen satt med mindre noe annet oppgis). */
  readonly env?: Record<string, string | undefined>;
}

const environment = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({ JARVIS_EXPERTISE: "true", JARVIS_CONSTITUTION_PUBKEY_SHA256: pin, ...over });

function portsFor(env: Record<string, string | undefined>, signed: boolean): ExpertRegistryPorts {
  return expertRegistryPorts({ pool: h.db.appPool, env, owner_person_id: P_A, clock: realClock, log: (line) => logs.push(line), ...(signed ? { constitution_dir: signedDir } : {}) });
}

async function cli(argv: readonly string[], options: CliOptions = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const raw: string[] = [];
  const env = environment(options.env);
  const ctx: ExpertRegistryContext = {
    owner: { owner_person_id: P_A },
    pool: h.db.appPool,
    env,
    clock: realClock,
    ports: portsFor(env, options.signed !== false),
    io: { out: (line) => out.push(line), err: (line) => err.push(line), raw: (text) => raw.push(text) },
    readFile: readRegularFile,
    readStdin: (maxBytes) => readStreamCapped(Readable.from([options.stdin ?? ""]), maxBytes),
    openNewFile
  };
  const code = await runExpertRegistryCli(argv, ctx);
  return { code, out, err, raw, text: [...out, ...err].join("\n"), errText: err.join("\n") };
}

/** En pakke registrert og evaluert gjennom CLI-en (import, så eval-register). */
async function evaluated(tenant: string, risk: "low" | "medium" | "high", draft: DraftOptions & { expert_id: string }, dossier: DossierOptions = {}): Promise<Candidate> {
  const c = candidate(risk, { variant: draft.expert_id, scope: companyScope(tenant), ...draft }, { now: realClock.now(), ...dossier });
  const imported = await cli(["import", "--tenant", tenant, "--stdin", "--confirm", tenant], { stdin: JSON.stringify(c.draft) });
  expect(imported.code, imported.text).toBe(0);
  expect(imported.text).toContain(c.version_id);
  const registered = await cli(["eval-register", "--tenant", tenant, "--version", c.version_id, "--stdin", "--confirm", tenant], { stdin: JSON.stringify(c.submission) });
  expect(registered.code, registered.text).toBe(0);
  expect(registered.text).toContain("Utført: dossieret er registrert");
  return c;
}

/** `request-publish` gjennom CLI-en: forespørselen enheten skal signere (kun den går til stdout). */
async function requestFor(version: string, tenant: string = T_A): Promise<SigningRequest> {
  const run = await cli(["request-publish", "--tenant", tenant, "--version", version, "--stdout"]);
  expect(run.code, run.text).toBe(0);
  return JSON.parse(run.raw.join("")) as SigningRequest;
}

interface SignOverrides {
  readonly nonce?: string;
  readonly device?: string;
  readonly key?: KeyObject;
  readonly tenant_id?: string;
}

/** Enheten signerer NØYAKTIG det forespørselen ba om (parametrene, tenant, person og policyversjon). */
function signRequest(request: SigningRequest, over: SignOverrides = {}): SignedApprovalV2 {
  return signApprovalV2(over.key ?? keyA, {
    tool_id: request.tool_id,
    action: request.action,
    parameters: request.parameters,
    tenant_id: over.tenant_id ?? request.tenant_id,
    person_id: request.person_id,
    approver_person_id: P_A,
    approving_device_id: over.device ?? DEVICE_A,
    policy_version: request.policy_version,
    nonce: over.nonce ?? `nonce-${randomUUID()}`,
    ttl_ms: 240_000
  });
}

const writeApproval = (approval: unknown): string => {
  const path = join(work, `approval-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(approval));
  return path;
};

const publish = (version: string, approval: unknown, options: CliOptions & { tenant?: string; confirm?: boolean } = {}): Promise<Run> => {
  const tenant = options.tenant ?? T_A;
  return cli(["publish", "--tenant", tenant, "--version", version, "--approval-file", writeApproval(approval), ...(options.confirm === false ? [] : ["--confirm", tenant])], options);
};

async function publishOk(version: string): Promise<{ approval: SignedApprovalV2; run: Run }> {
  const approval = signRequest(await requestFor(version));
  const run = await publish(version, approval);
  expect(run.code, run.text).toBe(0);
  return { approval, run };
}

const approvalRows = async (nonce: string): Promise<number> => Number((await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM approvals WHERE nonce = $1", [nonce])).rows[0]?.n);
const publishedRows = async (version: string): Promise<Array<Record<string, unknown>>> =>
  (await h.db.adminPool.query("SELECT * FROM expert_version_transitions WHERE version_id = $1 AND kind = 'published'", [version])).rows;
const audits = async (type: string, version: string): Promise<Array<{ decision: string; reason: string | null; capability_class: string; payload: Record<string, unknown> }>> =>
  (await h.db.adminPool.query("SELECT decision, reason, capability_class, payload FROM audit_events WHERE type = $1 AND payload->>'version_id' = $2 ORDER BY audit_id", [type, version])).rows;

/** Versjonene `route` valgte (kun linjene mellom «valgt:» og «avvist:»). */
function selected(run: Run): string[] {
  const start = run.out.findIndex((l) => l.startsWith("  valgt:"));
  const end = run.out.findIndex((l) => l.startsWith("  avvist:"));
  expect(start, run.text).toBeGreaterThanOrEqual(0);
  return run.out.slice(start + 1, end).map((l) => /(exv1_[a-f0-9]{64})/.exec(l)?.[1] ?? "").filter((v) => v !== "");
}

const route = (domain: string, risk: "low" | "medium" | "high", extra: readonly string[] = [], tenant: string = T_A): Promise<Run> =>
  cli(["route", "--tenant", tenant, "--risk-class", risk, "--domain", domain, ...extra]);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.publish
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.publish: forespørsel, signatur, publisering og ruting gjennom den ekte CLI-en", () => {
  let c: Candidate;

  it("request-publish gir nøyaktig bindingen (verktøy, handling, tenant, person, policyversjon, parametre med dossier- og konstitusjonsavtrykk) og skriver ingenting", async () => {
    c = await evaluated(T_A, "low", { expert_id: "flow-publish", domain: "saas_pricing" });
    const before = await h.db.adminPool.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [T_A]);
    const request = await requestFor(c.version_id);
    expect(request).toMatchObject({
      contract_version: 2, tool_id: "expertise", action: "publish_version", tenant_id: T_A, person_id: P_A, policy_version: 1, amount: null, currency: null, target: null, distinct_device_required: false
    });
    expect(Object.keys(request.parameters).sort()).toEqual(["constitution_digest", "constitution_version", "dossier_digest", "expert_id", "tenant_id", "target_scope", "version_id"].sort());
    expect(request.parameters).toMatchObject({ tenant_id: T_A, expert_id: "flow-publish", version_id: c.version_id, target_scope: "company", constitution_version: 2 });
    // signaturen over forespørselens parametre gir nøyaktig forespørselens avtrykk: enheten signerer det CLI-en viste
    const approval = signRequest(request);
    expect(approval.request_digest).toBe(request.request_digest);
    expect(approval.parameters_hash).toBe(request.parameters_hash);
    const after = await h.db.adminPool.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [T_A]);
    expect(after.rows).toEqual(before.rows);
    // --out skriver samme forespørsel til en NY fil, og aldri over en eksisterende
    const out = join(work, "request.json");
    const toFile = await cli(["request-publish", "--tenant", T_A, "--version", c.version_id, "--out", out]);
    expect(toFile.code, toFile.text).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ request_digest: request.request_digest });
    expect((await cli(["request-publish", "--tenant", T_A, "--version", c.version_id, "--out", out])).code).toBe(2);
  });

  it("med repoets EGEN konstitusjon nektes publisering (constitution_not_verified): ingen godkjenning forbrukes og ingenting publiseres", async () => {
    const approval = signRequest(await requestFor(c.version_id));
    logs.length = 0;
    const run = await publish(c.version_id, approval, { signed: false });
    expect(run.code, run.text).toBe(3);
    expect(run.errText).toContain("avvist: constitution_not_verified");
    // usignert i dag; etter eierens signering er det nøkkelen (testens festede fingeravtrykk) som ikke stemmer. Begge er nekt.
    const reason = existsSync(join(REPO_CONFIG, "constitution.v1.sig")) ? "constitution_key_mismatch" : "constitution_unsigned";
    expect(logs).toContainEqual({ msg: "expert_registry_constitution_not_verified", code: reason });
    expect(await approvalRows(approval.nonce)).toBe(0);
    expect(await publishedRows(c.version_id)).toEqual([]);
    // også forespørselen nektes: det finnes ingenting å signere uten verifisert konstitusjon
    const request = await cli(["request-publish", "--tenant", T_A, "--version", c.version_id, "--stdout"], { signed: false });
    expect(request.code).toBe(3);
    expect(request.raw).toEqual([]);
    expect((await audits("expertise.publish_denied", c.version_id)).map((a) => a.reason)).toContain("constitution_not_verified");
  });

  it("uten --confirm er publiseringen en dry-run: reglene kjøres, men godkjenningen forbrukes ikke og ingenting skrives (heller ingen nektrad)", async () => {
    const approval = signRequest(await requestFor(c.version_id));
    const run = await publish(c.version_id, approval, { confirm: false });
    expect(run.code, run.text).toBe(0);
    expect(run.text).toContain("(DRY-RUN)");
    expect(run.text).toContain("godkjenningen er IKKE kontrollert eller forbrukt");
    expect(await approvalRows(approval.nonce)).toBe(0);
    expect(await publishedRows(c.version_id)).toEqual([]);
  });

  it("med test-signert konstitusjon + publisert policy + enhet + signert v2 publiseres versjonen; overgangsraden bærer beviset, og route velger den", async () => {
    expect(selected(await route("saas_pricing", "low"))).not.toContain(c.version_id);
    const { approval, run } = await publishOk(c.version_id);
    expect(run.text).toContain("Utført: versjonen er publisert");
    const [row] = await publishedRows(c.version_id);
    expect(row).toMatchObject({ approval_nonce: approval.nonce, request_digest: approval.request_digest, approver_device_id: DEVICE_A, policy_version: 1, target_scope: "company", actor_ref: `user:${P_A}`, source: "cli" });
    expect(await approvalRows(approval.nonce)).toBe(1);
    const stored = (await h.db.adminPool.query("SELECT contract_version, tool_id, action, request_digest, approver_person_id FROM approvals WHERE nonce = $1", [approval.nonce])).rows[0];
    expect(stored).toMatchObject({ contract_version: 2, tool_id: "expertise", action: "publish_version", request_digest: approval.request_digest, approver_person_id: P_A });
    const [published] = await audits("expertise.version_published", c.version_id);
    expect(published).toMatchObject({ decision: "allow", capability_class: "D", payload: { subject: { expert_id: "flow-publish" }, target_scope: "company", approver_device_id: DEVICE_A, policy_version: 1 } });
    expect((published!.payload as { anchor: Record<string, unknown> }).anchor["seq"]).toBe(Number(row!["seq"]));
    expect(selected(await route("saas_pricing", "low"))).toContain(c.version_id);
    const show = await cli(["show", "--tenant", T_A, "--version", c.version_id]);
    expect(show.text).toContain("published");
  });

  it("samme godkjenning en gang til er en gjenbrukt engangs-ID (nonce_already_used), og samme engangs-ID signert for en annen versjon forbrukes aldri to ganger", async () => {
    const other = await evaluated(T_A, "low", { expert_id: "flow-replay", domain: "operations" });
    const approval = signRequest(await requestFor(other.version_id));
    expect((await publish(other.version_id, approval)).code).toBe(0);
    const again = await publish(other.version_id, approval);
    expect(again.code).toBe(3);
    expect(again.errText).toContain("avvist: authority_denied:nonce_already_used");
    expect(await publishedRows(other.version_id)).toHaveLength(1);
    // en NY, gyldig signatur med den brukte engangs-ID-en for en annen versjon: MC-7s forbruk nekter
    const third = await evaluated(T_A, "low", { expert_id: "flow-replay-2", domain: "operations" });
    const reused = signRequest(await requestFor(third.version_id), { nonce: approval.nonce });
    const run = await publish(third.version_id, reused);
    expect(run.code).toBe(3);
    expect(run.errText).toContain("avvist: authority_denied:nonce_already_used");
    expect(await publishedRows(third.version_id)).toEqual([]);
    expect(await approvalRows(approval.nonce)).toBe(1);
    // en allerede publisert versjon brenner ikke en ny godkjenning
    const fresh = signRequest(await requestFor(third.version_id));
    const published = await publish(other.version_id, fresh);
    expect(published.errText).toContain("avvist: already_published");
    expect(await approvalRows(fresh.nonce)).toBe(0);
  });

  it("en privat pakke (memory space personal) publiseres og velges for eieren, men ikke for en annen person", async () => {
    const mine = await evaluated(T_A, "low", { expert_id: "flow-private", domain: "sales", scope: privateScope(P_A, T_A) });
    await publishOk(mine.version_id);
    const [row] = await publishedRows(mine.version_id);
    expect(row).toMatchObject({ target_scope: "private" });
    expect(row?.["memory_space_id"]).toBeDefined();
    expect(selected(await route("sales", "low"))).toContain(mine.version_id);
    expect(selected(await route("sales", "low", ["--person", "person-other"]))).not.toContain(mine.version_id);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.publish_denied
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.publish_denied: godkjenningen må gjelde NØYAKTIG denne publiseringen; nekt forbruker ingenting og revideres", () => {
  let a: Candidate;
  let b: Candidate;

  beforeAll(async () => {
    a = await evaluated(T_A, "low", { expert_id: "flow-deny-a", domain: "growth" });
    b = await evaluated(T_A, "low", { expert_id: "flow-deny-b", domain: "growth" });
  }, 120_000);

  const denied = async (version: string, approval: unknown, expected: RegExp, options: Parameters<typeof publish>[2] = {}): Promise<void> => {
    const nonce = (approval as { nonce?: string }).nonce;
    const run = await publish(version, approval, options);
    expect(run.code, run.text).toBe(3);
    expect(run.errText).toMatch(expected);
    if (nonce !== undefined) expect(await approvalRows(nonce)).toBe(0);
    expect(await publishedRows(version)).toEqual([]);
  };

  it("en godkjenning signert for en ANNEN versjon", async () => {
    await denied(b.version_id, signRequest(await requestFor(a.version_id)), /avvist: authority_denied:parameters_mismatch/);
  });

  it("en godkjenning fra en ANNEN tenant (enheten finnes ikke i denne tenanten) og en som påstår en annen tenant", async () => {
    const request = await requestFor(a.version_id);
    await denied(a.version_id, signRequest(request, { tenant_id: T_B, device: DEVICE_B, key: keyB }), /avvist: authority_denied:unknown_device/);
    await denied(a.version_id, signRequest(request, { tenant_id: T_B }), /avvist: authority_denied:tenant_mismatch/);
  });

  it("en godkjenning bundet til et annet dossier-avtrykk: et nytt dossier etter signeringen gjør den gamle ubrukelig", async () => {
    const approval = signRequest(await requestFor(a.version_id));
    // en ny, like gyldig evidens (annen fagperson i holdout-attesten) gir et annet avtrykk
    const changed = candidate("low", { expert_id: "flow-deny-a", variant: "flow-deny-a", scope: companyScope(T_A), domain: "growth" }, { now: realClock.now(), author_refs: ["user:person-a", "professional:writer-2"] });
    expect(changed.version_id).toBe(a.version_id);
    const again = await cli(["eval-register", "--tenant", T_A, "--version", a.version_id, "--stdin", "--confirm", T_A], { stdin: JSON.stringify(changed.submission) });
    expect(again.code, again.text).toBe(0);
    expect(again.text).toContain("Utført: dossieret er registrert");
    await denied(a.version_id, approval, /avvist: authority_denied:parameters_mismatch/);
    // forespørselen på nytt bærer det nye avtrykket
    const fresh = await requestFor(a.version_id);
    expect(fresh.request_digest).not.toBe(approval.request_digest);
  });

  it("søppel, feil nøkkel, ukjent enhet og en manipulert signatur", async () => {
    const request = await requestFor(a.version_id);
    await denied(a.version_id, {}, /avvist: authority_denied:/);
    await denied(a.version_id, signRequest(request, { key: keyB }), /avvist: authority_denied:invalid_signature/);
    await denied(a.version_id, signRequest(request, { device: "dev-unknown" }), /avvist: authority_denied:unknown_device/);
    const tampered = { ...signRequest(request), request_digest: "0".repeat(64) };
    await denied(a.version_id, tampered, /avvist: authority_denied:/);
    const audit = await audits("expertise.publish_denied", a.version_id);
    expect(audit.at(-1)).toMatchObject({ decision: "deny", reason: "authority_denied", capability_class: "D" });
    // ingen godkjenningstekst i revisjonen
    expect(JSON.stringify(audit)).not.toContain(tampered.signature);
  });

  it("en policyversjon publisert etter signeringen gjør godkjenningen ugyldig", async () => {
    const approval = signRequest(await requestFor(a.version_id));
    const next = await publishPolicy(T_A, OWNER_DEFAULT_POLICY);
    await denied(a.version_id, approval, /avvist: authority_denied:policy_version/);
    expect((await requestFor(a.version_id)).policy_version).toBe(next);
  });

  it("JARVIS_MC_AUTHORITY_V2 av eller på endrer ingenting: publisering krever alltid en gyldig signert godkjenning", async () => {
    for (const mode of ["off", "observe", "enforce", "nonsense"]) {
      await denied(b.version_id, {}, /avvist: authority_denied:/, { env: { JARVIS_MC_AUTHORITY_V2: mode } });
    }
  });

  it("uten PUBLISERT policy, og med en policy som nekter klasse D, nektes publiseringen (også forespørselen)", async () => {
    const other = await evaluated(T_B, "low", { expert_id: "flow-nopolicy", domain: "growth" });
    const none = await cli(["request-publish", "--tenant", T_B, "--version", other.version_id, "--stdout"]);
    expect(none.code, none.text).toBe(3);
    expect(none.errText).toContain("avvist: authority_denied:authority_policy_missing");
    expect(none.raw).toEqual([]);
    const forged = signApprovalV2(keyB, {
      tool_id: "expertise", action: "publish_version", parameters: {}, tenant_id: T_B, person_id: P_A, approver_person_id: P_A, approving_device_id: DEVICE_B, policy_version: 0, nonce: `nonce-${randomUUID()}`
    });
    await denied(other.version_id, forged, /avvist: authority_denied:authority_policy_missing/, { tenant: T_B });
    const denyD = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as AuthorityPolicy;
    (denyD.classes.D as { authority: string }).authority = "deny";
    await publishPolicy(T_B, denyD);
    const refused = await cli(["request-publish", "--tenant", T_B, "--version", other.version_id, "--stdout"]);
    expect(refused.errText).toContain("avvist: authority_denied:authority_policy_denies");
    await denied(other.version_id, forged, /avvist: authority_denied:authority_policy_denies/, { tenant: T_B });
  });

  it("policyens styrkekrav for klasse D: «signed» nekter forespørsel og publisering (ingenting forbrukt); «active» (CLI-ens styrke) tillater", async () => {
    const c = await evaluated(T_A, "low", { expert_id: "flow-strength", domain: "growth" });
    const requiring = (min: "signed" | "active"): AuthorityPolicy => {
      const policy = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as AuthorityPolicy;
      (policy.classes.D as { min_auth_strength: string }).min_auth_strength = min;
      return policy;
    };
    const approval = signRequest(await requestFor(c.version_id));
    try {
      await publishPolicy(T_A, requiring("signed"));
      const refused = await cli(["request-publish", "--tenant", T_A, "--version", c.version_id, "--stdout"]);
      expect(refused.code, refused.text).toBe(3);
      expect(refused.errText).toContain("avvist: authority_denied:auth_strength_insufficient");
      expect(refused.raw).toEqual([]);
      await denied(c.version_id, approval, /avvist: authority_denied:auth_strength_insufficient/);
      await publishPolicy(T_A, requiring("active"));
      await publishOk(c.version_id);
      expect(await publishedRows(c.version_id)).toHaveLength(1);
    } finally {
      await publishPolicy(T_A, OWNER_DEFAULT_POLICY);
    }
  });

  it("en ugyldig JARVIS_MODEL_CATALOG stopper eval-registreringen (ingen stille standard); en modell utenfor katalogen gir model_unregistered", async () => {
    const c = candidate("low", { expert_id: "flow-models", variant: "flow-models", scope: companyScope(T_A), domain: "growth" }, { now: realClock.now() });
    expect((await cli(["import", "--tenant", T_A, "--stdin", "--confirm", T_A], { stdin: JSON.stringify(c.draft) })).code).toBe(0);
    const argv = ["eval-register", "--tenant", T_A, "--version", c.version_id, "--stdin", "--confirm", T_A];
    const broken = await cli(argv, { stdin: JSON.stringify(c.submission), env: { JARVIS_MODEL_CATALOG: "ikke json" } });
    expect(broken.code).toBe(3);
    expect(broken.errText).toContain("InvalidModelCatalogError");
    expect(broken.text).not.toContain("ikke json");
    const other = await cli(argv, { stdin: JSON.stringify(c.submission), env: { JARVIS_MODEL_CATALOG: JSON.stringify([{ provider: "example", model: "m", tier: "fast", cost_class: 1 }]) } });
    expect(other.code).toBe(3);
    expect(other.errText).toContain("avvist: model_unregistered:grader");
    const evalRows = async (): Promise<number> => Number((await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM expert_evals WHERE version_id = $1", [c.version_id])).rows[0]?.n);
    expect(await evalRows()).toBe(0);
    // uten --confirm er registreringen en dry-run: alle kontrollene kjøres, ingenting skrives
    const dry = await cli(["eval-register", "--tenant", T_A, "--version", c.version_id, "--stdin"], { stdin: JSON.stringify(c.submission) });
    expect(dry.code, dry.text).toBe(0);
    expect(dry.text).toContain("DRY-RUN: ingenting er skrevet");
    expect(await evalRows()).toBe(0);
    expect((await cli(argv, { stdin: JSON.stringify(c.submission) })).code).toBe(0);
    expect(await evalRows()).toBe(1);
  });

  it("en engangs-ID som alt er forbrukt av en annen forespørsel avvises VED FORBRUKET (skrivingen nås aldri)", async () => {
    const spent = await evaluated(T_A, "low", { expert_id: "flow-consumed", domain: "growth" });
    const approval = signRequest(await requestFor(spent.version_id));
    await insertApproval(h.db.adminPool, T_A, { nonce: approval.nonce, request_digest: "f".repeat(64) });
    const run = await publish(spent.version_id, approval);
    expect(run.code, run.text).toBe(3);
    expect(run.errText).toContain("avvist: authority_denied:nonce_already_used");
    expect(await publishedRows(spent.version_id)).toEqual([]);
    expect(await approvalRows(approval.nonce)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.publish_professional
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.publish_professional: høy risiko i jus, skatt og medisin, og ferskhet før høyrisikoruting", () => {
  const JURISDICTION = ["--jurisdiction", "NO"] as const;

  it("høy risiko i skatt MED fagperson publiseres, men rutes først etter `record-check verified`; `failed` stopper den igjen", async () => {
    const c = await evaluated(T_A, "high", { expert_id: "flow-tax", domain: "tax", jurisdictions: ["NO"] });
    await publishOk(c.version_id);
    const before = await route("tax", "high", JURISDICTION);
    expect(selected(before)).not.toContain(c.version_id);
    expect(before.text).toContain("freshness_blocked");
    const dry = await cli(["record-check", "--tenant", T_A, "--version", c.version_id, "--outcome", "verified"]);
    expect(dry.text).toContain("DRY-RUN: ingenting er skrevet");
    expect(selected(await route("tax", "high", JURISDICTION))).not.toContain(c.version_id);
    const checked = await cli(["record-check", "--tenant", T_A, "--version", c.version_id, "--outcome", "verified", "--confirm", T_A]);
    expect(checked.code, checked.text).toBe(0);
    expect(checked.text).toContain("Utført: kontrollen er registrert");
    expect(selected(await route("tax", "high", JURISDICTION))).toContain(c.version_id);
    // uten jurisdiksjon nekter ruteren høyrisikooppgaven
    expect((await route("tax", "high")).text).toContain("oppgaven nektes: high_risk_requires_jurisdiction");
    expect((await cli(["record-check", "--tenant", T_A, "--version", c.version_id, "--outcome", "failed", "--confirm", T_A])).code).toBe(0);
    expect(selected(await route("tax", "high", JURISDICTION))).not.toContain(c.version_id);
  });

  it("jus, skatt og medisin erklært under high: ingen fagperson kreves, men forespørselen varsler tydelig at klassen er forfatter-erklært", async () => {
    const c = await evaluated(T_A, "low", { expert_id: "flow-tax-low", domain: "tax" });
    const request = await cli(["request-publish", "--tenant", T_A, "--version", c.version_id, "--stdout"]);
    expect(request.code, request.text).toBe(0);
    expect(request.errText).toContain("DOMENEFAMILIE: tax   RISIKOKLASSE: low (erklært av pakkens forfatter");
    expect(request.errText).toContain("ADVARSEL: fagpersonkravet gjelder kun risikoklasse high. Familien er tax, men pakken er erklært low");
  });

  it("høy risiko i jus med reviewer_kind = human gir professional_review_required: ingenting å signere, ingenting forbrukt", async () => {
    const c = await evaluated(T_A, "high", { expert_id: "flow-law", domain: "contract_law", jurisdictions: ["NO"] }, { reviewer_kind: "human" });
    const request = await cli(["request-publish", "--tenant", T_A, "--version", c.version_id, "--stdout"]);
    expect(request.code).toBe(3);
    expect(request.errText).toContain("avvist: professional_review_required:initial");
    expect(request.raw).toEqual([]);
    const approval = signApprovalV2(keyA, {
      tool_id: "expertise", action: "publish_version", parameters: {}, tenant_id: T_A, person_id: P_A, approver_person_id: P_A, approving_device_id: DEVICE_A, policy_version: 1, nonce: `nonce-${randomUUID()}`
    });
    const run = await publish(c.version_id, approval);
    expect(run.errText).toContain("avvist: professional_review_required:initial");
    expect(await approvalRows(approval.nonce)).toBe(0);
    expect(await publishedRows(c.version_id)).toEqual([]);
    expect((await audits("expertise.publish_denied", c.version_id)).at(-1)).toMatchObject({ reason: "professional_review_required" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.route_recall
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.route_recall: tilbakekalling avviser og faller aldri tilbake", () => {
  it("kun den NYESTE publiserte versjonen rutes; tilbakekalles den, er det ingen reserve, og den kan aldri publiseres igjen", async () => {
    const v1 = await evaluated(T_A, "low", { expert_id: "flow-recall", domain: "marketing" });
    await publishOk(v1.version_id);
    const v2 = await evaluated(T_A, "low", { expert_id: "flow-recall", domain: "marketing", variant: "newer", previous_version_id: v1.version_id });
    await publishOk(v2.version_id);
    expect(selected(await route("marketing", "low"))).toEqual([v2.version_id]);
    const dry = await cli(["recall", "--tenant", T_A, "--version", v2.version_id, "--reason", "factual_defect"]);
    expect(dry.code, dry.text).toBe(0);
    expect(dry.text).toContain("Tilbakekalling kan ikke angres");
    expect(selected(await route("marketing", "low"))).toEqual([v2.version_id]);
    const recalled = await cli(["recall", "--tenant", T_A, "--version", v2.version_id, "--reason", "factual_defect", "--confirm", T_A]);
    expect(recalled.code, recalled.text).toBe(0);
    expect(recalled.text).toContain("Utført: versjonen er tilbakekalt for godt");
    const after = await route("marketing", "low");
    expect(selected(after)).toEqual([]);
    expect(after.text).toContain("recalled");
    expect(after.text).toContain(v2.version_id);
    expect((await cli(["recall", "--tenant", T_A, "--version", v2.version_id, "--reason", "factual_defect", "--confirm", T_A])).text).toContain("Allerede tilbakekalt");
    const again = await cli(["request-publish", "--tenant", T_A, "--version", v2.version_id, "--stdout"]);
    expect(again.errText).toContain("avvist: version_recalled");
  });

  it("en ELDRE versjon etter en tilbakekalt nyere: forespørsel og dry-run varsler tydelig, og publiseringsrevisjonen merker det", async () => {
    const v1 = await evaluated(T_A, "low", { expert_id: "flow-older", domain: "ads" });
    const v2 = await evaluated(T_A, "low", { expert_id: "flow-older", domain: "ads", variant: "newer", previous_version_id: v1.version_id });
    await publishOk(v2.version_id);
    expect((await cli(["recall", "--tenant", T_A, "--version", v2.version_id, "--reason", "factual_defect", "--confirm", T_A])).code).toBe(0);
    const request = await cli(["request-publish", "--tenant", T_A, "--version", v1.version_id, "--stdout"]);
    expect(request.code, request.text).toBe(0);
    expect(request.errText).toContain("DOMENEFAMILIE: business   RISIKOKLASSE: low (erklært av pakkens forfatter");
    expect(request.errText).toContain(`ADVARSEL: denne versjonen er ELDRE enn tilbakekalt versjon av samme ekspert (${v2.version_id})`);
    const approval = signRequest(JSON.parse(request.raw.join("")) as SigningRequest);
    const dry = await publish(v1.version_id, approval, { confirm: false });
    expect(dry.text).toContain("ADVARSEL: denne versjonen er ELDRE enn tilbakekalt versjon");
    const done = await publish(v1.version_id, approval);
    expect(done.code, done.text).toBe(0);
    expect(done.text).toContain("ADVARSEL: denne versjonen er ELDRE enn tilbakekalt versjon");
    const [audit] = await audits("expertise.version_published", v1.version_id);
    expect(audit!.payload).toMatchObject({ older_than_recalled: true, newer_recalled: [v2.version_id], older_than_published: false, newer_published: null });
    expect(selected(await route("ads", "low"))).toEqual([v1.version_id]);
  });

  it("en ELDRE versjon enn den PUBLISERTE: forespørsel, dry-run og publisering varsler, og revisjonen merker det", async () => {
    const v1 = await evaluated(T_A, "low", { expert_id: "flow-behind", domain: "ads" });
    const v2 = await evaluated(T_A, "low", { expert_id: "flow-behind", domain: "ads", variant: "newer", previous_version_id: v1.version_id });
    await publishOk(v2.version_id);
    const warning = `ADVARSEL: denne versjonen er ELDRE enn den publiserte versjonen av samme ekspert (${v2.version_id})`;
    const request = await cli(["request-publish", "--tenant", T_A, "--version", v1.version_id, "--stdout"]);
    expect(request.code, request.text).toBe(0);
    expect(request.errText).toContain(warning);
    expect(request.errText).not.toContain("tilbakekalt versjon");
    // `business` er ikke en fagfamilie: ingen fagpersonadvarsel
    expect(request.errText).not.toContain("fagpersonkravet");
    const approval = signRequest(JSON.parse(request.raw.join("")) as SigningRequest);
    expect((await publish(v1.version_id, approval, { confirm: false })).text).toContain(warning);
    const done = await publish(v1.version_id, approval);
    expect(done.code, done.text).toBe(0);
    expect(done.text).toContain(warning);
    const [audit] = await audits("expertise.version_published", v1.version_id);
    expect(audit!.payload).toMatchObject({ older_than_published: true, newer_published: v2.version_id, older_than_recalled: false, newer_recalled: [] });
    const routed = selected(await route("ads", "low"));
    expect(routed).toContain(v1.version_id);
    expect(routed).not.toContain(v2.version_id);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.publish (revisjonsankeret leses tilbake)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.publish: et revisjonsanker som ikke kan leses tilbake vises tydelig i CLI-en", () => {
  /** En test-trigger som ødelegger ankeret i revisjonsraden, slik en ny redigeringsregel ville gjort. */
  async function withMangledAnchor<T>(run: () => Promise<T>): Promise<T> {
    await h.db.adminPool.query(`CREATE FUNCTION test_mangle_anchor() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.payload ? 'anchor' THEN NEW.payload := jsonb_set(NEW.payload, '{anchor}', '"[REDACTED:test]"'::jsonb); END IF; RETURN NEW; END $$`);
    await h.db.adminPool.query("CREATE TRIGGER test_mangle_anchor BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_mangle_anchor()");
    try {
      return await run();
    } finally {
      await h.db.adminPool.query("DROP TRIGGER test_mangle_anchor ON audit_events");
      await h.db.adminPool.query("DROP FUNCTION test_mangle_anchor()");
    }
  }

  it("publisering nektes (anchor_unverified med forklaring); `failed`-kontroll og tilbakekalling gjelder og varsler", async () => {
    const c = await evaluated(T_A, "low", { expert_id: "flow-anchor", domain: "operations" });
    const approval = signRequest(await requestFor(c.version_id));
    const refused = await withMangledAnchor(() => publish(c.version_id, approval));
    expect(refused.code, refused.text).toBe(3);
    expect(refused.errText).toContain("avvist: anchor_unverified");
    expect(refused.errText).toContain("revisjonsankeret kunne ikke leses tilbake");
    expect(await publishedRows(c.version_id)).toEqual([]);
    await publishOk(c.version_id);
    const failed = await withMangledAnchor(() => cli(["record-check", "--tenant", T_A, "--version", c.version_id, "--outcome", "failed", "--confirm", T_A]));
    expect(failed.code, failed.text).toBe(0);
    expect(failed.errText).toContain("ADVARSEL: endringen er utført, men revisjonsankeret kunne ikke leses tilbake");
    const recalled = await withMangledAnchor(() => cli(["recall", "--tenant", T_A, "--version", c.version_id, "--reason", "factual_defect", "--confirm", T_A]));
    expect(recalled.code, recalled.text).toBe(0);
    expect(recalled.text).toContain("Utført: versjonen er tilbakekalt for godt");
    expect(recalled.errText).toContain("ADVARSEL: endringen er utført, men revisjonsankeret kunne ikke leses tilbake");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.publish (prosess-inngangen)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.publish: den EKTE prosess-inngangen (expert-registry-main.ts) publiserer med eieren og miljøet fra prosessen", () => {
  const PROC_ROLE = "jarvis_ex0b_pubproc";
  const script = fileURLToPath(new URL("../src/expert-registry-main.ts", import.meta.url));
  const TIMEOUT = 110_000;
  let password: string;
  let preload: string;

  beforeAll(async () => {
    password = randomUUID().replace(/-/g, "");
    await h.db.adminPool.query(`CREATE ROLE ${PROC_ROLE} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`);
    await h.db.adminPool.query(`GRANT jarvis_app TO ${PROC_ROLE}`);
    // Den ekte inngangen tar ingen katalog for konstitusjonen (med vilje). Testen leder derfor KUN lesingen av de tre innsjekkede filene til den test-signerte kopien, i barneprosessen; repoets filer røres aldri.
    preload = join(work, "redirect-constitution.mjs");
    writeFileSync(preload, [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      "const map = new Map(Object.entries(JSON.parse(process.env.WPEX0B_TEST_REDIRECT)));",
      "const real = fs.promises.readFile;",
      "fs.promises.readFile = function (path, ...rest) { return real.call(this, map.get(String(path)) ?? path, ...rest); };",
      "syncBuiltinESMExports();"
    ].join("\n"));
  });

  function main(args: readonly string[], over: { env?: Record<string, string>; input?: string } = {}): { status: number | null; stdout: string; stderr: string } {
    const redirect = Object.fromEntries(["constitution.v1.json", "constitution.v1.sig", "constitution.pub.pem"].map((name) => [join(REPO_CONFIG, name), join(signedDir, name)]));
    const result = spawnSync(process.execPath, ["--experimental-transform-types", "--import", pathToFileURL(preload).href, script, ...args], {
      env: {
        PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "/tmp",
        JARVIS_TENANT_ID: T_A, JARVIS_OWNER_PERSON_ID: P_A, JARVIS_OWNER_NAME: "Test Owner",
        JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(h.db.port), JARVIS_DB_NAME: "jarvis_test", JARVIS_DB_USER: PROC_ROLE, JARVIS_DB_PASSWORD: password,
        JARVIS_EXPERTISE: "true", JARVIS_CONSTITUTION_PUBKEY_SHA256: pin, WPEX0B_TEST_REDIRECT: JSON.stringify(redirect),
        ...over.env
      },
      encoding: "utf8",
      timeout: TIMEOUT,
      ...(over.input === undefined ? {} : { input: over.input })
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it("forespørsel og publisering gjennom prosessen: eieren fra miljøet, konstitusjonskravene fra miljøet, og godkjenningen på stdin", async () => {
    const c = await evaluated(T_A, "low", { expert_id: "flow-main", domain: "operations" });
    const requestArgs = ["request-publish", "--tenant", T_A, "--version", c.version_id, "--stdout"];
    // prosessens miljø når portene: et krav om en nyere konstitusjon enn den signerte (versjon 2) nekter
    const tooOld = main(requestArgs, { env: { JARVIS_CONSTITUTION_MIN_VERSION: "3" } });
    expect(tooOld.status, tooOld.stderr).toBe(3);
    expect(tooOld.stderr).toContain("avvist: constitution_not_verified");
    expect(tooOld.stdout).toBe("");
    const requested = main(requestArgs);
    expect(requested.status, requested.stderr).toBe(0);
    const request = JSON.parse(requested.stdout) as SigningRequest;
    expect(request).toMatchObject({ tenant_id: T_A, person_id: P_A, tool_id: "expertise", action: "publish_version" });
    expect(request.parameters).toMatchObject({ version_id: c.version_id, constitution_version: 2 });
    const approval = signRequest(request);
    const published = main(["publish", "--tenant", T_A, "--version", c.version_id, "--approval-stdin", "--confirm", T_A], { input: JSON.stringify(approval) });
    expect(published.status, published.stderr).toBe(0);
    expect(published.stdout).toContain("Utført: versjonen er publisert");
    expect(await approvalRows(approval.nonce)).toBe(1);
    const [row] = await publishedRows(c.version_id);
    expect(row).toMatchObject({ actor_ref: `user:${P_A}`, source: "cli", approval_nonce: approval.nonce });
    const [audit] = await audits("expertise.version_published", c.version_id);
    expect(audit).toMatchObject({ decision: "allow", capability_class: "D" });
  }, TIMEOUT * 3 + 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.publish_backstop
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.publish_backstop: databasen nekter en `published`-rad uten en forbrukt v2-godkjenning", () => {
  it("direkte SQL-innsetting av `published` som jarvis_app nektes av triggeren (approval_missing), også med en godkjenning for en annen handling", async () => {
    const c = await evaluated(T_A, "low", { expert_id: "flow-backstop", domain: "support" });
    const version = (await h.db.adminPool.query<{ expert_id: string; memory_space_id: string }>("SELECT expert_id, memory_space_id FROM expert_versions WHERE tenant_id = $1 AND version_id = $2", [T_A, c.version_id])).rows[0]!;
    const evalRow = (await h.db.adminPool.query<{ envelope_digest: string }>("SELECT envelope_digest FROM expert_evals WHERE tenant_id = $1 AND version_id = $2 AND row_kind = 'dossier'", [T_A, c.version_id])).rows[0]!;
    const insert = (nonce: string): Promise<string | null> =>
      asApp(
        h.db,
        T_A,
        async (client) => {
          try {
            await client.query(
              `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, approval_nonce, request_digest, approver_device_id, policy_version, dossier_digest, constitution_version, constitution_digest, target_scope, actor_ref, source, idempotency_key)
               VALUES ($1, $2, $3, $4, 'published', $5, $6, $7, 1, $8, 2, $6, 'company', 'user:person-a', 'test', $9)`,
              [T_A, version.expert_id, c.version_id, version.memory_space_id, nonce, sha256(`request:${nonce}`), DEVICE_A, evalRow.envelope_digest, `publish:${c.version_id}`]
            );
            return null;
          } catch (error) {
            return (error as Error).message;
          }
        },
        [version.memory_space_id]
      );
    expect(await insert(`nonce-${randomUUID()}`)).toContain("expert_registry:approval_missing");
    const other = `nonce-${randomUUID()}`;
    await insertApproval(h.db.adminPool, T_A, { nonce: other, request_digest: sha256(`request:${other}`), device: DEVICE_A, policy_version: 1, action: "something_else" });
    expect(await insert(other)).toContain("expert_registry:approval_missing");
    expect(await publishedRows(c.version_id)).toEqual([]);
  });
});
