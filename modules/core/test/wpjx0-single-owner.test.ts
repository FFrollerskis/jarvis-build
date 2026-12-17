import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardedSkipFindings } from "../../../ops/acceptance/test/skip-guard.mjs";
import { collectRepoFacts, loadProgramData } from "../../../packages/contracts/src/program/fs-loader.ts";
import { runProgramIndex } from "../../../packages/contracts/src/program/run.ts";
import { scanProgramIndex } from "../../../packages/contracts/src/program/scan.ts";
import { ROOT, readJsonFile } from "./fixtures/wpjx0-matrix-lib.ts";
import {
  PINNED_FUNCTIONS, PINNED_PROHIBITIONS, jxRuleViolations, loadShards, loadSingleOwner, multiOwnerFindings, overlapViolations, singleOwnerProblems,
  type ActivationLike, type Shard, type SingleOwner
} from "./fixtures/wpjx0-owner-lib.ts";

/**
 * WP-JX0 (HF5 JX-0, K4, G-02/JX0-04, D-JX-02/16/17/18, NTB-01..05): SINGLE-OWNER-PORTEN. `config/continuity/single-owner.json` knytter hver «ett av hvert»-funksjon til NØYAKTIG én kanonisk eierkomponent i programindeksen.
 * En jx.*-skjerv UTVIDER eieren: den overlapper den aldri (tabeller, tjenester, kodestier, kontraktfiler, hendelser), og den navngir ingen parallell kjerne. NTB-01..05 er negative tester: en fabrikkert skjerv per forbud feiler.
 * Skannerens `*_multi_owner`-regler kjøres KUN for disse eierne og jx.*-skjervene (hele skanneren strammes ikke: andre pakker legger til moduler parallelt). Alt er DORMANT: ingen kjøretidskode leser fila.
 */
const so = loadSingleOwner();
const shards = loadShards();
const ids = new Set(shards.map((s) => s.component_id));
const activation = readJsonFile(join(ROOT, "config/continuity/activation.json")) as ActivationLike;
const ownerIds = new Set(so.functions.flatMap((f) => (f.owner_component === null ? [] : [f.owner_component])));
const jxIds = new Set([...ids].filter((id) => id.startsWith("jx.")));

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const has = (xs: string[], needle: string): boolean => xs.some((x) => x.includes(needle));
function shard(id: string, over: Partial<Shard> & { tables?: string[]; planned?: string[]; services?: string[]; files?: string[] } = {}): Shard {
  const { tables = [], planned = [], services = [], files = [], ...rest } = over;
  return {
    component_id: id, kind: "planned", runtime_state: "planned", canonical_owner: { subsystem: "JX-3" }, contract: { files: [] }, code_paths: [],
    state_store: { tables, planned_tables: planned, runtime_tables: [], services, files }, events_out: [], dependencies: [], risk: { max_action_class: "none" }, ...rest
  };
}
const OWNER = shard("core.owner", { kind: "module", runtime_state: "active", tables: ["owner_rows"], services: ["owner-svc"], code_paths: ["modules/owner"], contract: { files: ["modules/owner/src/index.ts"] }, files: ["config/owner.json"], events_out: [{ type: "OwnerEvent" }] });
const OWNERS = new Set(["core.owner"]);

describe("single-owner.json: strengt skjema og nøyaktig én eier per funksjon (virkelige data)", () => {
  it("ingen formfeil: pinnet funksjonssett, nøyaktig én eier eller ett dokumentert hull per funksjon, eierne finnes i indeksen", () => {
    expect(singleOwnerProblems(so, ids)).toEqual([]);
    expect(so.functions.map((f) => f.id)).toEqual([...PINNED_FUNCTIONS]);
    expect(so.prohibitions.map((p) => p.id)).toEqual([...PINNED_PROHIBITIONS]);
  });
  it("hver funksjon har nøyaktig én eier, og de eneste hullene er dokumentert (EV-15 mangler skjerv)", () => {
    const gaps = so.functions.filter((f) => f.owner_component === null).map((f) => f.id);
    expect(gaps).toEqual(["goal_hierarchy"]);
    const owned = so.functions.filter((f) => f.owner_component !== null);
    expect(owned).toHaveLength(13);
    expect(new Set(owned.map((f) => f.owner_component)).size).toBe(13);
  });
  it("positiv kontroll: indeksen er lest fra det virkelige repoet og alle sju jx.*-skjerver er med", () => {
    expect(ids.size).toBeGreaterThanOrEqual(78);
    for (const id of ["jx.commitments", "jx.control-center", "jx.crm-calls", "jx.impact-ledger", "jx.knowledge-gap-workspace", "jx.resilience", "jx.continuity-audit"]) expect(ids.has(id), id).toBe(true);
    expect(jxIds.size).toBeGreaterThanOrEqual(7);
    expect(ownerIds.size).toBe(13);
  });
});

describe("single-owner.json: selvtest av skjemavakten", () => {
  const base = (): SingleOwner => clone(so);
  it("dobbel eier, manglende eier, ukjent eier, foreldet hull, ukjent og manglende felt, og et endret funksjonssett feller", () => {
    const both = base();
    (both.functions[0] as { owner_gap: string | null }).owner_gap = "samtidig satt med eier gir feil her";
    expect(has(singleOwnerProblems(both, ids), "nøyaktig én av owner_component og owner_gap")).toBe(true);
    const none = base();
    (none.functions[0] as { owner_component: string | null }).owner_component = null;
    expect(has(singleOwnerProblems(none, ids), "nøyaktig én av owner_component og owner_gap")).toBe(true);
    const unknownOwner = base();
    (unknownOwner.functions[0] as { owner_component: string | null }).owner_component = "core.finnes-ikke";
    expect(has(singleOwnerProblems(unknownOwner, ids), "finnes ikke i programindeksen")).toBe(true);
    const stale = base();
    (stale.functions.find((f) => f.id === "goal_hierarchy") as { proposed_owner: string | null }).proposed_owner = "core.policy";
    expect(has(singleOwnerProblems(stale, ids), "hullet er foreldet")).toBe(true);
    const gapNoProposal = base();
    (gapNoProposal.functions.find((f) => f.id === "goal_hierarchy") as { proposed_owner: string | null }).proposed_owner = null;
    expect(has(singleOwnerProblems(gapNoProposal, ids), "krever proposed_owner")).toBe(true);
    const extraKey = base() as unknown as Record<string, unknown>;
    extraKey["ekstra"] = 1;
    expect(has(singleOwnerProblems(extraKey as unknown as SingleOwner, ids), "ukjent felt «ekstra»")).toBe(true);
    const fewer = base();
    fewer.functions.pop();
    expect(has(singleOwnerProblems(fewer, ids), "pinnet")).toBe(true);
    const sameOwnerTwice = base();
    (sameOwnerTwice.functions[1] as { owner_component: string | null }).owner_component = "core.policy";
    expect(has(singleOwnerProblems(sameOwnerTwice, ids), "er eier av flere funksjoner")).toBe(true);
  });
  it("forbud: fjernet regel, ødelagt mønster og eksempler som ikke stemmer feller", () => {
    const fewer = base();
    fewer.prohibitions.splice(2, 1);
    expect(has(singleOwnerProblems(fewer, ids), "forbudene er pinnet")).toBe(true);
    const badRegex = base();
    (badRegex.prohibitions[0] as { table_regex: string }).table_regex = "(";
    expect(has(singleOwnerProblems(badRegex, ids), "gyldig regulært uttrykk")).toBe(true);
    const blockedMisses = base();
    (blockedMisses.prohibitions[3] as { table_regex: string }).table_regex = "^ingenting$";
    expect(has(singleOwnerProblems(blockedMisses, ids), "skal felles av table_regex")).toBe(true);
    const allowedHit = base();
    (allowedHit.prohibitions[4] as { table_regex: string }).table_regex = ".*";
    expect(has(singleOwnerProblems(allowedHit, ids), "skal IKKE felles")).toBe(true);
    const globalBroken = base();
    globalBroken.global_table_regex = "^$";
    expect(has(singleOwnerProblems(globalBroken, ids), "global_table_regex")).toBe(true);
  });
  it("et felt som ikke er et objekt (null, tekst, tall, matrise) gir meldingen «ikke et objekt» uten kast: toppnivå og jx_shape", () => {
    for (const bad of [null, "tekst", 7, [], ["a"]]) {
      expect(singleOwnerProblems(bad as unknown as SingleOwner, ids), JSON.stringify(bad)).toEqual(["single-owner.json: ikke et objekt"]);
      const shape = base() as unknown as Record<string, unknown>;
      shape["jx_shape"] = bad;
      expect(has(singleOwnerProblems(shape as unknown as SingleOwner, ids), "jx_shape: ikke et objekt"), JSON.stringify(bad)).toBe(true);
    }
  });
});

describe("ingen jx.*-skjerv overlapper en eier (virkelige data) og skanneren melder ingen multi-owner for dem", () => {
  it("tabeller, tjenester, kodestier, kontraktfiler, autoritative filer og hendelser: ingen overlapp", () => {
    expect(ownerIds.size).toBe(13);
    expect(overlapViolations(shards, ownerIds)).toEqual([]);
  });
  it("skannerens *_multi_owner / file_multi_owner / runtime_table_conflict gir ingen funn for eierne og jx.*", () => {
    const run = runProgramIndex({ root: ROOT, env: undefined });
    expect(run.counts.components_total).toBeGreaterThanOrEqual(78);
    // Skanneren leser ekte data: tabeller og migrasjoner telles. Kanarifuglen er ikke lenger «det finnes funn»: etter PGA-ENFORCE (WP-ADOPT1b) gir `report` 0 funn, og 0 funn er det riktige svaret.
    expect(run.counts.tables_total).toBeGreaterThan(0);
    expect(run.counts.migrations_total).toBeGreaterThan(0);
    const involved = new Set([...ownerIds, ...jxIds]);
    expect(multiOwnerFindings(run.findings, involved)).toEqual([]);
  });
  it("positiv kontroll (WP-ADOPT1b fiksrunde 2, L-3): en tabell som får en ekstra eier i en KOPI av komponentlisten gir et multi-eier-funn (skanningen og filteret ser et ekte brudd på ekte data)", () => {
    // 0 funn over er bare et bevis hvis skanningen kan gi funn: tellingene der kommer fra repofakta, ikke fra skanningen. Her kjøres skanningen på de EKTE repofaktaene med en kopi av
    // komponentlisten der én tabell har fått en eier til. Koblingen runProgramIndex -> scanProgramIndex (at funnene når `run.findings`) er bevist i packages/contracts/test/program-index-loader.test.ts.
    const data = loadProgramData(ROOT);
    const repo = collectRepoFacts(ROOT, data.manifest);
    const involved = new Set([...ownerIds, ...jxIds]);
    const scan = (components: typeof data.components): string[] => multiOwnerFindings(scanProgramIndex({ manifest: data.manifest, components, repo }), involved);
    // Uendret kopi: ingen multi-eier-funn (kopieringen i seg selv lager ingen).
    expect(scan(clone(data.components))).toEqual([]);
    const copy = clone(data.components);
    const first = copy.find((c) => ownerIds.has(c.component_id) && c.state_store.tables.length > 0);
    const second = copy.find((c) => ownerIds.has(c.component_id) && c.component_id !== first?.component_id);
    expect(first, "en eierkomponent med minst én tabell").toBeDefined();
    expect(second, "en annen eierkomponent").toBeDefined();
    const table = first!.state_store.tables[0]!;
    second!.state_store.tables.push(table);
    const found = scan(copy);
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found.some((f) => f.startsWith("table_multi_owner: ") && f.includes(`tabellen ${table} `) && f.includes(first!.component_id) && f.includes(second!.component_id)), found.join(" | ")).toBe(true);
    // Filteret er ikke det som lager funnet: samme brudd mellom to komponenter utenfor eierne og jx.* plukkes ikke ut.
    expect(multiOwnerFindings(scanProgramIndex({ manifest: data.manifest, components: copy, repo }), new Set(["finnes.ikke"]))).toEqual([]);
  });
  it("selvtest av funn-filteret: en multi-owner-melding som nevner en eier eller jx.*, og bare den, plukkes ut", () => {
    const f = [
      { rule: "table_multi_owner", message: "tabellen t har flere eiere (core.policy, jx.x)" },
      { rule: "file_multi_owner", message: "den autoritative filen f er krevd av flere komponenter (ua.finance, ua.growth): én fil har én eier" },
      { rule: "table_orphan", message: "tabellen t har ingen eier (core.policy)" }
    ];
    expect(multiOwnerFindings(f, new Set(["core.policy", "jx.x"]))).toHaveLength(1);
    expect(multiOwnerFindings(f, new Set(["ua.growth"]))).toHaveLength(1);
    expect(multiOwnerFindings(f, new Set(["core.memory"]))).toEqual([]);
  });
  it("runtime_table_conflict regnes også som multi-owner-funn (O16), og andre regler med samme komponent gjør det ikke", () => {
    const f = [
      { rule: "runtime_table_conflict", message: "tabellen t er både planlagt og kjørende (core.policy, jx.x)" },
      { rule: "dir_uncovered", message: "katalogen modules/x har ingen skjerv (core.policy)" }
    ];
    expect(multiOwnerFindings(f, new Set(["core.policy"]))).toEqual([`runtime_table_conflict: ${f[0]?.message ?? ""}`]);
    expect(multiOwnerFindings(f, new Set(["core.annet"]))).toEqual([]);
  });
});

describe("selvtest: overlapp-vakten feller hver dimensjon (en fabrikkert jx.*-skjerv mot en fabrikkert eier)", () => {
  const run = (jx: Shard): string[] => overlapViolations([OWNER, jx], OWNERS);
  it("en ren jx.*-skjerv gir ingen overlapp (positiv kontroll)", () => {
    expect(run(shard("jx.ren", { tables: ["jx_rows"], planned: ["commitments_main"], services: [], code_paths: ["modules/commitments"], contract: { files: ["modules/commitments/src/index.ts"] }, files: ["config/jx.json"], events_out: [{ type: "JxEvent" }] }))).toEqual([]);
  });
  it("samme tabell, planlagt tabell, runtime-tabell, tjeneste, kontraktfil, autoritativ fil og hendelse feller", () => {
    expect(has(run(shard("jx.a", { tables: ["owner_rows"] })), "tabellen owner_rows")).toBe(true);
    expect(has(run(shard("jx.a", { planned: ["owner_rows"] })), "tabellen owner_rows")).toBe(true);
    const runtime = shard("jx.a");
    runtime.state_store.runtime_tables = ["owner_rows"];
    expect(has(run(runtime), "tabellen owner_rows")).toBe(true);
    expect(has(run(shard("jx.a", { services: ["owner-svc"] })), "tjenesten owner-svc")).toBe(true);
    expect(has(run(shard("jx.a", { contract: { files: ["modules/owner/src/index.ts"] } })), "kontraktfilen")).toBe(true);
    expect(has(run(shard("jx.a", { files: ["config/owner.json"] })), "den autoritative filen")).toBe(true);
    expect(has(run(shard("jx.a", { events_out: [{ type: "OwnerEvent" }] })), "hendelsen OwnerEvent")).toBe(true);
  });
  it("kodesti: lik, nøstet UNDER eierens sti og en forelder OVER eierens sti feller; en søsken-sti med samme prefiks gjør ikke", () => {
    expect(has(run(shard("jx.a", { code_paths: ["modules/owner"] })), "kodestien")).toBe(true);
    expect(has(run(shard("jx.a", { code_paths: ["modules/owner/src/jx-extension.ts"] })), "kodestien")).toBe(true);
    expect(has(run(shard("jx.a", { code_paths: ["modules"] })), "kodestien")).toBe(true);
    expect(run(shard("jx.a", { code_paths: ["modules/owner-extras"] }))).toEqual([]);
  });
  it("overlapp mot en komponent som IKKE er en eier, og en skjerv som ikke er jx.*, feller ikke (porten gjelder kun eierne og jx.*)", () => {
    const other = shard("core.annen", { tables: ["jx_rows"], code_paths: ["modules/commitments"] });
    expect(overlapViolations([OWNER, other, shard("jx.b", { tables: ["jx_rows"], code_paths: ["modules/commitments"] })], OWNERS)).toEqual([]);
    expect(overlapViolations([OWNER, shard("ev.x", { tables: ["owner_rows"] })], OWNERS)).toEqual([]);
  });
});

describe("selvtest: NTB-01..05 som negative tester (en fabrikkert skjerv per forbud feiler)", () => {
  const act: ActivationLike = { phases: { JX3: { activation_requires: ["G01", "G02"] } } };
  const check = (jx: Shard): string[] => jxRuleViolations([jx], so, act);
  it("de virkelige jx.*-skjervene bryter ingen regel (positiv kontroll)", () => {
    expect(jxRuleViolations(shards, so, activation)).toEqual([]);
    expect(check(shard("jx.ren", { planned: [so.prohibitions[0]?.allowed_example ?? "x", "impact_event", "knowledge_gap_request", "crm_import_runs", "identity_profile_versions"] }))).toEqual([]);
  });
  for (const p of ["NTB-01", "NTB-02", "NTB-03", "NTB-04", "NTB-05"]) {
    it(`${p}: en fabrikkert skjerv med en forbudt tabell feiler (både planlagt og eid), og meldingen navngir forbudet`, () => {
      const rule = so.prohibitions.find((x) => x.id === p);
      expect(rule, p).toBeDefined();
      const blocked = rule?.blocked_example ?? "";
      expect(has(check(shard("jx.fab", { planned: [blocked] })), `bryter ${p}`), `${p} planlagt`).toBe(true);
      expect(has(check(shard("jx.fab", { tables: [blocked], kind: "module", runtime_state: "dormant" })), `bryter ${p}`), `${p} eid`).toBe(true);
      expect(check(shard("jx.fab", { planned: [rule?.allowed_example ?? ""] }))).toEqual([]);
    });
  }
  it("NTB-01: også tenants, finance_gateway og memory_db som tabellnavn er forbudt; globalt mønster feller alle åtte kjernenavn", () => {
    for (const t of ["tenants", "tenant_registry", "finance_gateway", "memory_db", "credential_store", "connection_engine", "voice_registry", "memory_store"]) expect(has(check(shard("jx.fab", { planned: [t] })), t), t).toBe(true);
  });
  it("det globale kjernenavn-mønsteret og NTB-reglene virker hver for seg (forsvar i dybden: ett kan ikke skjule at det andre er av)", () => {
    const onlyGlobal: SingleOwner = { ...clone(so), global_table_regex: "(^|_)zzglobal($|_)" };
    const viaGlobal = jxRuleViolations([shard("jx.fab", { planned: ["x_zzglobal"] })], onlyGlobal, act);
    expect(has(viaGlobal, "globalt forbudt mønster")).toBe(true);
    expect(has(viaGlobal, "bryter NTB")).toBe(false);
    const noGlobal: SingleOwner = { ...clone(so), global_table_regex: "^$" };
    const viaNtb = jxRuleViolations([shard("jx.fab", { planned: ["authority_engine"] })], noGlobal, act);
    expect(has(viaNtb, "bryter NTB-01")).toBe(true);
    expect(has(viaNtb, "globalt forbudt mønster")).toBe(false);
  });
  it("NTB-02: kind app/service og compose-tjenester er forbudt for en jx.*-skjerv (nytt dashboard-system)", () => {
    expect(has(check(shard("jx.fab", { kind: "app" })), "kind «app» er forbudt")).toBe(true);
    expect(has(check(shard("jx.fab", { kind: "service" })), "kind «service» er forbudt")).toBe(true);
    expect(has(check(shard("jx.fab", { services: ["jx-ui"] })), "eier compose-tjenester")).toBe(true);
    expect(check(shard("jx.fab", { kind: "module" }))).toEqual([]);
  });
  it("NTB-03 og målhierarkiet: goal_stack, goals, self_models og capability_registry er forbudt", () => {
    for (const t of ["goal_stack", "goals", "self_model", "capability_registry", "goal_engine", "capabilities_store"]) expect(has(check(shard("jx.fab", { planned: [t] })), "NTB-03") || has(check(shard("jx.fab", { planned: [t] })), t), t).toBe(true);
  });
  it("handlingsklasse B, C og D krever aktiveringsporter for skjervens JX-fase; klasse none og A gjør ikke", () => {
    const noGates: ActivationLike = { phases: { JX3: { activation_requires: [] } } };
    for (const cls of ["B", "C", "D"]) {
      expect(has(jxRuleViolations([shard("jx.fab", { risk: { max_action_class: cls } })], so, noGates), "krever aktiveringsporter"), cls).toBe(true);
      expect(jxRuleViolations([shard("jx.fab", { risk: { max_action_class: cls } })], so, act), cls).toEqual([]);
    }
    for (const cls of ["none", "A"]) expect(jxRuleViolations([shard("jx.fab", { risk: { max_action_class: cls } })], so, noGates), cls).toEqual([]);
    expect(has(jxRuleViolations([shard("jx.fab", { risk: { max_action_class: "C" }, canonical_owner: { subsystem: "ukjent fase" } })], so, act), "uten kjent JX-fase")).toBe(true);
    expect(has(jxRuleViolations([shard("jx.fab", { risk: { max_action_class: "C" } })], so, { phases: { JX3: { activation_requires: ["G99"] } } }), "ugyldig port G99")).toBe(true);
  });
  it("regler gjelder kun jx.*: en ikke-JX-skjerv med et forbudt navn er ikke porten sitt anliggende", () => {
    expect(jxRuleViolations([shard("core.annen", { planned: ["authority_engine"] })], so, act)).toEqual([]);
  });
  // L11: navnemønstrene bruker ordgrenser og fanger varianter (entall/flertall, med eller uten understrek): `authority_engines` og `selfmodel_store` slapp tidligere gjennom.
  it("det globale kjernenavn-mønsteret fanger varianter (flertall, uten understrek, innebygd) og slipper vanlige tabellnavn gjennom", () => {
    const g = new RegExp(so.global_table_regex);
    for (const t of ["authority_engines", "selfmodel_store", "self_model_store", "self_models_stores", "policies_registry", "policy_registries", "tenants_store", "credentials_engine", "connections_registry", "memories_store",
      "memory_stores", "voices_engine", "dashboards_registry", "goals_store", "capabilities_registry", "authorityengine", "jx_authority_engine_v2", "x_self_models_stores_y", "authority_registries"]) {
      expect(g.test(t), t).toBe(true);
      expect(has(check(shard("jx.fab", { planned: [t] })), t), `via jx.*: ${t}`).toBe(true);
    }
    for (const t of ["commitments_main", "reminder_deliveries", "call_session", "identity_profile_versions", "impact_event", "knowledge_gap_request", "presence_observation", "time_estimate", "crm_import_runs", "workspace_node", "memory_item_links", "policy_decisions", "capability_claims", "voice_sessions"]) {
      expect(g.test(t), t).toBe(false);
      expect(check(shard("jx.ok", { planned: [t] })), t).toEqual([]);
    }
  });
  it("hver NTB-regel fanger varianter av sitt forbud (flertall, uten understrek) og slipper det tillatte gjennom", () => {
    const blocked: Record<string, string[]> = {
      "NTB-01": ["authority_engines", "policies_registry", "tenants", "tenant_registries", "finance_gateway", "financegateways", "jarvis_core", "jarviscore", "memory_db", "memorydbs", "credentials_store", "memories_engine"],
      "NTB-02": ["dashboard", "dashboards", "dashboard_registry", "admin_dashboards_x", "x_dashboard"],
      "NTB-03": ["self_model", "selfmodels", "selfmodel_store", "goal_stacks", "goalstack", "capability_registry", "capabilities_stores", "goals", "goal_engine", "self_models_registry"],
      "NTB-04": ["experts", "expert_packs", "expertpack", "expert_promotions", "expert_lifecycle", "expertversions", "promotion_pipelines", "promotionqueue", "research_budget", "researchbudgets", "x_expert_registries"],
      "NTB-05": ["blind_import", "blind_imports", "full_merge", "automatic_merge", "automerge", "auto_import", "direct_imports", "bulk_merge", "bulkimport", "crm_blind_import"]
    };
    const allowed: Record<string, string[]> = {
      "NTB-01": ["commitments_main", "memory_item_links", "policy_decisions", "voice_sessions"],
      "NTB-02": ["impact_event", "dash_board_x_unrelated"],
      "NTB-03": ["identity_profile_versions", "capability_claims", "selfish_note"],
      "NTB-04": ["knowledge_gap_request", "expertise_pack_schema_x"],
      "NTB-05": ["crm_import_runs", "crm_import_report", "import_runs_main"]
    };
    for (const p of so.prohibitions) {
      const re = new RegExp(p.table_regex);
      for (const t of blocked[p.id] ?? []) expect(re.test(t), `${p.id} skal felle ${t}`).toBe(true);
      for (const t of allowed[p.id] ?? []) expect(re.test(t), `${p.id} skal slippe ${t}`).toBe(false);
    }
    expect(Object.keys(blocked)).toEqual(so.prohibitions.map((p) => p.id));
  });
  it("singleOwnerProblems feller en funksjon med eier og forslag samtidig (proposed_owner hører bare til hull, O15), og et hull uten forslag", () => {
    const withBoth = clone(so);
    (withBoth.functions.find((f) => f.id === "memory") as { proposed_owner: string | null }).proposed_owner = "ev.noe-annet";
    expect(has(singleOwnerProblems(withBoth, ids), "proposed_owner hører bare til funksjoner med owner_gap")).toBe(true);
    const gapNoProposal = clone(so);
    (gapNoProposal.functions.find((f) => f.id === "goal_hierarchy") as { proposed_owner: string | null }).proposed_owner = null;
    expect(has(singleOwnerProblems(gapNoProposal, ids), "owner_gap krever proposed_owner")).toBe(true);
  });
});

describe("meta-vakt", () => {
  it("ingen av de vaktede testfilene har en deaktivert eller betinget test (de vokter hverandre)", () => {
    expect(guardedSkipFindings(ROOT)).toEqual([]);
  });
});
