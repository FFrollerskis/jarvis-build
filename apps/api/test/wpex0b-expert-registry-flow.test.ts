import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { assertRuntimeRoleSafe } from "@jarvis/core";
import { ErasureService } from "@jarvis/erasure";
import { exportVersion } from "@jarvis/expert-registry";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { runExpertRegistryCli, type ExpertRegistryContext } from "../src/expert-registry-cli.ts";
import { openNewFile, readRegularFile, readStreamCapped } from "../src/expert-registry-io.ts";
import { expertRegistryPorts } from "../src/expert-registry-wiring.ts";
import { compiled } from "../../../modules/expert-registry/test/support/compile.ts";
import { seedTenants } from "../../../modules/expert-registry/test/support/db.ts";
import { GLOBAL_SCOPE, claim, companyScope, draftPack, empireScope, licensedSource, privateScope, sha, type Raw } from "../../../modules/expert-registry/test/support/fixtures.ts";
import { P_A, T_A, T_B, fixedClock, startHarness, type Harness } from "../../../modules/expert-registry/test/support/harness.ts";
import { asApp, insertDossier, insertPublished, insertRecall, insertRecalled, insertUsage, publishViaGate, tamper, type VersionRef } from "../../../modules/expert-registry/test/support/seed.ts";

/**
 * WP-EX0b: FLYT- OG KOBLINGSTESTENE for ekspertregisteret. Alt går gjennom den ekte eier-CLI-en (`runExpertRegistryCli`, og prosess-inngangen som egen prosess) mot ekte embedded Postgres med ALLE migrasjoner, som runtime-rollen (`jarvis_app`:
 * RLS, GRANT og triggerne gjelder), med de ekte filfunksjonene (`readRegularFile`, `openNewFile`) og den ekte `ErasureService` med en ekte `PolicyGateway`. Flytnavnene (`ex.registry.*`) er stabile slik at planen kan peke på dem.
 * Den delte systemselen (SYS1) finnes ikke på basen denne pakken bygger på, så flytene står her i stedet for i en felles harness. Pakketekst er ubetrodd data: hver flyt sjekker at den aldri havner i utskrift, revisjon eller feilmeldinger.
 */
const TABLES = ["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_recall_events", "expert_usage_events", "expert_version_transitions"] as const;
type Snapshot = Record<(typeof TABLES)[number] | "audit_events", number>;

const T_TAMPER = "tenant-tamper";
const T_ER1 = "tenant-er-1";
const T_ER2 = "tenant-er-2";
const T_ER3 = "tenant-er-3";
const PROC_ROLE = "jarvis_ex0b_proc";
const SUPER_ROLE = "jarvis_ex0b_super";
const PACK_TEXT = ["list price", "Statement for", "licensed benchmark", "src-lic", "c-lic"] as const;

let h: Harness;
let work: string;
let erasure: ErasureService;
let procPassword: string;

beforeAll(async () => {
  h = await startHarness("ex0b-cli-flow");
  work = mkdtempSync(join(tmpdir(), "wpex0b-flow-"));
  // eieren (person-a) er medlem av ALLE tenantene i testen, slik eieren opererer sine tenanter i drift
  await seedTenants(h.db.adminPool, [T_B, T_TAMPER, T_ER1, T_ER2, T_ER3].map((tenant_id) => ({ tenant_id, person_id: P_A })));
  for (const tenant of [T_ER1, T_ER2, T_ER3]) {
    for (const space of ["personal", "business"]) {
      await h.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
    }
  }
  erasure = new ErasureService(
    h.db.appPool,
    new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: P_A, owner_tenants: [T_A, T_B, T_ER1, T_ER2, T_ER3] } }),
    new LocalHashEmbedding()
  );
  // to egne innlogginger til prosess-testene: en vanlig runtime-rolle og en superbruker (som prosess-inngangen må nekte)
  procPassword = randomUUID().replace(/-/g, "");
  await h.db.adminPool.query(`CREATE ROLE ${PROC_ROLE} LOGIN PASSWORD '${procPassword}' NOSUPERUSER NOBYPASSRLS`);
  await h.db.adminPool.query(`GRANT jarvis_app TO ${PROC_ROLE}`);
  await h.db.adminPool.query(`CREATE ROLE ${SUPER_ROLE} LOGIN PASSWORD '${procPassword}' SUPERUSER`);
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
  /** All menneskelig utskrift (stdout og stderr), linje for linje. */
  readonly text: string;
  /** Kun stderr som én tekst (for delstrengsjekker; `err` er linjene). */
  readonly errText: string;
}

/** Kjører den ekte CLI-logikken som eieren, med runtime-poolen og de ekte filfunksjonene. Flagget er PÅ med mindre noe annet oppgis. */
async function cli(argv: readonly string[], over: { env?: Record<string, string | undefined>; pool?: pg.Pool; stdin?: string | Buffer } = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const raw: string[] = [];
  const ctx: ExpertRegistryContext = {
    owner: { owner_person_id: P_A },
    pool: over.pool ?? h.db.appPool,
    env: over.env ?? { JARVIS_EXPERTISE: "true" },
    clock: fixedClock,
    // de ekte portene (repoets konstitusjon er usignert, og ingen flyt i denne filen publiserer)
    ports: expertRegistryPorts({ pool: over.pool ?? h.db.appPool, env: over.env ?? {}, owner_person_id: P_A, clock: fixedClock }),
    io: { out: (line) => out.push(line), err: (line) => err.push(line), raw: (text) => raw.push(text) },
    readFile: readRegularFile,
    readStdin: (maxBytes) => readStreamCapped(Readable.from([over.stdin ?? ""]), maxBytes),
    openNewFile
  };
  const code = await runExpertRegistryCli(argv, ctx);
  return { code, out, err, raw, text: [...out, ...err].join("\n"), errText: err.join("\n") };
}

async function snapshot(tenant: string): Promise<Snapshot> {
  const result = {} as Snapshot;
  for (const table of TABLES) result[table] = Number((await h.db.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [tenant])).rows[0]?.n);
  result.audit_events = Number((await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [tenant])).rows[0]?.n);
  return result;
}

const registryRows = (s: Snapshot): number => TABLES.reduce((sum, table) => sum + s[table], 0);

async function auditRows(tenant: string, type: string): Promise<Array<{ payload: string; decision: string | null; person_id: string; capability_class: string | null }>> {
  return (await h.db.adminPool.query(`SELECT payload::text AS payload, decision, person_id, capability_class FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id`, [tenant, type])).rows;
}

const writeDraft = (name: string, draft: unknown): string => {
  const path = join(work, name);
  writeFileSync(path, JSON.stringify(draft));
  return path;
};

function versionOf(run: Run): string {
  const found = /versjon: (exv1_[a-f0-9]{64})/.exec(run.text);
  if (found === null || found[1] === undefined) throw new Error(`fant ingen versjons-id i utskriften:\n${run.text}`);
  return found[1];
}

/** Importerer et utkast med `--confirm` (krever at det går bra) og gir versjons-ID-en. */
async function importConfirmed(tenant: string, name: string, draft: Raw): Promise<{ run: Run; version: string; path: string }> {
  const path = writeDraft(name, draft);
  const run = await cli(["import", "--tenant", tenant, "--file", path, "--confirm", tenant]);
  expect(run.code, run.text).toBe(0);
  return { run, version: versionOf(run), path };
}

const noPackText = (run: Run): void => {
  for (const fragment of PACK_TEXT) expect(run.text, fragment).not.toContain(fragment);
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.import_verify
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.import_verify: status, import (dry-run og bekreftet), list, show, verify, to versjoner og tilstander gjennom den ekte CLI-en", () => {
  const EXPERT = "flow-pricing";
  let v1 = "";
  let v2 = "";

  it("rollen testen kobler til som består samme vakt som prosess-inngangen (assertRuntimeRoleSafe), og en superbruker gjør det ikke", async () => {
    await expect(assertRuntimeRoleSafe(h.db.appPool)).resolves.toMatchObject({ superuser: false, bypassrls: false });
    await expect(assertRuntimeRoleSafe(h.db.adminPool)).rejects.toThrow(/runtime_db_role_unsafe/);
  });

  it("status på en tom tenant: flagget på, migrasjon 190 kjørt, nuller og en ærlig merknad om at kun CLI-en bruker registeret", async () => {
    const r = await cli(["status", "--tenant", T_A]);
    expect(r.code, r.text).toBe(0);
    expect(r.out).toContain("JARVIS_EXPERTISE: på");
    expect(r.out).toContain("  migrasjon 190: kjørt");
    expect(r.out).toContain("  eksperter: 0   versjoner: 0   overganger: 0");
    expect(r.text).toContain("skrivende kommandoer (import, export, eval-register, request-publish, publish, record-check): tillatt");
    expect(r.text).toContain("kun denne CLI-en bruker registeret");
    expect(r.err).toEqual([]);
  });

  it("import uten --confirm er en dry-run: alle kontroller kjøres, ingenting skrives (ingen rader, ingen revisjon), og versjons-ID-en er allerede kjent", async () => {
    const path = writeDraft("pricing-v1.json", draftPack({ expert_id: EXPERT, scope: companyScope(T_A), variant: "v1" }));
    const before = await snapshot(T_A);
    const r = await cli(["import", "--tenant", T_A, "--file", path]);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain("(DRY-RUN)");
    expect(r.text).toContain("DRY-RUN: ingenting er skrevet");
    expect(r.text).toContain(`ekspert: ${EXPERT} (ny)`);
    expect(r.text).toContain("claims: 3   kilder: 2");
    expect(await snapshot(T_A)).toEqual(before);
    v1 = versionOf(r);
    noPackText(r);
  });

  it("import --confirm registrerer versjonen som KANDIDAT: ekspert, versjon, projeksjoner og overgang i én transaksjon, med én revisjonsrad (klasse B) uten pakketekst", async () => {
    const before = await snapshot(T_A);
    const r = await cli(["import", "--tenant", T_A, "--file", join(work, "pricing-v1.json"), "--confirm", T_A]);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain("Utført: versjonen er registrert som KANDIDAT (ikke publisert)");
    expect(versionOf(r)).toBe(v1);
    const after = await snapshot(T_A);
    expect({ experts: after.experts - before.experts, versions: after.expert_versions - before.expert_versions, claims: after.expert_claims - before.expert_claims, sources: after.expert_sources - before.expert_sources, transitions: after.expert_version_transitions - before.expert_version_transitions, audit: after.audit_events - before.audit_events }).toEqual({
      experts: 1, versions: 1, claims: 3, sources: 2, transitions: 1, audit: 1
    });
    expect(after.expert_evals + after.expert_recall_events + after.expert_usage_events).toBe(0);
    const audit = (await auditRows(T_A, "expertise.version_registered")).at(-1);
    expect(audit).toMatchObject({ capability_class: "B", decision: "allow", person_id: P_A });
    expect(audit?.payload).toContain(v1);
    for (const fragment of PACK_TEXT) expect(audit?.payload, fragment).not.toContain(fragment);
    const transition = await h.db.adminPool.query<{ actor_ref: string; source: string; kind: string }>("SELECT actor_ref, source, kind FROM expert_version_transitions WHERE tenant_id = $1 AND version_id = $2", [T_A, v1]);
    expect(transition.rows).toEqual([{ actor_ref: `user:${P_A}`, source: "cli", kind: "registered" }]);
    noPackText(r);
  });

  it("samme import igjen er «allerede registrert»: samme versjons-ID, ingen nye rader og ingen ny revisjon", async () => {
    const before = await snapshot(T_A);
    const r = await cli(["import", "--tenant", T_A, "--file", join(work, "pricing-v1.json"), "--confirm", T_A]);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain("Allerede registrert");
    expect(versionOf(r)).toBe(v1);
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("--stdin gir samme resultat som --file (en ny ekspert registreres fra stdin), og en BOM først i utkastet tåles", async () => {
    const draft = draftPack({ expert_id: "flow-stdin", scope: companyScope(T_A), variant: "stdin" });
    const bom = String.fromCharCode(0xfeff);
    const dry = await cli(["import", "--tenant", T_A, "--stdin"], { stdin: `${bom}${JSON.stringify(draft)}` });
    expect(dry.code, dry.text).toBe(0);
    const confirmed = await cli(["import", "--tenant", T_A, "--stdin", "--confirm", T_A], { stdin: JSON.stringify(draft) });
    expect(confirmed.code, confirmed.text).toBe(0);
    expect(versionOf(confirmed)).toBe(versionOf(dry));
    expect((await cli(["list", "--tenant", T_A])).text).toContain("flow-stdin");
  });

  it("tekst utenfor ASCII (æøå, emoji, sammensatte tegn) gir samme versjons-ID fra fil og stdin som biblioteket regner ut selv: innlesingen endrer ingen byte", async () => {
    const mark = `æøå ${String.fromCodePoint(0x1f600)} e${String.fromCharCode(0x301)}`;
    const draft = draftPack({ expert_id: "flow-utf8", scope: companyScope(T_A), variant: mark, title: `Prising ${mark}` });
    const expected = compiled(draft).version_id;
    const viaFile = await cli(["import", "--tenant", T_A, "--file", writeDraft("utf8.json", draft)]);
    expect(viaFile.code, viaFile.text).toBe(0);
    expect(versionOf(viaFile)).toBe(expected);
    const viaStdin = await cli(["import", "--tenant", T_A, "--stdin"], { stdin: JSON.stringify(draft) });
    expect(viaStdin.code, viaStdin.text).toBe(0);
    expect(versionOf(viaStdin)).toBe(expected);
    const viaBytes = await cli(["import", "--tenant", T_A, "--stdin"], { stdin: Buffer.from(JSON.stringify(draft), "utf8") });
    expect(viaBytes.code, viaBytes.text).toBe(0);
    expect(versionOf(viaBytes)).toBe(expected);
  });

  it("et utkast som ikke er gyldig UTF-8 (fil og stdin) avvises lukket med exit 2 før databasen: ingen rader, ingen revisjon, og aldri en lesing med erstatningstegn", async () => {
    const draft = draftPack({ expert_id: "flow-bad-utf8", scope: companyScope(T_A), variant: "bad" });
    const bytes = Buffer.from(JSON.stringify(draft), "utf8");
    const at = bytes.indexOf("Set a price");
    expect(at).toBeGreaterThan(0);
    bytes[at] = 0xff;
    const file = join(work, "bad-utf8.json");
    writeFileSync(file, bytes);
    const before = await snapshot(T_A);
    const viaFile = await cli(["import", "--tenant", T_A, "--file", file, "--confirm", T_A]);
    expect(viaFile.code, viaFile.text).toBe(2);
    expect(viaFile.errText).toContain("avvist: invalid_input:pack_not_utf8");
    const viaStdin = await cli(["import", "--tenant", T_A, "--stdin", "--confirm", T_A], { stdin: bytes });
    expect(viaStdin.code, viaStdin.text).toBe(2);
    expect(viaStdin.errText).toContain("avvist: invalid_input:pack_not_utf8");
    expect(await snapshot(T_A)).toEqual(before);
    for (const run of [viaFile, viaStdin]) noPackText(run);
  });

  it("list, show og verify: tilstanden utledes av den hash-kjedede overgangsloggen, og ingen av dem skriver pakketekst (eller en eneste rad)", async () => {
    const before = await snapshot(T_A);
    const list = await cli(["list", "--tenant", T_A]);
    expect(list.code, list.text).toBe(0);
    expect(list.out).toContain("JARVIS_EXPERTISE: på");
    expect(list.text).toContain(`${EXPERT}   domene: saas_pricing   scope: company   minneområde: business`);
    expect(list.text).toContain(`${v1}   tilstand: registered`);
    const show = await cli(["show", "--tenant", T_A, "--version", v1]);
    expect(show.code, show.text).toBe(0);
    expect(show.text).toContain(`Versjon ${v1} i ${T_A}:`);
    expect(show.text).toContain("overganger (1):");
    expect(show.text).toContain("#1 registered");
    expect(show.text).toContain("claims: 3   kilder: 2");
    const verify = await cli(["verify", "--tenant", T_A, "--expert", EXPERT]);
    expect(verify.code, verify.text).toBe(0);
    expect(verify.text).toContain(`${EXPERT}: ok (1 versjon(er) kontrollert)`);
    for (const run of [list, show, verify]) noPackText(run);
    // lesing skriver ingenting: ingen registerrader og ingen revisjon (ingen avvik å melde)
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("andre versjon: previous_version_id peker på forrige, kjeden vokser til to overganger, og verify kontrollerer begge", async () => {
    const draft = draftPack({ expert_id: EXPERT, scope: companyScope(T_A), variant: "v2", previous_version_id: v1 });
    const second = await importConfirmed(T_A, "pricing-v2.json", draft);
    v2 = second.version;
    expect(v2).not.toBe(v1);
    expect(second.run.text).toContain(`forrige: ${v1}`);
    expect(second.run.text).toContain(`ekspert: ${EXPERT} (finnes fra før)`);
    const list = await cli(["list", "--tenant", T_A]);
    expect(list.text).toContain(`${v2}   tilstand: registered`);
    expect(list.text).toContain(`forrige: ${v1.slice(0, 17)}`);
    const verify = await cli(["verify", "--tenant", T_A, "--expert", EXPERT]);
    expect(verify.code, verify.text).toBe(0);
    expect(verify.text).toContain(`${EXPERT}: ok (2 versjon(er) kontrollert)`);
    // et nytt utkast for en ekspert som finnes uten forgjenger avvises med en tydelig kode
    const noPrevious = await cli(["import", "--tenant", T_A, "--file", writeDraft("pricing-v3.json", draftPack({ expert_id: EXPERT, scope: companyScope(T_A), variant: "v3" })), "--confirm", T_A]);
    expect(noPrevious.code).toBe(3);
    expect(noPrevious.errText).toContain("avvist: previous_required");
  });

  it("publisering gjennom godkjenningsporten (rå rad, slik del b gjør det) gir tilstanden `published` i list og show, og kjeden verifiserer fortsatt", async () => {
    const ref: VersionRef = { tenant: T_A, expert_id: EXPERT, version_id: v2, space: "business" };
    await publishViaGate(h.db, ref);
    const list = await cli(["list", "--tenant", T_A]);
    expect(list.text).toContain(`${v2}   tilstand: published`);
    const show = await cli(["show", "--tenant", T_A, "--version", v2]);
    expect(show.code, show.text).toBe(0);
    expect(show.text).toMatch(/#3 published/);
    expect(show.text).toContain("tilstand: published");
    const verify = await cli(["verify", "--tenant", T_A]);
    expect(verify.code, verify.text).toBe(0);
    expect(verify.text).toContain("0 med feil");
  });

  it("et utkast som ikke kan leses eller ikke er JSON gir exit 2 uten database og uten å gjengi innholdet; en katalog eller en manglende fil er ikke en utkastfil", async () => {
    const before = await snapshot(T_A);
    const notJson = join(work, "not-json.txt");
    writeFileSync(notJson, "SENTINEL-NOT-JSON-xyz {");
    for (const path of [notJson, work, join(work, "finnes-ikke.json")]) {
      const r = await cli(["import", "--tenant", T_A, "--file", path, "--confirm", T_A]);
      expect(r.code, path).toBe(2);
      expect(r.text).not.toContain("SENTINEL-NOT-JSON-xyz");
    }
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("en pakke med en hemmelighet avvises (exit 3, secret_in_pack) uten at funnet gjengis i utskrift, rader eller revisjon", async () => {
    const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const draft = draftPack({ expert_id: "flow-secret", scope: companyScope(T_A) });
    (draft["claims"] as Raw[])[0] = claim("c-001", { statement: `Use this key ${marker} to sign.` });
    const before = await snapshot(T_A);
    const r = await cli(["import", "--tenant", T_A, "--file", writeDraft("secret.json", draft), "--confirm", T_A]);
    expect(r.code).toBe(3);
    expect(r.errText).toContain("avvist: secret_in_pack");
    expect(r.text).not.toContain("PRIVATE");
    expect(r.text).not.toContain("BEGIN");
    const after = await snapshot(T_A);
    expect(TABLES.map((t) => after[t])).toEqual(TABLES.map((t) => before[t]));
    const leaks = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND payload::text LIKE '%PRIVATE%'", [T_A]);
    expect(leaks.rows[0]?.n).toBe("0");
  });

  it("et utkast over en strukturgrense (for mange claims, for mange kilder, for dypt) avvises lukket (exit 3, pack_too_large med detalj) uten rader og med én avvisningsrevisjon per bekreftet kjøring", async () => {
    const oversized: Array<[string, Raw, string]> = [];
    const many = draftPack({ expert_id: "flow-claims", scope: companyScope(T_A) });
    many["claims"] = Array.from({ length: 5001 }, (_, i) => claim(`c-${String(i + 1).padStart(4, "0")}`, { statement: `S ${i + 1}.` }));
    oversized.push(["claims", many, "claims"]);
    const sources = draftPack({ expert_id: "flow-sources", scope: companyScope(T_A) });
    sources["sources"] = Array.from({ length: 2001 }, (_, i) => ({ source_id: `src-${i}` }));
    oversized.push(["sources", sources, "sources"]);
    let deep: unknown = [];
    for (let i = 0; i < 70; i += 1) deep = [deep];
    oversized.push(["depth", { ...draftPack({ expert_id: "flow-depth", scope: companyScope(T_A) }), extra: deep }, "depth"]);
    for (const [name, draft, detail] of oversized) {
      const before = await snapshot(T_A);
      const dry = await cli(["import", "--tenant", T_A, "--file", writeDraft(`limit-${name}.json`, draft)]);
      expect(dry.code, name).toBe(3);
      expect(dry.errText).toContain(`avvist: pack_too_large:${detail}`);
      expect(await snapshot(T_A), `${name}: en dry-run skriver ingenting (heller ikke en revisjon)`).toEqual(before);
      const real = await cli(["import", "--tenant", T_A, "--file", writeDraft(`limit-${name}.json`, draft), "--confirm", T_A]);
      expect(real.code, name).toBe(3);
      expect(real.errText).toContain(`avvist: pack_too_large:${detail}`);
      expect(real.errText).toContain("strukturgrense");
      const after = await snapshot(T_A);
      expect(TABLES.map((t) => after[t]), name).toEqual(TABLES.map((t) => before[t]));
      expect(after.audit_events - before.audit_events, name).toBe(1);
      const denial = (await auditRows(T_A, "expertise.import_denied")).at(-1);
      expect(denial?.payload).toMatch(/"code":\s*"pack_too_large"/);
      expect(denial?.payload).not.toContain("store_error");
    }
  });

  it("scope empire avvises lukket (scope_unresolvable) uten at navnet gjengis; en pakke for et annet selskap avvises også", async () => {
    const before = await snapshot(T_A);
    const empire = await cli(["import", "--tenant", T_A, "--file", writeDraft("empire.json", draftPack({ expert_id: "flow-empire", scope: empireScope("empire:omega") })), "--confirm", T_A]);
    expect(empire.code).toBe(3);
    expect(empire.errText).toContain("avvist: scope_unresolvable");
    expect(empire.text).not.toContain("omega");
    const foreign = await cli(["import", "--tenant", T_A, "--file", writeDraft("foreign.json", draftPack({ expert_id: "flow-foreign", scope: companyScope(T_B) })), "--confirm", T_A]);
    expect(foreign.code).toBe(3);
    expect(foreign.errText).toContain("avvist: scope_unresolvable");
    const after = await snapshot(T_A);
    expect(TABLES.map((t) => after[t])).toEqual(TABLES.map((t) => before[t]));
  });

  it("karantenekilder: ordrett utdrag i pakken avvises (compile_rejected), en ren pakke passerer med «ordrett-kontroll=kjørt», og uten karantenekilder sier planen ærlig at kontrollen ikke kjørte", async () => {
    const passage = "A long quarantined passage that must never appear verbatim inside a curated expert pack because it is raw untrusted source material.";
    const quarantinePath = join(work, "quarantine-src-gov.txt");
    writeFileSync(quarantinePath, passage);
    const verbatim = draftPack({ expert_id: "flow-verbatim", scope: companyScope(T_A) });
    (verbatim["claims"] as Raw[])[0] = claim("c-001", { statement: passage });
    const before = await snapshot(T_A);
    const denied = await cli(["import", "--tenant", T_A, "--file", writeDraft("verbatim.json", verbatim), "--quarantine", `src-gov=${quarantinePath}`, "--confirm", T_A]);
    expect(denied.code).toBe(3);
    expect(denied.errText).toContain("avvist: compile_rejected");
    expect(denied.text).not.toContain("quarantined passage");
    const afterDenied = await snapshot(T_A);
    expect(TABLES.map((t) => afterDenied[t])).toEqual(TABLES.map((t) => before[t]));
    const clean = draftPack({ expert_id: "flow-verbatim-ok", scope: companyScope(T_A) });
    const checked = await cli(["import", "--tenant", T_A, "--file", writeDraft("verbatim-ok.json", clean), "--quarantine", `src-gov=${quarantinePath}`, "--confirm", T_A]);
    expect(checked.code, checked.text).toBe(0);
    expect(checked.text).toContain("ordrett-kontroll=kjørt");
    const unchecked = await cli(["import", "--tenant", T_A, "--file", writeDraft("verbatim-ok.json", clean)]);
    expect(unchecked.text).toContain("ordrett-kontroll=ikke kjørt");
    // en karantenekilde som ikke finnes er en bruksfeil (exit 2), ikke en stille hopping over kontrollen
    const missing = await cli(["import", "--tenant", T_A, "--file", writeDraft("verbatim-ok.json", clean), "--quarantine", `src-gov=${join(work, "mangler.txt")}`, "--confirm", T_A]);
    expect(missing.code).toBe(2);
  });

  it("en ukjent tenant og en feil bekreftelse gir tydelige avvisninger uten skriving", async () => {
    const path = join(work, "pricing-v1.json");
    const unknown = await cli(["list", "--tenant", "tenant-finnes-ikke"]);
    expect(unknown.code).toBe(3);
    expect(unknown.errText).toContain("tenant-finnes-ikke finnes ikke");
    const before = await snapshot(T_A);
    const beforeB = await snapshot(T_B);
    const wrong = await cli(["import", "--tenant", T_A, "--file", path, "--confirm", T_B]);
    expect(wrong.code).toBe(2);
    expect(await snapshot(T_A)).toEqual(before);
    expect(await snapshot(T_B)).toEqual(beforeB);
  });

  it("verify for en ukjent ekspert avvises (expert_unknown), og hele tenanten verifiserer etter alt over", async () => {
    const unknown = await cli(["verify", "--tenant", T_A, "--expert", "finnes-ikke"]);
    expect(unknown.code).toBe(3);
    expect(unknown.errText).toContain("avvist: expert_unknown");
    const all = await cli(["verify", "--tenant", T_A]);
    expect(all.code, all.text).toBe(0);
    expect(all.text).toContain("0 med feil");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.org_isolation
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.org_isolation: en annen organisasjon ser, leser og utleverer ingenting, og kan registrere det samme uavhengig", () => {
  it("tenant B ser ingenting av A (list, show, verify, export), og B kan importere samme fil uavhengig uten å røre A", async () => {
    const twin = draftPack({ expert_id: "flow-twin", scope: GLOBAL_SCOPE, variant: "twin" });
    const a = await importConfirmed(T_A, "twin.json", twin);
    const bBefore = await snapshot(T_B);
    expect(registryRows(bBefore)).toBe(0);

    const list = await cli(["list", "--tenant", T_B]);
    expect(list.code, list.text).toBe(0);
    expect(list.text).toContain(`${T_B}: 0 ekspert(er)`);
    expect(list.text).not.toContain("flow-twin");
    expect(list.text).not.toContain("flow-pricing");

    const show = await cli(["show", "--tenant", T_B, "--version", a.version]);
    expect(show.code).toBe(3);
    expect(show.errText).toContain("avvist: version_unknown");

    const target = join(work, "b-stolen.json");
    const stolen = await cli(["export", "--tenant", T_B, "--version", a.version, "--out", target, "--confirm", T_B]);
    expect(stolen.code).toBe(3);
    expect(stolen.errText).toContain("avvist: version_unknown");
    expect(existsSync(target)).toBe(false);
    expect(await auditRows(T_B, "expertise.version_exported")).toEqual([]);

    const verify = await cli(["verify", "--tenant", T_B]);
    expect(verify.code, verify.text).toBe(0);
    expect(verify.text).toContain(`${T_B}: 0 ekspert(er) kontrollert, 0 med feil`);
    expect(await snapshot(T_B)).toEqual(bBefore);

    const aBefore = await snapshot(T_A);
    const b = await cli(["import", "--tenant", T_B, "--file", a.path, "--confirm", T_B]);
    expect(b.code, b.text).toBe(0);
    expect(b.text).toContain("Utført");
    expect(versionOf(b)).toBe(a.version);
    expect(await snapshot(T_A)).toEqual(aBefore);
    const bAfter = await snapshot(T_B);
    expect({ experts: bAfter.experts, versions: bAfter.expert_versions, transitions: bAfter.expert_version_transitions, audit: bAfter.audit_events }).toEqual({ experts: 1, versions: 1, transitions: 1, audit: 1 });
    // hver tenants revisjon og rader er dens egne
    expect((await auditRows(T_B, "expertise.version_registered")).length).toBe(1);
    const bList = await cli(["list", "--tenant", T_B]);
    expect(bList.text).toContain(`${T_B}: 1 ekspert(er)`);
    expect(bList.text).not.toContain("flow-pricing");
    const bShow = await cli(["show", "--tenant", T_B, "--version", a.version]);
    expect(bShow.code, bShow.text).toBe(0);
  });

  it("runtime-rollen ser kun egen tenants rader selv med feil kontekst: uten tenantkontekst er alle åtte tabellene tomme, og en annen tenants kontekst gir ingenting av A", async () => {
    for (const table of TABLES) {
      const none = await asApp(h.db, null, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0] as { n: number }, null);
      expect(none.n, `${table} uten kontekst`).toBe(0);
    }
    const bSeesA = await asApp(h.db, T_B, async (c) => (await c.query("SELECT count(*)::int AS n FROM expert_versions WHERE tenant_id = $1", [T_A])).rows[0] as { n: number });
    expect(bSeesA.n).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.flag_off
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.flag_off: flagget AV gir null skriving og null lesing for import og export, ugyldig flagg stopper alt, og lesekommandoene sier at flagget er av", () => {
  function poisonPool(): { pool: pg.Pool; touches: () => number } {
    let touches = 0;
    const pool = new Proxy({}, { get: () => { touches += 1; throw new Error("db_touched"); } }) as unknown as pg.Pool;
    return { pool, touches: () => touches };
  }

  it("flagget usatt, tomt og «false» er AV: import og export (dry-run og bekreftet) nektes uten at poolen røres, ingen fil opprettes og ingen rad skrives", async () => {
    const draftPath = join(work, "pricing-v1.json");
    const known = (await cli(["list", "--tenant", T_A])).text.match(/exv1_[a-f0-9]{64}/)?.[0] ?? "";
    expect(known).not.toBe("");
    const before = await snapshot(T_A);
    for (const [index, value] of ([undefined, "", "false"] as const).entries()) {
      const env: Record<string, string | undefined> = value === undefined ? {} : { JARVIS_EXPERTISE: value };
      const target = join(work, `flag-off-${index}.json`);
      const poison = poisonPool();
      const runs = [
        await cli(["import", "--tenant", T_A, "--file", draftPath], { env, pool: poison.pool }),
        await cli(["import", "--tenant", T_A, "--file", draftPath, "--confirm", T_A], { env, pool: poison.pool }),
        await cli(["import", "--tenant", T_A, "--stdin", "--confirm", T_A], { env, pool: poison.pool, stdin: JSON.stringify({}) }),
        await cli(["export", "--tenant", T_A, "--version", known, "--out", target], { env, pool: poison.pool }),
        await cli(["export", "--tenant", T_A, "--version", known, "--out", target, "--confirm", T_A], { env, pool: poison.pool }),
        await cli(["export", "--tenant", T_A, "--version", known, "--stdout", "--confirm", T_A], { env, pool: poison.pool })
      ];
      for (const run of runs) {
        expect(run.code, `${String(value)}: ${run.text}`).toBe(3);
        expect(run.errText).toContain("avvist: expertise_disabled");
        expect(run.raw).toEqual([]);
      }
      expect(poison.touches(), `poolen ble rørt med flagget ${String(value)}`).toBe(0);
      expect(existsSync(target)).toBe(false);
    }
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("`recall` virker med flagget AV (ren innstramming): dry-run skriver ingenting, --confirm tilbakekaller for godt, og en ny tilbakekalling er `already_recalled`", async () => {
    const target = await importConfirmed(T_A, "flag-off-recall.json", draftPack({ expert_id: "flow-flag-off-recall", scope: companyScope(T_A), variant: "flag-off-recall" }));
    const args = ["recall", "--tenant", T_A, "--version", target.version, "--reason", "factual_defect"];
    for (const env of [{}, { JARVIS_EXPERTISE: "false" }, { JARVIS_EXPERTISE: "" }] as Array<Record<string, string | undefined>>) {
      const before = await snapshot(T_A);
      const preview = await cli(args, { env });
      expect(preview.code, preview.text).toBe(0);
      expect(preview.text).toContain("DRY-RUN: ingenting er skrevet. Tilbakekalling kan ikke angres");
      expect(preview.errText).not.toContain("expertise_disabled");
      expect(await snapshot(T_A)).toEqual(before);
    }
    const before = await snapshot(T_A);
    const done = await cli([...args, "--confirm", T_A], { env: {} });
    expect(done.code, done.text).toBe(0);
    expect(done.text).toContain("Utført: versjonen er tilbakekalt for godt");
    expect(done.errText).toBe("");
    const after = await snapshot(T_A);
    expect({ recalls: after.expert_recall_events - before.expert_recall_events, transitions: after.expert_version_transitions - before.expert_version_transitions, audit: after.audit_events - before.audit_events }).toEqual({ recalls: 1, transitions: 1, audit: 1 });
    const again = await cli([...args, "--confirm", T_A], { env: {} });
    expect(again.code, again.text).toBe(0);
    expect(await snapshot(T_A)).toEqual(after);
    expect((await cli(["show", "--tenant", T_A, "--version", target.version], { env: {} })).text).toContain("tilstand: recalled");
  });

  it("en ugyldig flaggverdi gir exit 2 for ALLE kommandoer (også lesekommandoene), uten å røre poolen og uten å gjengi verdien", async () => {
    const known = (await cli(["list", "--tenant", T_A])).text.match(/exv1_[a-f0-9]{64}/)?.[0] ?? "";
    const sentinel = "ENABLED-SENTINEL-x7q";
    const before = await snapshot(T_A);
    for (const value of ["TRUE", "1", "yes", "true ", " true", "on", sentinel]) {
      const poison = poisonPool();
      const env = { JARVIS_EXPERTISE: value };
      const runs = [
        await cli(["status", "--tenant", T_A], { env, pool: poison.pool }),
        await cli(["list", "--tenant", T_A], { env, pool: poison.pool }),
        await cli(["show", "--tenant", T_A, "--version", known], { env, pool: poison.pool }),
        await cli(["verify", "--tenant", T_A], { env, pool: poison.pool }),
        await cli(["import", "--tenant", T_A, "--file", join(work, "pricing-v1.json"), "--confirm", T_A], { env, pool: poison.pool }),
        await cli(["export", "--tenant", T_A, "--version", known, "--stdout", "--confirm", T_A], { env, pool: poison.pool })
      ];
      for (const run of runs) {
        expect(run.code, `${value}: ${run.text}`).toBe(2);
        expect(run.errText).toContain("JARVIS_EXPERTISE har en ugyldig verdi");
        expect(run.text).not.toContain(sentinel);
      }
      expect(poison.touches(), value).toBe(0);
    }
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("lesekommandoene virker med flagget AV (de skriver ikke), og sier at flagget er av og at skrivende kommandoer er avslått", async () => {
    const env: Record<string, string | undefined> = {};
    const before = await snapshot(T_A);
    const status = await cli(["status", "--tenant", T_A], { env });
    expect(status.code, status.text).toBe(0);
    expect(status.out).toContain("JARVIS_EXPERTISE: av");
    expect(status.text).toContain("skrivende kommandoer (import, export, eval-register, request-publish, publish, record-check): avslått (JARVIS_EXPERTISE er av); recall (tilbakekalling) virker uansett");
    const list = await cli(["list", "--tenant", T_A], { env });
    expect(list.code, list.text).toBe(0);
    expect(list.out).toContain("JARVIS_EXPERTISE: av");
    const version = list.text.match(/exv1_[a-f0-9]{64}/)?.[0] ?? "";
    const show = await cli(["show", "--tenant", T_A, "--version", version], { env });
    expect(show.code, show.text).toBe(0);
    expect(show.out).toContain("JARVIS_EXPERTISE: av");
    const verify = await cli(["verify", "--tenant", T_A], { env });
    expect(verify.code, verify.text).toBe(0);
    expect(verify.out).toContain("JARVIS_EXPERTISE: av");
    expect(await snapshot(T_A)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.export_rights
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.export_rights: rettighetsfiltrert utlevering (dry-run, fil, stdout), en revisjonsrad per utlevering og nektelser uten fil og uten revisjon", () => {
  let licensed = "";
  const target = (): string => join(work, "export-licensed.json");

  it("dry-run: viser kun tellere for det filteret utelot, skriver ingen fil og ingen revisjonsrad, og avslører ikke at en lisensiert kilde finnes", async () => {
    licensed = (await importConfirmed(T_A, "licensed.json", draftPack({ expert_id: "flow-licensed", scope: companyScope(T_A), variant: "licensed", licensed: true }))).version;
    const before = await snapshot(T_A);
    const r = await cli(["export", "--tenant", T_A, "--version", licensed, "--out", target()]);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain("Eksport fra tenant-a (DRY-RUN):");
    expect(r.text).toMatch(/utelatt av rettighetsfilteret: \d+ \(.*claim=\d+.*source=\d+.*\); hvilke og hvorfor vises aldri her/);
    expect(r.text).toContain("DRY-RUN: ingenting er skrevet eller utlevert (ingen revisjonsrad)");
    expect(existsSync(target())).toBe(false);
    expect(await snapshot(T_A)).toEqual(before);
    noPackText(r);
  });

  it("bekreftet --out: fil med modus 0600 som er den rettighetsfiltrerte pakken (lisensiert kilde og avledet claim mangler), nøyaktig én revisjonsrad (klasse B) med kun tellere, og utskriften har ingen pakketekst", async () => {
    const before = await snapshot(T_A);
    const r = await cli(["export", "--tenant", T_A, "--version", licensed, "--out", target(), "--confirm", T_A]);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain("Utført: pakken er utlevert til filen. Revisjon: expertise.version_exported.");
    expect(statSync(target()).mode & 0o777).toBe(0o600);
    const pack = JSON.parse(readFileSync(target(), "utf8")) as { sources: Array<{ source_id: string }>; claims: Array<{ claim_id: string }>; expert: { expert_id: string } };
    expect(pack.expert.expert_id).toBe("flow-licensed");
    expect(pack.sources.map((s) => s.source_id)).not.toContain("src-lic");
    expect(pack.claims.map((c) => c.claim_id)).not.toContain("c-lic");
    expect(pack.claims.length).toBe(3);
    // filen er nøyaktig det biblioteket gir for samme versjon (CLI-en endrer ingenting i pakken)
    const library = await exportVersion({ pool: h.db.appPool, clock: fixedClock, verification: "off" }, T_A, licensed, { person_id: P_A, source: "test" }, { dry_run: true });
    expect(pack).toEqual(JSON.parse(JSON.stringify(library.pack)));
    const after = await snapshot(T_A);
    expect(after.audit_events - before.audit_events).toBe(1);
    expect(TABLES.map((t) => after[t])).toEqual(TABLES.map((t) => before[t]));
    const audit = (await auditRows(T_A, "expertise.version_exported")).at(-1);
    expect(audit).toMatchObject({ capability_class: "B", decision: "allow", person_id: P_A });
    const payload = JSON.parse(audit?.payload ?? "{}") as { excluded_count: number; included_claims: number; version_id: string };
    expect(payload).toMatchObject({ version_id: licensed, included_claims: 3 });
    expect(payload.excluded_count).toBeGreaterThanOrEqual(2);
    for (const fragment of PACK_TEXT) expect(audit?.payload, fragment).not.toContain(fragment);
    noPackText(r);
  });

  it("samme sti en gang til: exit 2 og ingen ny revisjonsrad (eksport skriver aldri over en fil), og den første filen er uendret", async () => {
    const content = readFileSync(target(), "utf8");
    const before = await snapshot(T_A);
    const r = await cli(["export", "--tenant", T_A, "--version", licensed, "--out", target(), "--confirm", T_A]);
    expect(r.code).toBe(2);
    expect(r.errText).toContain("kunne ikke opprette utfilen");
    expect(readFileSync(target(), "utf8")).toBe(content);
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("--stdout: stdout er KUN pakken (gyldig JSON, samme innhold som filen), alle menneskelinjer går til stderr, og utleveringen revisjonsføres én gang med målgruppen som ble bedt om", async () => {
    const before = await snapshot(T_A);
    const r = await cli(["export", "--tenant", T_A, "--version", licensed, "--stdout", "--audience", "company", "--confirm", T_A]);
    expect(r.code, r.text).toBe(0);
    expect(r.out).toEqual([]);
    expect(r.errText).toContain("Utført: pakken er utlevert til stdout");
    const streamed = JSON.parse(r.raw.join("")) as { expert: { expert_id: string }; sources: Array<{ source_id: string }>; claims: Array<{ claim_id: string }> };
    expect(streamed.expert.expert_id).toBe("flow-licensed");
    expect(streamed.sources.map((s) => s.source_id)).not.toContain("src-lic");
    expect(streamed.claims.map((c) => c.claim_id)).not.toContain("c-lic");
    expect(r.raw.join("").endsWith("\n")).toBe(true);
    expect((await snapshot(T_A)).audit_events - before.audit_events).toBe(1);
    const audit = (await auditRows(T_A, "expertise.version_exported")).at(-1);
    expect(JSON.parse(audit?.payload ?? "{}")).toMatchObject({ audience_scope: "company" });
  });

  it("ukjent versjon: exit 3 (version_unknown), ingen fil igjen og ingen revisjonsrad", async () => {
    const before = await snapshot(T_A);
    const path = join(work, "unknown-version.json");
    const r = await cli(["export", "--tenant", T_A, "--version", `exv1_${"5".repeat(64)}`, "--out", path, "--confirm", T_A]);
    expect(r.code).toBe(3);
    expect(r.errText).toContain("avvist: version_unknown");
    expect(existsSync(path)).toBe(false);
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("tilbakekalt versjon: list viser `recalled`, show virker, men eksport nektes (version_recalled) uten fil og uten revisjonsrad", async () => {
    const recalled = await importConfirmed(T_A, "recalled.json", draftPack({ expert_id: "flow-recalled", scope: companyScope(T_A), variant: "recalled" }));
    const ref: VersionRef = { tenant: T_A, expert_id: "flow-recalled", version_id: recalled.version, space: "business" };
    const recallId = await asApp(h.db, T_A, (c) => insertRecall(c, ref));
    await asApp(h.db, T_A, (c) => insertRecalled(c, ref, recallId));
    expect((await cli(["list", "--tenant", T_A])).text).toContain(`${recalled.version}   tilstand: recalled`);
    const show = await cli(["show", "--tenant", T_A, "--version", recalled.version]);
    expect(show.code, show.text).toBe(0);
    expect(show.text).toContain("tilstand: recalled");
    const before = await snapshot(T_A);
    const path = join(work, "recalled-export.json");
    for (const args of [["--out", path], ["--stdout"]]) {
      const r = await cli(["export", "--tenant", T_A, "--version", recalled.version, ...args, "--confirm", T_A]);
      expect(r.code).toBe(3);
      expect(r.errText).toContain("avvist: version_recalled");
      expect(r.raw).toEqual([]);
    }
    expect(existsSync(path)).toBe(false);
    expect(await snapshot(T_A)).toEqual(before);
    // kjeden med tilbakekalling verifiserer fortsatt
    expect((await cli(["verify", "--tenant", T_A, "--expert", "flow-recalled"])).code).toBe(0);
  });

  it("når ingenting gjenstår etter rettighetsfilteret (alle claims hviler på en kilde uten eksportrett) er det exit 3 uten fil, og dry-run viser at ingenting tas med", async () => {
    const draft = draftPack({ expert_id: "flow-nothing-left", scope: companyScope(T_A), variant: "nothing" });
    draft["sources"] = [licensedSource("src-lic")];
    draft["claims"] = [claim("c-lic", { statement: "A licensed statement that only the licensed source supports.", evidence_refs: ["src-lic"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" })];
    draft["procedures"] = [];
    draft["changelog"] = [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: ["c-lic"], from_version_id: null }];
    const imported = await importConfirmed(T_A, "nothing-left.json", draft);
    const path = join(work, "nothing-left-export.json");
    const dry = await cli(["export", "--tenant", T_A, "--version", imported.version, "--out", path]);
    expect(dry.code, dry.text).toBe(0);
    expect(dry.text).toContain("tas med: claims=0 kilder=0");
    const before = await snapshot(T_A);
    const r = await cli(["export", "--tenant", T_A, "--version", imported.version, "--out", path, "--confirm", T_A]);
    expect(r.code).toBe(3);
    expect(r.text).toContain("Ingenting gjenstår etter rettighetsfilteret: ingenting er utlevert");
    expect(existsSync(path)).toBe(false);
    expect(r.raw).toEqual([]);
    // revisjonsraden viser 0 utlevert (en utlevering for mye, aldri for lite), og ingen registerrad er endret
    const after = await snapshot(T_A);
    expect(TABLES.map((t) => after[t])).toEqual(TABLES.map((t) => before[t]));
    const audit = (await auditRows(T_A, "expertise.version_exported")).at(-1);
    expect(JSON.parse(audit?.payload ?? "{}")).toMatchObject({ version_id: imported.version, included_claims: 0, included_sources: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.reverify
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.reverify: en administrator som tukler med databasen oppdages av verify, show og export (re-verifisering ved hver lesing)", () => {
  it("en endret projeksjon gir FEIL i verify, integrity_failed i show og en nektet eksport uten fil og uten revisjonsrad", async () => {
    const imported = await importConfirmed(T_TAMPER, "tamper.json", draftPack({ expert_id: "flow-tamper", scope: companyScope(T_TAMPER), variant: "tamper" }));
    expect((await cli(["verify", "--tenant", T_TAMPER])).code).toBe(0);
    expect(await tamper(h.db, "UPDATE expert_claims SET statement_sha256 = $3 WHERE tenant_id = $1 AND version_id = $2 AND claim_id = 'c-001'", [T_TAMPER, imported.version, sha("tamper:flow")])).toBeGreaterThanOrEqual(1);
    const verify = await cli(["verify", "--tenant", T_TAMPER]);
    expect(verify.code).toBe(3);
    expect(verify.text).toContain("flow-tamper: FEIL");
    expect(verify.text).toContain("projection_mismatch");
    const show = await cli(["show", "--tenant", T_TAMPER, "--version", imported.version]);
    expect(show.code).toBe(3);
    expect(show.errText).toContain("avvist: integrity_failed:projection_mismatch");
    const path = join(work, "tamper-export.json");
    const exported = await cli(["export", "--tenant", T_TAMPER, "--version", imported.version, "--out", path, "--confirm", T_TAMPER]);
    expect(exported.code).toBe(3);
    expect(exported.errText).toContain("avvist: integrity_failed");
    expect(existsSync(path)).toBe(false);
    expect(await auditRows(T_TAMPER, "expertise.version_exported")).toEqual([]);
    for (const run of [verify, show, exported]) noPackText(run);
  });

  it("en ødelagt overgangskjede gir chain_broken (show) og FEIL (verify)", async () => {
    const imported = await importConfirmed(T_TAMPER, "tamper-chain.json", draftPack({ expert_id: "flow-tamper-chain", scope: companyScope(T_TAMPER), variant: "chain" }));
    await tamper(h.db, "UPDATE expert_version_transitions SET actor_ref = 'user:intruder' WHERE tenant_id = $1 AND expert_id = 'flow-tamper-chain' AND seq = 1", [T_TAMPER]);
    const show = await cli(["show", "--tenant", T_TAMPER, "--version", imported.version]);
    expect(show.code).toBe(3);
    expect(show.errText).toContain("avvist: chain_broken");
    const verify = await cli(["verify", "--tenant", T_TAMPER, "--expert", "flow-tamper-chain"]);
    expect(verify.code).toBe(3);
    expect(verify.text).toContain("flow-tamper-chain: FEIL");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.db_backstop
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.db_backstop: runtime-rollen CLI-en bruker kan ikke omgå reglene med fri SQL (endring, sletting uten slettetransaksjon, publisering uten godkjenning)", () => {
  async function attempt(c: pg.PoolClient, sql: string, params: unknown[]): Promise<{ failed: boolean; rows: number }> {
    await c.query("SAVEPOINT attempt");
    try {
      const r = await c.query(sql, params);
      await c.query("RELEASE SAVEPOINT attempt");
      return { failed: false, rows: r.rowCount ?? 0 };
    } catch {
      await c.query("ROLLBACK TO SAVEPOINT attempt");
      return { failed: true, rows: 0 };
    }
  }

  it("UPDATE og DELETE mot registertabellene (som jarvis_app) endrer ingenting, og en `published`-rad uten godkjenningsrad avvises", async () => {
    const imported = await importConfirmed(T_A, "backstop.json", draftPack({ expert_id: "flow-backstop", scope: companyScope(T_A), variant: "backstop" }));
    const ref: VersionRef = { tenant: T_A, expert_id: "flow-backstop", version_id: imported.version, space: "business" };
    const before = await snapshot(T_A);
    const outcome = await asApp(h.db, T_A, async (c) => {
      const results: Array<{ what: string; failed: boolean; rows: number }> = [];
      for (const [what, sql] of [
        ["update versions", "UPDATE expert_versions SET risk_class = 'high' WHERE tenant_id = $1"],
        ["update claims", "UPDATE expert_claims SET statement_sha256 = repeat('0', 64) WHERE tenant_id = $1"],
        ["update transitions", "UPDATE expert_version_transitions SET actor_ref = 'user:intruder' WHERE tenant_id = $1"],
        ["delete transitions", "DELETE FROM expert_version_transitions WHERE tenant_id = $1"],
        ["delete claims", "DELETE FROM expert_claims WHERE tenant_id = $1"],
        ["delete versions", "DELETE FROM expert_versions WHERE tenant_id = $1"],
        ["delete experts", "DELETE FROM experts WHERE tenant_id = $1"]
      ] as const) {
        results.push({ what, ...(await attempt(c, sql, [T_A])) });
      }
      await c.query("SAVEPOINT bogus");
      let bogusFailed = false;
      try {
        await insertPublished(c, ref, { nonce: `bogus${randomUUID().replace(/-/g, "")}`, request_digest: sha("bogus-request"), device: "device-1", policy_version: 7, dossier_digest: sha("bogus-dossier") });
        await c.query("RELEASE SAVEPOINT bogus");
      } catch {
        bogusFailed = true;
        await c.query("ROLLBACK TO SAVEPOINT bogus");
      }
      return { results, bogusFailed };
    });
    for (const r of outcome.results) expect(r.failed || r.rows === 0, r.what).toBe(true);
    expect(outcome.bogusFailed).toBe(true);
    expect(await snapshot(T_A)).toEqual(before);
    const verify = await cli(["verify", "--tenant", T_A, "--expert", "flow-backstop"]);
    expect(verify.code, verify.text).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.erasure
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.erasure: den ekte ErasureService (person, minneområde og tenant) fjerner alle åtte tabeller, hele kjeder og aldri en annen tenants rader", () => {
  const requestId = (): string => `req-ex0b-${randomUUID()}`;
  const identityFor = (tenantId: string): IdentityContext => ({ person_id: P_A, tenant_id: tenantId, memory_space_id: "business", session_id: `sess-${tenantId}`, device_id: "dev-ex0b", channel: "api", auth_strength: "active" });

  /** Alle åtte tabellene får rader: pakken importeres gjennom CLI-en, og rader del b skriver (dossier, tilbakekalling, bruk) settes inn med de samme hjelperne som modultestene. */
  async function seed(tenant: string, expert: string, scope: Raw, space: "business" | "personal"): Promise<VersionRef> {
    const first = await importConfirmed(tenant, `${tenant}-${expert}-v1.json`, draftPack({ expert_id: expert, scope, variant: `${expert}-1` }));
    const second = await importConfirmed(tenant, `${tenant}-${expert}-v2.json`, draftPack({ expert_id: expert, scope, variant: `${expert}-2`, previous_version_id: first.version }));
    const ref: VersionRef = { tenant, expert_id: expert, version_id: second.version, space };
    await asApp(h.db, tenant, async (c) => {
      await insertDossier(c, ref);
      await insertUsage(c, ref);
      const recall = await insertRecall(c, { ...ref, version_id: first.version });
      await insertRecalled(c, { ...ref, version_id: first.version }, recall);
    });
    return ref;
  }

  const counts = async (tenant: string): Promise<Record<(typeof TABLES)[number], number>> => {
    const s = await snapshot(tenant);
    return Object.fromEntries(TABLES.map((t) => [t, s[t]])) as Record<(typeof TABLES)[number], number>;
  };

  it("personsletting fjerner personens PRIVATE pakker (alle åtte tabellene, hele kjeden) men ikke selskapets pakker, og en annen tenants rader er urørt", async () => {
    await seed(T_ER1, "er-company", companyScope(T_ER1), "business");
    await seed(T_ER1, "er-private", privateScope(P_A, T_ER1), "personal");
    await seed(T_ER2, "er-other", companyScope(T_ER2), "business");
    const privateRows = await h.db.adminPool.query<{ memory_space_id: string; owner_person_id: string | null }>("SELECT memory_space_id, owner_person_id FROM experts WHERE tenant_id = $1 AND expert_id = 'er-private'", [T_ER1]);
    expect(privateRows.rows).toEqual([{ memory_space_id: "personal", owner_person_id: P_A }]);
    const before1 = await counts(T_ER1);
    const before2 = await counts(T_ER2);
    for (const table of TABLES) expect(before1[table], `${table} i tenant 1 før sletting`).toBeGreaterThan(0);
    for (const table of TABLES) expect(before2[table], `${table} i tenant 2 før sletting`).toBeGreaterThan(0);

    const result = await erasure.executeErasure({ scope: { type: "person", tenant_id: T_ER1, person_id: P_A }, requestId: requestId(), identity: identityFor(T_ER1) });
    expect(result.status, JSON.stringify(result)).toBe("completed");

    const privateLeft = await Promise.all(TABLES.map(async (table) => Number((await h.db.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1 AND expert_id = 'er-private'`, [T_ER1])).rows[0]?.n)));
    expect(privateLeft, "rader som fortsatt hører til den private eksperten").toEqual(TABLES.map(() => 0));
    const after1 = await counts(T_ER1);
    expect(after1.experts).toBe(1);
    expect(after1.expert_versions).toBe(2);
    expect(after1.expert_version_transitions).toBeGreaterThan(0);
    expect(await counts(T_ER2)).toEqual(before2);
    // det som står igjen verifiserer, og den private eksperten er borte fra oversikten
    const list = await cli(["list", "--tenant", T_ER1]);
    expect(list.text).toContain("er-company");
    expect(list.text).not.toContain("er-private");
    const verify = await cli(["verify", "--tenant", T_ER1]);
    expect(verify.code, verify.text).toBe(0);
  });

  it("minneområdesletting (business) fjerner selskapets pakker i alle åtte tabeller, lar andre tenanter urørt, og tenanten kan ta imot nye pakker etterpå", async () => {
    const before2 = await counts(T_ER2);
    const result = await erasure.executeErasure({ scope: { type: "memory_space", tenant_id: T_ER1, memory_space_id: "business" }, requestId: requestId(), identity: identityFor(T_ER1) });
    expect(result.status, JSON.stringify(result)).toBe("completed");
    expect(result.record_counts["experts"]).toBeGreaterThanOrEqual(1);
    expect(result.record_counts["expert_version_transitions"]).toBeGreaterThanOrEqual(1);
    expect(await counts(T_ER1)).toEqual(Object.fromEntries(TABLES.map((t) => [t, 0])));
    expect(await counts(T_ER2)).toEqual(before2);
    const verifyOther = await cli(["verify", "--tenant", T_ER2]);
    expect(verifyOther.code, verifyOther.text).toBe(0);
    expect((await cli(["list", "--tenant", T_ER2])).text).toContain("er-other");
    // etter slettingen er tenanten brukbar igjen (ingen rester som blokkerer)
    const again = await importConfirmed(T_ER1, "after-erasure.json", draftPack({ expert_id: "er-after", scope: companyScope(T_ER1), variant: "after" }));
    expect(again.run.text).toContain("Utført");
  });

  it("tenantsletting fjerner begge rom (også en privat pakke i personal) i alle åtte tabeller, og tenant 2 verifiserer fortsatt uendret", async () => {
    await seed(T_ER3, "er-three-company", companyScope(T_ER3), "business");
    await seed(T_ER3, "er-three-private", privateScope(P_A, T_ER3), "personal");
    const before2 = await counts(T_ER2);
    for (const table of TABLES) expect((await counts(T_ER3))[table], `${table} før`).toBeGreaterThan(0);
    const result = await erasure.executeErasure({ scope: { type: "tenant", tenant_id: T_ER3 }, requestId: requestId(), identity: identityFor(T_ER3) });
    expect(result.status, JSON.stringify(result)).toBe("completed");
    expect(await counts(T_ER3)).toEqual(Object.fromEntries(TABLES.map((t) => [t, 0])));
    expect(await counts(T_ER2)).toEqual(before2);
    expect((await cli(["verify", "--tenant", T_ER2])).code).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ex.registry.process: den ekte prosess-inngangen
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("ex.registry.process: prosess-inngangen (node --experimental-transform-types) mot ekte Postgres: miljø, flagg, runtime-rollevakt, stdin og stdout", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const script = join(here, "..", "src", "expert-registry-main.ts");
  const PROCESS_TIMEOUT = 110_000;

  function runProcess(args: readonly string[], over: { env?: Record<string, string>; input?: string } = {}): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, ["--experimental-transform-types", script, ...args], {
      cwd: join(here, ".."),
      // minimalt miljø (ingen arv fra testprosessen): gyldig eier, runtime-innloggingen og flagget slik testen setter det
      env: {
        PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "/tmp",
        JARVIS_TENANT_ID: T_A, JARVIS_OWNER_PERSON_ID: P_A, JARVIS_OWNER_NAME: "Test Owner",
        JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(h.db.port), JARVIS_DB_NAME: "jarvis_test", JARVIS_DB_USER: PROC_ROLE, JARVIS_DB_PASSWORD: procPassword,
        ...over.env
      },
      encoding: "utf8",
      timeout: PROCESS_TIMEOUT,
      ...(over.input === undefined ? {} : { input: over.input })
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  const draft = (): Raw => draftPack({ expert_id: "proc-flow", scope: companyScope(T_A), variant: "proc" });

  it("uten flagget: status virker og sier at flagget er av (en tom verdi fra compose er det samme som usatt), og import nektes uten at en rad skrives", async () => {
    const before = await snapshot(T_A);
    const status = runProcess(["status", "--tenant", T_A]);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain("JARVIS_EXPERTISE: av");
    expect(status.stdout).toContain("migrasjon 190: kjørt");
    const blank = runProcess(["status", "--tenant", T_A], { env: { JARVIS_EXPERTISE: "" } });
    expect(blank.status, blank.stderr).toBe(0);
    expect(blank.stdout).toContain("JARVIS_EXPERTISE: av");
    const refused = runProcess(["import", "--tenant", T_A, "--stdin", "--confirm", T_A], { input: JSON.stringify(draft()) });
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain("avvist: expertise_disabled");
    expect(await snapshot(T_A)).toEqual(before);
  }, PROCESS_TIMEOUT * 3 + 30_000);

  it("en ugyldig flaggverdi gir exit 2 og gjengis aldri; feil passord gir exit 3 med kun navn og kode (aldri passord, adresse eller bruker)", () => {
    const sentinel = "ENABLED-SENTINEL-x7q";
    const invalid = runProcess(["status", "--tenant", T_A], { env: { JARVIS_EXPERTISE: sentinel } });
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain("JARVIS_EXPERTISE har en ugyldig verdi");
    expect(invalid.stdout + invalid.stderr).not.toContain(sentinel);
    const wrong = `wrong-${randomUUID().replace(/-/g, "")}`;
    const failed = runProcess(["status", "--tenant", T_A], { env: { JARVIS_DB_PASSWORD: wrong } });
    expect(failed.status).toBe(3);
    expect(failed.stderr).toMatch(/^feil: .* \(meldingen gjengis ikke\)$/m);
    for (const secret of [wrong, procPassword, PROC_ROLE, "127.0.0.1"]) expect(failed.stdout + failed.stderr, "lekkasje i utskriften").not.toContain(secret);
  }, PROCESS_TIMEOUT * 2 + 30_000);

  it("med flagget PÅ: import fra stdin (--confirm) registrerer som eieren med kilde cli, og export til stdout gir KUN pakken som gyldig JSON på stdout", async () => {
    const env = { JARVIS_EXPERTISE: "true" };
    const imported = runProcess(["import", "--tenant", T_A, "--stdin", "--confirm", T_A], { env, input: JSON.stringify(draft()) });
    expect(imported.status, imported.stderr).toBe(0);
    expect(imported.stdout).toContain("Utført: versjonen er registrert som KANDIDAT");
    const version = /versjon: (exv1_[a-f0-9]{64})/.exec(imported.stdout)?.[1] ?? "";
    expect(version).not.toBe("");
    const row = await h.db.adminPool.query<{ actor_ref: string; source: string }>("SELECT actor_ref, source FROM expert_version_transitions WHERE tenant_id = $1 AND version_id = $2", [T_A, version]);
    expect(row.rows).toEqual([{ actor_ref: `user:${P_A}`, source: "cli" }]);
    const exported = runProcess(["export", "--tenant", T_A, "--version", version, "--stdout", "--confirm", T_A], { env });
    expect(exported.status, exported.stderr).toBe(0);
    expect((JSON.parse(exported.stdout) as { expert: { expert_id: string } }).expert.expert_id).toBe("proc-flow");
    expect(exported.stderr).toContain("Utført: pakken er utlevert til stdout");
    const audit = await auditRows(T_A, "expertise.version_exported");
    expect(audit.some((a) => a.payload.includes(version))).toBe(true);
  }, PROCESS_TIMEOUT * 2 + 30_000);

  it("en rolle som omgår RLS (superbruker) nektes av prosess-inngangen FØR noe leses eller skrives: exit 3 med den forfattede rollemeldingen", async () => {
    const before = await snapshot(T_A);
    const r = runProcess(["import", "--tenant", T_A, "--stdin", "--confirm", T_A], { env: { JARVIS_EXPERTISE: "true", JARVIS_DB_USER: SUPER_ROLE }, input: JSON.stringify(draftPack({ expert_id: "proc-super", scope: companyScope(T_A), variant: "super" })) });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain(`runtime_db_role_unsafe:${SUPER_ROLE}`);
    expect(r.stdout).toBe("");
    expect(await snapshot(T_A)).toEqual(before);
  }, PROCESS_TIMEOUT + 30_000);
});
