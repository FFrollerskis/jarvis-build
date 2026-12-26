import { describe, expect, it } from "vitest";
import { NON_FANOUT_SCHEDULER_JOBS, SWEEP_REGISTRY } from "@jarvis/core";
import * as coreExports from "@jarvis/core";
import { CONNECTOR_REGISTRY } from "@jarvis/tool-gateway";
import {
  FANOUT_FN_PATTERN, productionSourceFiles, readRepoFile, scanFanoutFunctions, scanInstallCalls, scanNamedUses, scanSchedulerBlocks, scanTenantEnumerations,
  type FanoutFunction, type NamedUse, type SchedulerBlock, type TenantEnumeration
} from "./support/org-runtime-ast.ts";

/**
 * WP-MC9 del a (A3, A7): VAKTENE som holder sveipregisteret, fan-out-adopsjonen og tenant-oppramsingene ærlige. De leser den ekte kildekoden (AST, ikke tekstsøk) og feller en NY ting som ikke har valgt:
 *  1. et planlagt sveip (`new DailyScheduler(...)` i `main.ts`) uten registerrad (eller uten begrunnelse som ikke-fan-out), og en registerrad uten planlagt sveip;
 *  2. en `run*ForAllTenants`-funksjon uten registerrad, og en registerrad uten funksjon;
 *  3. en fan-out-funksjon som ikke går gjennom planleggeren (`sweepTargets`/`inOrgRuntime`) eller som oppgir feil sveipnavn (copy-paste);
 *  4. en tenant-oppramsing (`listBusinessTenantIds`/`listAllTenantIds`/rå SQL mot katalogfunksjonene) som verken går gjennom `sweepTargets(` eller står i den begrunnede kontrollplan-listen;
 *  5. et produksjonskall til `installOrgRuntime(` utenfor wiring-modulen (`apps/api/src/org-runtime-wiring.ts`, bygges i del b);
 *  6. (fiksrunde 1, F4) enhver bruk av kontekstinngangen `runInOrgRuntime` i produksjonskode utenom de to kallene i `inOrgRuntime` (install.ts), og at `@jarvis/core` eksporterer den.
 * Skannerne er selv prøvd mot syntetiske kilder først (alias, egenskapskall, rå SQL, kommentar, import), så en blind skanner ikke kan få en vakt til å «bestå».
 */

const WIRING_MODULE = "apps/api/src/org-runtime-wiring.ts";
const MAIN = "apps/api/src/main.ts";
const SCOPE_MODULE = "modules/core/src/org-runtime/scope.ts";
const INSTALL_MODULE = "modules/core/src/org-runtime/install.ts";

describe("WP-MC9 skannerne selv: tenant-oppramsing", () => {
  const scan = (text: string): TenantEnumeration[] => scanTenantEnumerations("x.ts", text);

  it("et kall inne i argumentene til sweepTargets er dekket; et kall utenfor er ikke", () => {
    const covered = scan(`import { listBusinessTenantIds, sweepTargets } from "@jarvis/core";\nexport async function runXForAllTenants(pool) { const ids = await sweepTargets("business-scoring-recalc", () => listBusinessTenantIds(pool, 200)); }`);
    expect(covered).toEqual([expect.objectContaining({ symbol: "listBusinessTenantIds", kind: "call", covered: true, container: "runXForAllTenants" })]);
    const bare = scan(`export async function y(pool) { return listAllTenantIds(pool, 200); }`);
    expect(bare).toEqual([expect.objectContaining({ symbol: "listAllTenantIds", kind: "call", covered: false, container: "y" })]);
  });

  it("omgåelser: alias, standardverdi, egenskapskall og et kall som kun slås sammen med sweepTargets (ikke inne i det) er IKKE dekket", () => {
    expect(scan(`const list = listBusinessTenantIds;`)).toEqual([expect.objectContaining({ kind: "reference", covered: false })]);
    expect(scan(`export async function f(l = listAllTenantIds) { return l; }`)).toEqual([expect.objectContaining({ kind: "reference", covered: false })]);
    expect(scan(`async function g(core) { return core.listAllTenantIds(pool); }`)).toEqual([expect.objectContaining({ symbol: "listAllTenantIds", kind: "call", covered: false })]);
    expect(scan(`async function h(core) { return core?.listBusinessTenantIds(pool); }`)).toEqual([expect.objectContaining({ symbol: "listBusinessTenantIds", kind: "call", covered: false })]);
    expect(scan(`const o = { listAllTenantIds };`)).toEqual([expect.objectContaining({ kind: "reference", covered: false })]);
    expect(scan(`async function k(pool) { return (await listAllTenantIds(pool)).filter(Boolean).map((t) => sweepTargets("x", () => [t])); }`)).toEqual([expect.objectContaining({ kind: "call", covered: false })]);
  });

  it("import, eksport, deklarasjonsnavn, objektnøkkel, kommentar og en tekst som nevner navnet er IKKE oppramsinger", () => {
    expect(scan(`import { listAllTenantIds } from "../services/tenant-catalog.ts";\nexport { listBusinessTenantIds } from "./x.ts";`)).toEqual([]);
    expect(scan(`export async function listBusinessTenantIds(pool) { return []; }`)).toEqual([]);
    expect(scan(`const o = { listAllTenantIds: 1 }; type T = { listBusinessTenantIds: string };`)).toEqual([]);
    expect(scan(`// listAllTenantIds og jarvis_list_all_tenant_ids($1)\n/* listBusinessTenantIds(pool) */ const s = "kaller listAllTenantIds senere";`)).toEqual([]);
    expect(scan(`const msg = "sveipene finner tenanten (jarvis_list_business_tenant_ids): ja";`)).toEqual([]);
  });

  it("rå SQL mot katalogfunksjonene fanges (streng og mal-literal), og er dekket kun inne i sweepTargets", () => {
    expect(scan(`await pool.query("SELECT tenant_id FROM jarvis_list_all_tenant_ids($1)", [200]);`)).toEqual([expect.objectContaining({ symbol: "jarvis_list_all_tenant_ids", kind: "sql", covered: false })]);
    expect(scan("await pool.query(`SELECT tenant_id FROM jarvis_list_business_tenant_ids(${limit})`);")).toEqual([expect.objectContaining({ symbol: "jarvis_list_business_tenant_ids", kind: "sql", covered: false })]);
    expect(scan(`await sweepTargets("memory-profile-sweep", async () => (await pool.query("SELECT tenant_id FROM jarvis_list_all_tenant_ids($1)", [200])).rows.map((r) => r.tenant_id));`)).toEqual([
      expect.objectContaining({ symbol: "jarvis_list_all_tenant_ids", kind: "sql", covered: true })
    ]);
  });
});

describe("WP-MC9 skannerne selv: fan-out-funksjoner, planlagte jobber og installasjon", () => {
  it("fan-out-funksjoner: kun eksporterte run*ForAllTenants; navnene til sweepTargets/inOrgRuntime leses (også i nøstede lukkinger), en ikke-bokstavelig er null", () => {
    const text = [
      `export async function runAForAllTenants(pool) { const t = await sweepTargets("a-sweep", () => list(pool)); for (const x of t) { await inOrgRuntime("a-sweep", x, async () => { await inner(); }); } }`,
      `async function runBForAllTenants(pool) { await sweepTargets("b-sweep", () => list(pool)); }`,
      `export function runCForAllTenants(pool) { const name = "c"; return sweepTargets(name, () => list(pool)); }`,
      `export function notAFanout(pool) { return sweepTargets("d", () => list(pool)); }`
    ].join("\n");
    const found: FanoutFunction[] = scanFanoutFunctions("x.ts", text);
    expect(found.map((f) => f.name)).toEqual(["runAForAllTenants", "runCForAllTenants"]);
    expect(found[0]?.sweepTargets.map((c) => c.name)).toEqual(["a-sweep"]);
    expect(found[0]?.inOrgRuntime.map((c) => c.name)).toEqual(["a-sweep"]);
    expect(found[1]?.sweepTargets.map((c) => c.name)).toEqual([null]);
    expect(found[1]?.inOrgRuntime).toEqual([]);
    expect(FANOUT_FN_PATTERN.test("runXForAllTenants")).toBe(true);
    expect(FANOUT_FN_PATTERN.test("runXForAllTenantsLater")).toBe(false);
  });

  it("planlagte jobber: navn (andre argument, standard når det mangler), kalte fan-out-funksjoner, nøstet i if, og ikke-bokstavelig navn", () => {
    const text = [
      `new DailyScheduler(pool).start(async () => { await brief(); });`,
      `new DailyScheduler(\n  pool, "x-sweep", envHour("H", 3)\n).start(() => failOnSweepFailures("x-sweep", (f) => runXSweepForAllTenants(pool, svc, f)));`,
      `if (enabled) { new DailyScheduler(pool, "y-sweep", 4).start(() => runYForAllTenants(pool).then(done)); }`,
      `new DailyScheduler(pool, NAME, 4).start(() => runZForAllTenants(pool));`,
      `new DailyScheduler(pool, "two", 4).start(() => { runAForAllTenants(pool); return runBForAllTenants(pool); });`,
      `const unrelated = new Other(pool, "q", 1);`
    ].join("\n");
    const blocks: SchedulerBlock[] = scanSchedulerBlocks("x.ts", text);
    expect(blocks.map((b) => [b.job_name, b.runs])).toEqual([
      ["daily-brief", []], ["x-sweep", ["runXSweepForAllTenants"]], ["y-sweep", ["runYForAllTenants"]], ["<ikke-bokstavelig>", ["runZForAllTenants"]], ["two", ["runAForAllTenants", "runBForAllTenants"]]
    ]);
    expect(blocks[1]?.text).toContain("failOnSweepFailures");
  });

  it("installasjon: kall (også via egenskap) fanges; import, kommentar og streng gjør det ikke", () => {
    expect(scanInstallCalls("x.ts", `import { installOrgRuntime } from "@jarvis/core";\ninstallOrgRuntime(rt);`)).toEqual([{ file: "x.ts", line: 2 }]);
    expect(scanInstallCalls("x.ts", `core.installOrgRuntime(rt); core?.installOrgRuntime(rt);`)).toHaveLength(2);
    expect(scanInstallCalls("x.ts", `import { installOrgRuntime } from "@jarvis/core";\n// installOrgRuntime(rt)\nconst s = "installOrgRuntime(rt)";`)).toEqual([]);
  });
});

describe("WP-MC9 skannerne selv: bruk av kontekstinngangen runInOrgRuntime (F4)", () => {
  const scan = (text: string): NamedUse[] => scanNamedUses("x.ts", text, "runInOrgRuntime");
  const kinds = (text: string): string[] => scan(text).map((use) => use.kind);

  it("kall i alle former er `call`: direkte, egenskap, valgfri kjede, elementtilgang (streng og mal), parentes, `as` og `!`", () => {
    expect(kinds(`runInOrgRuntime(ctx, fn);`)).toEqual(["call"]);
    expect(kinds(`core.runInOrgRuntime(ctx, fn);`)).toEqual(["call"]);
    expect(kinds(`core?.runInOrgRuntime(ctx, fn);`)).toEqual(["call"]);
    expect(kinds(`core["runInOrgRuntime"](ctx, fn);`)).toEqual(["call"]);
    expect(kinds("core[`runInOrgRuntime`](ctx, fn);")).toEqual(["call"]);
    expect(kinds(`(runInOrgRuntime)(ctx, fn);`)).toEqual(["call"]);
    expect(kinds(`(runInOrgRuntime as never as (a: unknown, b: unknown) => void)(ctx, fn);`)).toEqual(["call"]);
    expect(kinds(`(core.runInOrgRuntime!)(ctx, fn);`)).toEqual(["call"]);
  });

  it("omgåelser som ikke er et direkte kall er `reference` (alias, argument, call/apply/bind, kommauttrykk, objektverdi, destrukturering, elementtilgang uten kall)", () => {
    expect(kinds(`const run = runInOrgRuntime;`)).toEqual(["reference"]);
    expect(kinds(`Reflect.apply(runInOrgRuntime, undefined, [ctx, fn]);`)).toEqual(["reference"]);
    expect(kinds(`runInOrgRuntime.call(undefined, ctx, fn);`)).toEqual(["reference"]);
    expect(kinds(`runInOrgRuntime.bind(undefined, ctx)(fn);`)).toEqual(["reference"]);
    expect(kinds(`(0, runInOrgRuntime)(ctx, fn);`)).toEqual(["reference"]);
    expect(kinds(`const o = { runInOrgRuntime };`)).toEqual(["reference"]);
    expect(kinds(`const o = { run: runInOrgRuntime };`)).toEqual(["reference"]);
    expect(kinds(`const o = { runInOrgRuntime: runInOrgRuntime };`)).toEqual(["reference"]);
    expect(kinds(`const { runInOrgRuntime } = core;`)).toEqual(["reference"]);
    expect(kinds(`const { runInOrgRuntime: run } = core;`)).toEqual(["reference"]);
    expect(kinds(`const run = core.runInOrgRuntime;`)).toEqual(["reference"]);
    expect(kinds(`const run = core["runInOrgRuntime"];`)).toEqual(["reference"]);
  });

  it("flytting mellom moduler er `module` (import, import med alias, navngitt reeksport, reeksport som default), funksjonsdeklarasjonen er `declaration`", () => {
    expect(kinds(`import { runInOrgRuntime } from "./scope.ts";`)).toEqual(["module"]);
    expect(kinds(`import { runInOrgRuntime as run } from "./scope.ts";`)).toEqual(["module"]);
    expect(kinds(`export { runInOrgRuntime } from "./scope.ts";`)).toEqual(["module"]);
    expect(kinds(`export { runInOrgRuntime as default } from "./scope.ts";`)).toEqual(["module"]);
    expect(kinds(`export function runInOrgRuntime<T>(ctx: C, fn: () => T): T { return fn(); }`)).toEqual(["declaration"]);
  });

  it("kommentar, tekststreng, objektnøkkel, typenøkkel, typeof og et annet navn (inOrgRuntime, runInOrgRuntimeLater) er IKKE bruk", () => {
    expect(scan("// runInOrgRuntime(ctx, fn)\n/* runInOrgRuntime */ const s = \"runInOrgRuntime(ctx, fn)\"; const t = `runInOrgRuntime`;")).toEqual([]);
    expect(scan(`const o = { runInOrgRuntime: 1 }; type T = { runInOrgRuntime: string }; type F = typeof runInOrgRuntime;`)).toEqual([]);
    expect(scan(`inOrgRuntime("a", "t", async () => 1); runInOrgRuntimeLater(ctx, fn); myrunInOrgRuntime(1);`)).toEqual([]);
  });

  it("kontaineren og linjen er riktige: kall i en navngitt funksjon, i en pilfunksjon i en variabel og på toppnivå", () => {
    expect(scan(`export async function inOrgRuntime() { return runInOrgRuntime(a, b); }`).map((use) => use.container)).toEqual(["inOrgRuntime"]);
    expect(scan(`const go = () => runInOrgRuntime(a, b);`).map((use) => use.container)).toEqual(["go"]);
    expect(scan(`runInOrgRuntime(a, b);`).map((use) => use.container)).toEqual(["<toppnivå>"]);
    expect(scan("a;\n\nrunInOrgRuntime(a, b);\n").map((use) => use.line)).toEqual([3]);
  });
});

describe("WP-MC9 vakt: planlagte jobber og sveipregisteret (A3)", () => {
  const files = productionSourceFiles();
  const blocks: SchedulerBlock[] = files.flatMap((file) => scanSchedulerBlocks(file, readRepoFile(file)));
  const nonFanout = new Map(NON_FANOUT_SCHEDULER_JOBS.map((job) => [job.job_name, job.reason]));

  it("skanneren ser hele produksjonskoden (ikke en tom skanning som består)", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain(MAIN);
    expect(files).toContain("modules/core/src/org-runtime/planner.ts");
    expect(files.every((file) => !file.includes("/test/") && !file.endsWith(".test.ts"))).toBe(true);
    expect(blocks.length).toBeGreaterThan(20);
  });

  it("alle `new DailyScheduler(` står i main.ts (en ny planlagt jobb et annet sted må velge: legg den i registeret eller i NON_FANOUT_SCHEDULER_JOBS)", () => {
    expect([...new Set(blocks.map((b) => b.file))]).toEqual([MAIN]);
  });

  it("jobbnavnene er bokstavelige og unike", () => {
    const names = blocks.map((b) => b.job_name);
    expect(names.filter((n) => n === "<ikke-bokstavelig>")).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("hver blokk som kaller en run*ForAllTenants har NØYAKTIG én, og registeret har raden med samme jobbnavn, samme funksjon og scheduler_link direct", () => {
    for (const block of blocks.filter((b) => b.runs.length > 0)) {
      expect(block.runs, `${block.job_name}: en blokk skal kalle ÉN fan-out-funksjon`).toHaveLength(1);
      const row = SWEEP_REGISTRY.get(block.job_name as never);
      expect(row, `${block.job_name} (${block.file}:${block.line}) kaller ${block.runs[0]} men har ingen rad i SWEEP_REGISTRY`).toBeDefined();
      expect(row?.fn, block.job_name).toBe(block.runs[0]);
      expect(row?.scheduler_link, block.job_name).toBe("direct");
    }
  });

  it("hver blokk uten en run*ForAllTenants er enten i NON_FANOUT_SCHEDULER_JOBS (med begrunnelse) eller den ene indirekte registerraden, og aldri begge", () => {
    for (const block of blocks.filter((b) => b.runs.length === 0)) {
      const indirect = SWEEP_REGISTRY.get(block.job_name as never);
      const listed = nonFanout.has(block.job_name);
      expect(Number(listed) + Number(indirect !== undefined), `${block.job_name} (${block.file}:${block.line}): ingen run*ForAllTenants i blokken, så den må stå i NON_FANOUT_SCHEDULER_JOBS ELLER være en indirekte registerrad (ikke begge, ikke ingen)`).toBe(1);
      if (indirect !== undefined) expect(indirect.scheduler_link, block.job_name).toBe("indirect");
      if (listed) expect(String(nonFanout.get(block.job_name)).length, block.job_name).toBeGreaterThan(40);
    }
  });

  it("hver registerrad har nøyaktig én blokk, og hver NON_FANOUT-oppføring har en blokk (ingen foreldreløs rad)", () => {
    const blockNames = new Set(blocks.map((b) => b.job_name));
    for (const name of SWEEP_REGISTRY.keys()) expect(blockNames.has(name), `registerraden ${name} har ingen planlagt blokk i main.ts`).toBe(true);
    for (const name of nonFanout.keys()) expect(blockNames.has(name), `NON_FANOUT-oppføringen ${name} har ingen planlagt blokk i main.ts`).toBe(true);
    expect(blocks.length).toBe(SWEEP_REGISTRY.size + nonFanout.size);
    for (const name of nonFanout.keys()) expect(SWEEP_REGISTRY.has(name as never), `${name} står både i registeret og i NON_FANOUT`).toBe(false);
  });

  it("den indirekte koblingen (vision-maintenance) er virkelig: blokken kaller visionRuntime.fullMaintenance, og vision-runtime.ts kaller fan-out-funksjonen", () => {
    const indirect = [...SWEEP_REGISTRY.values()].filter((row) => row.scheduler_link === "indirect");
    expect(indirect.map((row) => row.job_name)).toEqual(["vision-maintenance-sweep"]);
    const row = indirect[0]!;
    expect(row.indirect_via).toContain("apps/api/src/vision-runtime.ts");
    const block = blocks.find((b) => b.job_name === row.job_name)!;
    expect(block.text).toContain("visionRuntime.fullMaintenance()");
    const runtime = readRepoFile("apps/api/src/vision-runtime.ts");
    expect(runtime).toContain(row.fn);
    expect(runtime).toMatch(/async fullMaintenance\(/);
    expect(runtime).toMatch(/async lightMaintenance\(/);
  });

  it("alle connector-ider i registerradene finnes i connector-katalogen (en feil id ville gjort V3 og per_org stille uvirksomme)", () => {
    const known = new Set(CONNECTOR_REGISTRY.map((c) => c.id));
    for (const [name, row] of SWEEP_REGISTRY) for (const id of row.connector_ids) expect(known.has(id), `${name}: ukjent connector ${id}`).toBe(true);
  });
});

describe("WP-MC9 vakt: fan-out-funksjonene går gjennom planleggeren (A5)", () => {
  const files = productionSourceFiles();
  const found: FanoutFunction[] = files.flatMap((file) => scanFanoutFunctions(file, readRepoFile(file)));

  it("hver eksporterte run*ForAllTenants har nøyaktig én registerrad, og hver registerrad nøyaktig én funksjon (24 mot 24)", () => {
    const names = found.map((f) => f.name);
    expect(new Set(names).size, "to filer eksporterer samme fan-out-funksjon").toBe(names.length);
    for (const f of found) expect([...SWEEP_REGISTRY.values()].filter((row) => row.fn === f.name), `${f.name} (${f.file}:${f.line}) har ingen (eller flere) registerrad(er)`).toHaveLength(1);
    for (const [name, row] of SWEEP_REGISTRY) expect(names.filter((n) => n === row.fn), `registerraden ${name} peker på ${row.fn}, som ikke finnes som eksportert funksjon`).toHaveLength(1);
    expect(found).toHaveLength(SWEEP_REGISTRY.size);
  });

  it("hver funksjon har nøyaktig ett sweepTargets-kall og minst ett inOrgRuntime-kall, og ALLE bærer funksjonens eget sveipnavn (ingen copy-paste av et annet navn)", () => {
    for (const [name, row] of SWEEP_REGISTRY) {
      const fn = found.find((f) => f.name === row.fn)!;
      expect(fn.sweepTargets.map((c) => c.name), `${row.fn}: sweepTargets`).toEqual([name]);
      expect(fn.inOrgRuntime.length, `${row.fn}: inOrgRuntime`).toBeGreaterThanOrEqual(1);
      expect(fn.inOrgRuntime.map((c) => c.name), `${row.fn}: inOrgRuntime`).toEqual(fn.inOrgRuntime.map(() => name));
    }
  });

  it("registeret har ingen sveipnavn utover de 24 (en ny rad uten adopsjon feller vaktene over)", () => {
    expect([...SWEEP_REGISTRY.keys()]).toHaveLength(24);
  });
});

/** Kontrollplan-kallene som BEVISST ikke går gjennom sveipplanleggeren: hver er en sikkerhets-/identitets-/observasjonsflate som må se ALLE tenanter (også eksterne), så MC9 smalner dem ikke. */
const CONTROL_PLANE_CLASSES = ["definition", "control_plane_safety", "control_plane_identity", "control_plane_recovery", "control_plane_observability", "control_plane_provisioning", "control_plane_startup_check"] as const;
interface ControlPlaneEntry {
  readonly file: string;
  readonly symbol: string;
  readonly count: number;
  readonly class: (typeof CONTROL_PLANE_CLASSES)[number];
  readonly reason: string;
}
const CONTROL_PLANE_ALLOWLIST: readonly ControlPlaneEntry[] = [
  { file: "modules/core/src/services/tenant-catalog.ts", symbol: "jarvis_list_business_tenant_ids", count: 1, class: "definition", reason: "Definisjonen: `listBusinessTenantIds` pakker inn katalogfunksjonen (SECURITY DEFINER) og anvender MC2-filteret; sveipene bruker den via sweepTargets i sine egne filer." },
  { file: "modules/core/src/services/tenant-catalog.ts", symbol: "jarvis_list_all_tenant_ids", count: 1, class: "definition", reason: "Definisjonen: `listAllTenantIds` pakker inn alle-katalogen (personlige tenanter med); sveipene bruker den via sweepTargets i sine egne filer." },
  { file: "modules/core/src/services/recovery-service.ts", symbol: "jarvis_list_all_tenant_ids", count: 1, class: "control_plane_recovery", reason: "Gjenopprettingstikket går over ALLE tenanter (også eksterne) for å fullføre og rydde gjenopprettingstilstand; å smalne det ville latt en eksterns gjenoppretting stå åpen." },
  { file: "modules/core/src/services/recovery-contact-service.ts", symbol: "jarvis_list_all_tenant_ids", count: 1, class: "control_plane_recovery", reason: "Tikket for gjenopprettingskontakter går over ALLE tenanter (også eksterne): en utløpt kontakt skal ryddes uavhengig av eierskap." },
  { file: "modules/core/src/services/tenant-catalog.ts", symbol: "jarvis_list_audit_tenant_ids", count: 1, class: "definition", reason: "Definisjonen: `listAuditTenantIds` pakker inn revisjonskjedens katalogfunksjon (tenants pluss tenant-id-er i revisjonsradene, sidedelt)." },
  { file: "modules/core/src/audit-chain/cycle.ts", symbol: "listAuditTenantIds", count: 1, class: "control_plane_safety", reason: "WP-MC13b: revisjonskjedens verifisering og sjekkpunkter må nå ALLE tenanter (også eksterne orger og id-er uten rad i tenants): en utelatt tenant ville hatt en kjede ingen etterprøver. Runden leser kun revisjons- og kjederader." },
  { file: "modules/core/src/connections/sweeper.ts", symbol: "listAllTenantIds", count: 1, class: "control_plane_safety", reason: "MC6a-tilkoblingssveipet speiler secret-/rotasjons-/medlemstilstand inn i tilkoblingsregisteret for ALLE orger; å smalne det ville latt en eksterns tilkobling stå aktiv etter at grunnlaget falt bort." },
  { file: "modules/core/src/connections/invalidation.ts", symbol: "listAllTenantIds", count: 1, class: "control_plane_safety", reason: "Ugyldiggjøringen av tilkoblinger (etter secret-/medlemsendring) må nå ALLE orger; en ekskludert ekstern org ville beholdt en brukbar tilkobling." },
  { file: "modules/core/src/security-events/recorder.ts", symbol: "listAllTenantIds", count: 1, class: "control_plane_observability", reason: "Sikkerhetshendelsene samles på tvers av alle orger; en ekstern orgs hendelser skal være synlige for eieren, ikke skjules av fan-out-policy." },
  { file: "modules/core/src/services/business-tenant-provisioning.ts", symbol: "listBusinessTenantIds", count: 1, class: "control_plane_provisioning", reason: "Bevis etter oppretting at den nye tenanten er synlig for business-sveipene (`visible_to_business_sweeps`); en lesing, ingen sveipkropp." },
  { file: "modules/core/src/services/idp-link-service.ts", symbol: "listAllTenantIds", count: 1, class: "control_plane_identity", reason: "Identitetskoblingen slår opp en person på tvers av tenanter; en ekstern orgs medlemskap skal kunne løses, uavhengig av sveipene." },
  { file: "modules/core/src/services/org-session-service.ts", symbol: "listAllTenantIds", count: 1, class: "control_plane_identity", reason: "Kandidatlisten for organisasjonsbytte (medlemskap) må se alle orger personen er medlem av, også eksterne." },
  { file: "modules/core/src/services/org-profile.ts", symbol: "listBusinessTenantIds", count: 1, class: "control_plane_startup_check", reason: "Oppstartsvarselet om business-tenanter uten org-profil; en lesing som må se tenantene sveipene ville sett." },
  { file: "apps/api/src/org-runtime-wiring.ts", symbol: "listBusinessTenantIds", count: 1, class: "control_plane_observability", reason: "Del b: rotasjonsmålingens tenantliste (kun måling og varsel, aldri en statusendring). Kun eierkontrollerte org-er tas med, lest per tenant under RLS; eksterne og ukjente telles og utelates." },
  { file: "modules/owner-controls/src/revoke-all.ts", symbol: "listAllTenantIds", count: 1, class: "control_plane_safety", reason: "Eierens «tilbakekall alt» må nå ALLE tenanter, også eksterne orger: en nødbrems som hoppet over en org ville vært verre enn ingen." },
  { file: "modules/watchdog/src/watchdog.ts", symbol: "listAllTenantIds", count: 1, class: "control_plane_observability", reason: "Vakthunden teller utløpte leaser i HVER tenant for å se hengte jobber; en ekstern orgs hengte jobb skal fortsatt synes." }
];

describe("WP-MC9 vakt: inventaret av tenant-oppramsinger (A3)", () => {
  const files = productionSourceFiles();
  const all: TenantEnumeration[] = files.flatMap((file) => scanTenantEnumerations(file, readRepoFile(file)));
  const uncovered = all.filter((e) => !e.covered);

  it("sveipene bruker planleggeren: alle 24 sveipoppramsinger er dekket av sweepTargets, i sveipenes egne filer", () => {
    const covered = all.filter((e) => e.covered);
    expect(covered).toHaveLength(24);
    const registryFns = new Set([...SWEEP_REGISTRY.values()].map((row) => row.fn));
    for (const e of covered) expect(registryFns.has(e.container), `${e.file}:${e.line}: oppramsingen i ${e.container} er dekket men ligger ikke i en registrert fan-out-funksjon`).toBe(true);
  });

  it("hver ikke-dekket oppramsing er en kjent kontrollplan-flate (med klasse og begrunnelse); en NY feller testen", () => {
    const groups = new Map<string, TenantEnumeration[]>();
    for (const e of uncovered) groups.set(`${e.file}|${e.symbol}`, [...(groups.get(`${e.file}|${e.symbol}`) ?? []), e]);
    for (const [key, found] of groups) {
      const entry = CONTROL_PLANE_ALLOWLIST.find((a) => `${a.file}|${a.symbol}` === key);
      expect(entry, `NY tenant-oppramsing utenfor sweepTargets: ${found.map((e) => `${e.file}:${e.line} (${e.symbol} i ${e.container})`).join(", ")}. Et sveip går gjennom sweepTargets og får en registerrad; en kontrollplan-flate legges i CONTROL_PLANE_ALLOWLIST med klasse og begrunnelse.`).toBeDefined();
      expect(found.length, `${key}: antall oppramsinger endret seg`).toBe(entry?.count);
    }
  });

  it("allowlisten er nøyaktig (ingen foreldreløs oppføring), og hver oppføring har en lukket klasse og en begrunnelse", () => {
    const present = new Set(uncovered.map((e) => `${e.file}|${e.symbol}`));
    for (const entry of CONTROL_PLANE_ALLOWLIST) {
      expect(present.has(`${entry.file}|${entry.symbol}`), `allowlisten har en foreldreløs oppføring: ${entry.file} ${entry.symbol}`).toBe(true);
      expect(CONTROL_PLANE_CLASSES).toContain(entry.class);
      expect(entry.reason.length, `${entry.file}: begrunnelsen er for kort`).toBeGreaterThan(40);
    }
    expect(new Set(CONTROL_PLANE_ALLOWLIST.map((e) => `${e.file}|${e.symbol}`)).size).toBe(CONTROL_PLANE_ALLOWLIST.length);
    expect(uncovered).toHaveLength(CONTROL_PLANE_ALLOWLIST.reduce((sum, e) => sum + e.count, 0));
  });
});

describe("WP-MC9 vakt: installasjonen av org-runtime (A2)", () => {
  const files = productionSourceFiles();

  it("kun wiring-modulen (del b) kaller installOrgRuntime i produksjonskode; selve definisjonen i core er ikke et kall", () => {
    const calls = files.flatMap((file) => scanInstallCalls(file, readRepoFile(file)));
    const outside = calls.filter((c) => c.file !== WIRING_MODULE);
    expect(outside, `installOrgRuntime kalles utenfor ${WIRING_MODULE}: ${outside.map((c) => `${c.file}:${c.line}`).join(", ")}`).toEqual([]);
  });

  it("main.ts, worker-main.ts og gateway.ts installerer ikke runtime direkte (de går via wiring-modulen i del b)", () => {
    for (const file of [MAIN, "apps/api/src/worker-main.ts", "apps/api/src/gateway.ts"]) {
      if (!files.includes(file)) continue;
      expect(scanInstallCalls(file, readRepoFile(file)), file).toEqual([]);
    }
  });
});

describe("WP-MC9 vakt: kontekstinngangen `runInOrgRuntime` er intern (fiksrunde 1, F4)", () => {
  const files = productionSourceFiles();
  const uses: NamedUse[] = files.flatMap((file) => scanNamedUses(file, readRepoFile(file), "runInOrgRuntime"));

  it("skanneren ser både definisjonen og den ene brukeren (ikke en blind skanning som består)", () => {
    expect(files).toContain(SCOPE_MODULE);
    expect(files).toContain(INSTALL_MODULE);
    expect(uses.filter((use) => use.file === SCOPE_MODULE)).toHaveLength(1);
    expect(uses.filter((use) => use.file === INSTALL_MODULE)).toHaveLength(3);
  });

  it("funksjonen er deklarert NØYAKTIG ett sted (scope.ts), og INGEN annen produksjonsfil enn install.ts kaller, importerer, reeksporterer, aliaser eller sender den videre", () => {
    expect(uses.filter((use) => use.kind === "declaration").map((use) => use.file)).toEqual([SCOPE_MODULE]);
    const foreign = uses.filter((use) => use.kind !== "declaration" && use.file !== INSTALL_MODULE);
    expect(
      foreign,
      `runInOrgRuntime brukes utenfor ${INSTALL_MODULE}: ${foreign.map((use) => `${use.file}:${use.line} (${use.kind} i ${use.container})`).join(", ")}. En org-kontekst settes KUN av inOrgRuntime-kroken etter planleggerens avgjørelse; en annen inngang kunne latt kode velge en org uten den.`
    ).toEqual([]);
  });

  it("i install.ts: én import og NØYAKTIG to kall, begge inne i `inOrgRuntime` (observe- og enforce-grenen)", () => {
    const inInstall = uses.filter((use) => use.file === INSTALL_MODULE);
    expect(inInstall.map((use) => use.kind)).toEqual(["module", "call", "call"]);
    for (const call of inInstall.filter((use) => use.kind === "call")) expect(call.container, `${call.file}:${call.line}`).toBe("inOrgRuntime");
  });

  it("`@jarvis/core` eksporterer den ikke (heller ikke via `export *`), mens de øvrige navnene fra scope.ts og krokene er der", () => {
    const names = Object.keys(coreExports);
    expect(names).not.toContain("runInOrgRuntime");
    for (const name of ["OrgRuntimeError", "isOrgRuntimeError", "currentOrgRuntime", "createOrgRuntime", "installOrgRuntime", "inOrgRuntime", "sweepTargets"]) expect(names, name).toContain(name);
  });
});
