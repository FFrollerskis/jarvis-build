import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  AgentProfileSchema,
  BRIEFING_JOBS,
  CI_SITUATION_STAGES,
  CI_SOURCE_MAP,
  MAINTENANCE_JOBS,
  MUTATING_AGENT_PROFILES,
  OMISSION_STAGES,
  READONLY_AGENT_PROFILES,
  TASK_FAMILIES,
  type CiSourceDef,
  type FactOriginDef,
  type TaskFamilyFactName
} from "@jarvis/contracts";
import { collectRepoFacts, loadProgramData } from "../../../packages/contracts/src/program/fs-loader.ts";

/**
 * WP-CI0 K4/K5 (repo-vakt): kilde-/oppbevaringskartet og oppgavefamiliene mot det VIRKELIGE repoet. Hver påstand i kartet er maskinsjekket mot den ene kilden som kan avgjøre den: programindeksen (eier og tabell),
 * migrasjonene (kolonner, CHECK-lister), oppbevaringskoden (dager), sletteplanen og d395-dekningsvakten (sletteflate), og `apps/api/src/main.ts` (DailyScheduler-jobbene). En ny jobb, tabell, kolonne-påstand eller familie
 * uten en bevisst endring i kartet feller testen. Ren filtesting (ingen DB).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const data = loadProgramData(ROOT);
const facts = collectRepoFacts(ROOT, data.manifest);
const owners = new Map<string, string>(data.components.flatMap((c) => c.state_store.tables.map((t) => [t, c.component_id] as const)));
const component = (id: string) => data.components.find((c) => c.component_id === id);
const tableSources = CI_SOURCE_MAP.filter((s): s is CiSourceDef & { kind: "table" } => s.kind === "table");

/** Alle strengliteraler i en kildefil (TypeScript-parseren; ikke regex). */
function stringLiterals(path: string): Set<string> {
  const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Jobbnavnene i `new DailyScheduler(pool, "<navn>", ...)`; standardjobben (uten navn) er `daily-brief`. En ikke-literal jobbnavn-parameter returneres som `(uttrykk)`. */
function schedulerJobs(path: string, defaultJob: string): string[] {
  const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
  const jobs: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "DailyScheduler") {
      const name = node.arguments?.[1];
      jobs.push(name === undefined ? defaultJob : ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : "(uttrykk)");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return jobs;
}

/** Verdiene i en `CHECK (<kolonne> IN ('a','b',...))` i en migrasjon. */
function checkList(migration: string, column: string): string[] {
  const sql = read(`modules/core/src/db/migrations/${migration}`);
  const m = new RegExp(`${column}\\s+text[^,]*?CHECK\\s*\\(\\s*${column}\\s+IN\\s*\\(([^)]*)\\)`, "s").exec(sql);
  if (m === null) throw new Error(`fant ikke CHECK-listen for ${column} i ${migration}`);
  return [...(m[1] as string).matchAll(/'([^']*)'/g)].map((x) => x[1] as string);
}

describe("kilder: hver tabellkilde finnes i programindeksen hos riktig eier, og kolonnepåstandene stemmer med migrasjonene", () => {
  it("syv tabellkilder og én planlagt: eier i kartet = eier i indeksen; tabellen finnes i migrasjonene", () => {
    expect(tableSources.map((s) => s.ref).sort()).toEqual(["events", "incidents", "messages", "scheduler_state", "situation_signal_log", "tasks", "tool_executions"]);
    for (const s of tableSources) {
      expect(owners.get(s.ref), `${s.id}: eier i indeksen`).toBe(s.owner_component);
      expect(facts.tables.has(s.ref), `${s.id}: i migrasjonene`).toBe(true);
    }
  });

  it("den planlagte kilden leverer ikke ennå (komponenten er ikke koblet), og de lokale forpliktelsestabellene er IKKE kilder (JX eier forpliktelsene)", () => {
    // NØYAKTIG tilstand per planlagt kilde: JX-kjernen er bygget, men ukoblet (ingen produsent). Kobles den, må kildekartet (kind/fact_model) revideres her.
    const expectedState: Record<string, string> = { "jx.commitments": "built_unwired" };
    for (const s of CI_SOURCE_MAP.filter((x) => x.kind === "planned")) {
      const c = component(s.ref);
      expect(c, s.id).toBeDefined();
      expect(c?.runtime_state, s.id).toBe(expectedState[s.ref]);
      expect(s.owner_component, s.id).toBe(s.ref);
    }
    const refs = new Set(CI_SOURCE_MAP.map((s) => s.ref));
    for (const local of ["commitments", "business_open_loops", "comms_meeting_commitments", "finance_recurring_commitments"]) expect(refs.has(local), local).toBe(false);
  });

  it("alle kolonner kartet nevner finnes i tabellen; tenant-skopede kilder har tenant_id som scope; scheduler_state har ingen tenant_id", () => {
    for (const s of tableSources) {
      const columns = new Set(facts.tables.get(s.ref)?.columns ?? []);
      for (const list of [s.scope_columns, s.ref_columns, s.feature_columns, s.raw_columns]) for (const c of list) expect(columns.has(c), `${s.ref}.${c}`).toBe(true);
      if (s.erasure === "not_tenant_scoped") expect(columns.has("tenant_id"), s.ref).toBe(false);
      else {
        expect(s.scope_columns, s.ref).toContain("tenant_id");
        expect(columns.has("tenant_id"), s.ref).toBe(true);
      }
    }
  });

  /** Kolonnene som BEVISST ikke er klassifisert (aldri lest av HF6: standard avslag): driftsmetadata uten læringsverdi. En NY kolonne i en kilde feller testen til den er klassifisert (scope, ref, feature eller rå) eller ført her. */
  /** WP-SECFIX5 (migrasjon 304): `messages.tainted/taint_sources/spoken` er proveniens (sikkerhetsmetadata), ikke læringsdata - standard avslag til CI-/HF6-eieren BEVISST gjør dem til features (det endrer kontrakten `task-family.ts`). */
  /** WP-SECFIX5b (migrasjon 314): `messages.context_reset` er samtalestyring (kontekstgrensen), ikke læringsdata - samme standard avslag. */
  /** WP-SECFIX16 (migrasjon 315): `messages.channel/connector_data/turn_restricted` er nivå- og kanalmetadata (personvern), ikke læringsdata - samme standard avslag. */
  /** WP-SECFIX21 (migrasjon 318): `messages.turn_pending` er en intern mellomtilstand for turen og `messages.unsettled_context` et personvernmerke, ikke læringsdata - samme standard avslag. */
  /** WP-SECFIX25 (migrasjon 319): `tool_executions.keyless_fingerprint` er et avtrykk av parametrene (kan gjettes ut fra innholdet) og `keyless_block_unverified` er ren driftstilstand - standard avslag. */
  const DELIBERATELY_UNREAD: Readonly<Record<string, readonly string[]>> = { events: ["seq", "source", "tx_id"], incidents: ["created_at", "updated_at"], messages: ["channel", "connector_data", "context_reset", "spoken", "taint_sources", "tainted", "turn_pending", "turn_restricted", "unsettled_context"], scheduler_state: ["claimed_by"], tasks: ["lease_expires_at"], tool_executions: ["keyless_block_unverified", "keyless_fingerprint"] };
  const unlistedOf = (def: Pick<CiSourceDef, "scope_columns" | "ref_columns" | "feature_columns" | "raw_columns">, columns: readonly string[]): string[] => {
    const listed = new Set([...def.scope_columns, ...def.ref_columns, ...def.feature_columns, ...def.raw_columns]);
    return columns.filter((c) => !listed.has(c)).sort();
  };

  it("hver kolonne i hver kilde er klassifisert (scope, ref, feature eller rå) eller står bevisst som ikke lest: en ny kolonne krever en bevisst endring", () => {
    for (const s of tableSources) expect(unlistedOf(s, facts.tables.get(s.ref)?.columns ?? []), s.ref).toEqual([...(DELIBERATELY_UNREAD[s.ref] ?? [])].sort());
    expect(Object.keys(DELIBERATELY_UNREAD).every((t) => tableSources.some((s) => s.ref === t))).toBe(true);
  });

  it("selvtest: en kolonne som ikke er klassifisert, eller som fjernes fra klassifiseringen, blir funnet", () => {
    const def = { scope_columns: ["tenant_id"], ref_columns: ["id"], feature_columns: ["status"], raw_columns: ["body"] };
    expect(unlistedOf(def, ["tenant_id", "id", "status", "body"])).toEqual([]);
    expect(unlistedOf(def, ["tenant_id", "id", "status", "body", "ny_kolonne"])).toEqual(["ny_kolonne"]);
    expect(unlistedOf({ ...def, raw_columns: [] }, ["tenant_id", "id", "status", "body"])).toEqual(["body"]);
    expect(unlistedOf({ ...def, scope_columns: [] }, ["tenant_id", "id", "status", "body"])).toEqual(["tenant_id"]);
  });

  it("kolonner som bærer scope (tenant, minneområde, person, økt, oppgave) er scope eller ref, aldri feature, rå eller uklassifisert", () => {
    const SCOPE_NAMES = ["tenant_id", "memory_space_id", "person_id", "owner_person_id", "session_id", "task_id"];
    let checked = 0;
    for (const s of tableSources) {
      const columns = facts.tables.get(s.ref)?.columns ?? [];
      for (const name of SCOPE_NAMES.filter((n) => columns.includes(n))) {
        expect([...s.scope_columns, ...s.ref_columns], `${s.ref}.${name}`).toContain(name);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(15);
  });

  it("det som er rått innhold i kildene er faktisk innholdskolonner (tekst/JSON), ikke ID-er: stikkprøve mot migrasjonene", () => {
    const definition = (t: string): string => facts.tables.get(t)?.definition_text ?? "";
    expect(definition("messages")).toMatch(/content\s+text/i);
    expect(definition("events")).toMatch(/payload\s+jsonb/i);
    expect(definition("situation_signal_log")).toMatch(/facts\s+jsonb/i);
    expect(definition("tool_executions")).toMatch(/before_state/i);
    expect(definition("tasks")).toMatch(/goal\s+text/i);
  });

  /** Kolonnenavnene som ville gjort et faktum til en KOLONNE i en kilde (F2): finnes en slik kolonne, må kartet si `column`; finnes den ikke, må kartet IKKE si `column`. */
  const FACT_COLUMN_NAMES: Readonly<Record<TaskFamilyFactName, readonly string[]>> = {
    job_name: ["job_name"],
    agent_profile: ["agent_profile"],
    action_class: ["action_class", "capability_class"],
    tool_name: ["tool_id", "tool_name"],
    action: ["action"],
    situation_stage: ["stage_after", "situation_stage"],
    memory_space: ["memory_space_id", "memory_space"],
    data_sensitivity: ["data_sensitivity", "sensitivity", "sensitivity_level", "classification"],
    restricted: ["restricted"]
  };
  /** Opprinnelsespåstandene mot en kildes virkelige kolonner. Tom liste = alle påstander stemmer. */
  const factOriginProblems = (def: CiSourceDef, columns: readonly string[]): string[] => {
    const out: string[] = [];
    const have = new Set(columns);
    for (const [name, origin] of Object.entries(def.fact_model.origins) as Array<[TaskFamilyFactName, FactOriginDef]>) {
      const named = FACT_COLUMN_NAMES[name].filter((c) => have.has(c));
      if (origin.origin === "column") {
        if (origin.column === undefined || !have.has(origin.column)) out.push(`${def.id}.${name}: påstår kolonnen ${origin.column ?? "(ingen)"}, men den finnes ikke i tabellen`);
        else if (![...def.scope_columns, ...def.ref_columns, ...def.feature_columns].includes(origin.column)) out.push(`${def.id}.${name}: kolonnen ${origin.column} er ikke klassifisert som scope, ref eller feature (en rå kolonne leses aldri som et faktum)`);
      } else {
        if (named.length > 0) out.push(`${def.id}.${name}: kilden HAR kolonnen ${named.join(", ")}, men kartet sier ${origin.origin} (skal være column)`);
        if (origin.origin === "derived_in_flight" && (origin.column === undefined || !def.raw_columns.includes(origin.column))) out.push(`${def.id}.${name}: derived_in_flight skal peke på en RÅ kolonne i kilden`);
      }
    }
    return out;
  };

  it("F2: hver kilde har en faktamodell, og opprinnelsespåstandene stemmer med migrasjonene i begge retninger (kolonne finnes og er klassifisert; ingen kolonne finnes bak en producer_supplied-påstand); ingen kilde har en sensitivitetskolonne", () => {
    for (const s of tableSources) expect(factOriginProblems(s, facts.tables.get(s.ref)?.columns ?? []), s.id).toEqual([]);
    for (const s of tableSources) {
      const columns = facts.tables.get(s.ref)?.columns ?? [];
      for (const c of FACT_COLUMN_NAMES.data_sensitivity) expect(columns, `${s.ref} har en sensitivitetskolonne (${c}): oppdater faktamodellen`).not.toContain(c);
    }
    // De tre faktaene som FINNES som kolonner (og bare de): minneområde i signalloggen og hendelsene, restricted i meldingene, verktøy og handling i verktøyutførelsene, trinn i signalloggen, jobbnavn i planleggeren.
    const columnOrigins = tableSources.flatMap((s) => Object.entries(s.fact_model.origins).filter(([, o]) => o?.origin === "column").map(([name, o]) => `${s.id}.${name}=${o?.column}`)).sort();
    expect(columnOrigins).toEqual(
      ["incidents.memory_space=memory_space_id", "messages.restricted=restricted", "scheduler_state.job_name=job_name", "situation_signal_log.memory_space=memory_space_id", "situation_signal_log.situation_stage=stage_after", "tool_executions.action=action", "tool_executions.tool_name=tool_id"].sort()
    );
  });

  it("F2 selvtest: en påstand som ikke stemmer med tabellen blir funnet (en ny kolonne for minneområde i messages, en sensitivitetskolonne, en påstått kolonne som ikke finnes, en rå eller uklassifisert kolonne)", () => {
    const messages = CI_SOURCE_MAP.find((s) => s.id === "messages") as CiSourceDef;
    const real = facts.tables.get("messages")?.columns ?? [];
    expect(factOriginProblems(messages, real)).toEqual([]);
    expect(factOriginProblems(messages, [...real, "memory_space_id"])).toEqual([expect.stringContaining("messages.memory_space: kilden HAR kolonnen memory_space_id")]);
    expect(factOriginProblems(messages, [...real, "data_sensitivity"])).toEqual([expect.stringContaining("messages.data_sensitivity: kilden HAR kolonnen data_sensitivity")]);
    expect(factOriginProblems(messages, real.filter((c) => c !== "restricted"))).toEqual([expect.stringContaining("messages.restricted: påstår kolonnen restricted, men den finnes ikke")]);
    const tasks = CI_SOURCE_MAP.find((s) => s.id === "tasks") as CiSourceDef;
    expect(factOriginProblems({ ...tasks, raw_columns: tasks.raw_columns.filter((c) => c !== "contract") }, facts.tables.get("tasks")?.columns ?? []).length).toBeGreaterThan(0);
    const situation = CI_SOURCE_MAP.find((s) => s.id === "situation_signal_log") as CiSourceDef;
    expect(factOriginProblems({ ...situation, feature_columns: situation.feature_columns.filter((c) => c !== "stage_after") }, facts.tables.get("situation_signal_log")?.columns ?? [])).toEqual([expect.stringContaining("situation_signal_log.situation_stage: kolonnen stage_after er ikke klassifisert")]);
  });

  it("ingen rå kolonne er lesbar for HF6 (mayReadColumn), og ingen feature-/ref-kolonne har et navn som røper innhold", () => {
    for (const s of tableSources) {
      for (const c of [...s.ref_columns, ...s.feature_columns, ...s.scope_columns]) expect(s.raw_columns, `${s.ref}.${c}`).not.toContain(c);
      for (const c of [...s.feature_columns, ...s.ref_columns]) expect(c, `${s.ref}.${c}`).not.toMatch(/^(content|body|text|payload|message|prompt|goal|result|title|facts|contract|email|phone|name)$/);
    }
  });

  it("familienes eier er eieren av tabellene de leser (indeksen), og ci.experience-ledger avhenger av eierne av ALLE kildene (passiv projektor)", () => {
    for (const f of TASK_FAMILIES) {
      for (const r of f.source_refs.filter((x) => x.kind === "table")) expect(owners.get(r.ref), `${f.id} -> ${r.ref}`).toBe(f.owner_component);
      expect(component(f.owner_component), f.id).toBeDefined();
    }
    const deps = new Set(component("ci.experience-ledger")?.dependencies.map((d) => d.component_id));
    for (const s of CI_SOURCE_MAP) expect(deps.has(s.owner_component), `ci.experience-ledger mangler avhengighet til ${s.owner_component} (${s.id})`).toBe(true);
  });
});

describe("oppbevaring: dagens vinduer står i koden (kartet er ikke en anbefaling)", () => {
  it("180 dager for ferdige verktøyutførelser og 90 for planlegger-tilstand (oppryddingsfunksjonen), med gulv på 30 dager", () => {
    const code = read("modules/core/src/services/operational-retention.ts");
    expect(code).toMatch(/opts\.toolExecutionsDays \?\? 180/);
    expect(code).toMatch(/opts\.schedulerDays \?\? 90/);
    const sql = read("modules/core/src/db/migrations/073_operational_retention.sql");
    expect(sql).toMatch(/aldri under 30 dager/);
    expect(sql).toMatch(/unverified.*slettes aldri/s);
    expect(CI_SOURCE_MAP.find((s) => s.id === "tool_executions")?.retention).toMatchObject({ kind: "days", days: 180 });
    expect(CI_SOURCE_MAP.find((s) => s.id === "scheduler_state")?.retention).toMatchObject({ kind: "days", days: 90 });
  });

  it("30 dager (7 til 365) for signalloggen, og oppryddingen finnes", () => {
    const code = read("modules/situations/src/signal-log.ts");
    expect(code).toMatch(/DEFAULT_SIGNAL_LOG_RETENTION_DAYS = 30\b/);
    expect(code).toMatch(/SIGNAL_LOG_RETENTION_BOUNDS = \{ min: 7, max: 365 \}/);
    expect(code).toMatch(/DELETE FROM situation_signal_log WHERE/);
    expect(CI_SOURCE_MAP.find((s) => s.id === "situation_signal_log")?.retention).toMatchObject({ kind: "days", days: 30 });
  });

  it("kildene uten automatisk sletting har heller ingen oppryddingskode: ingen DELETE mot dem i produktkode utenfor sletteplanen og oppryddingsfunksjonen", () => {
    const sql = read("modules/core/src/db/migrations/073_operational_retention.sql");
    const pruned = new Set([...sql.matchAll(/DELETE FROM (\w+)\s/g)].map((m) => m[1] as string));
    for (const s of tableSources.filter((x) => x.retention.kind === "none_owner_decision")) expect(pruned.has(s.ref), `${s.ref} i prune_operational_data`).toBe(false);
    for (const s of tableSources.filter((x) => x.retention.kind === "days")) {
      if (s.ref !== "situation_signal_log") expect(pruned.has(s.ref), `${s.ref} i prune_operational_data`).toBe(true);
    }
  });
});

describe("sletteflate: hver kilde peker på det som faktisk finnes i sletteplanen og d395-dekningsvakten", () => {
  const planLiterals = stringLiterals("modules/erasure/src/plan.ts");
  const d395 = read("modules/erasure/test/d395-erasure-coverage.test.ts");
  const block = /const BASELINE_REASON: Record<string, string> = \{([\s\S]*?)\n\};/.exec(d395);
  const baseline = new Map<string, string>([...(block?.[1] ?? "").matchAll(/^\s*([a-z][a-z0-9_]*):\s*"([A-Z_]+)"/gm)].map((m) => [m[1] as string, m[2] as string]));

  it("vakten leser faktisk planen og baselinen (ikke vakuøs)", () => {
    expect(planLiterals.size).toBeGreaterThan(50);
    expect(baseline.size).toBeGreaterThan(20);
    expect(baseline.get("audit_events")).toBe("APPEND_ONLY_EVIDENCE");
  });

  /** Plan-rader der planen tømmer raden i stedet for å slette den: tabellen navngis bare i en bokstavelig `UPDATE <tabell> SET` (skrivevakten krever bokstavelig SQL). */
  const CLEARED_IN_PLAN: ReadonlySet<string> = new Set(["tasks"]);
  const handledByPlan = (table: string): boolean =>
    CLEARED_IN_PLAN.has(table) ? [...planLiterals].some((l) => l.startsWith(`UPDATE ${table} SET `)) : planLiterals.has(table);

  it("plan_row: tabellen er en eksakt streng i sletteplanen; append_only_debt og operational_debt: ført som gjeld i d395 og IKKE i planen; not_tenant_scoped: ingen tenant_id", () => {
    for (const s of tableSources) {
      switch (s.erasure) {
        case "plan_row":
          expect(handledByPlan(s.ref), `${s.ref} i plan.ts`).toBe(true);
          expect(baseline.has(s.ref), `${s.ref} skal ikke også stå som gjeld`).toBe(false);
          break;
        case "append_only_debt":
          expect(baseline.get(s.ref), `${s.ref} i d395-baselinen`).toBe("APPEND_ONLY_EVIDENCE");
          expect(planLiterals.has(s.ref), `${s.ref} står ikke i plan.ts`).toBe(false);
          break;
        case "operational_debt":
          expect(baseline.get(s.ref), `${s.ref} i d395-baselinen`).toBe("OPERATIONAL");
          expect(planLiterals.has(s.ref), `${s.ref} står ikke i plan.ts`).toBe(false);
          break;
        case "not_tenant_scoped":
          expect(facts.tables.get(s.ref)?.columns.includes("tenant_id"), s.ref).toBe(false);
          break;
        default:
          throw new Error(`uventet sletteflate for tabellkilde ${s.id}: ${s.erasure}`);
      }
    }
  });

  it("d395 er den EKTE vakten for ci_*-tabeller: en ny tenant-tabell uten plan-rad feller den (derfor trenger ikke kartet å gjette for CI1a)", () => {
    expect(d395).toMatch(/Dekningsvakt|BASELINE/);
    expect(d395).toMatch(/tenant_id/);
  });
});

describe("oppgavefamilier mot koden", () => {
  it("DailyScheduler-jobbene i main.ts er nøyaktig oppsummerings- og vedlikeholdsjobbene (ny jobb krever bevisst klassifisering), og standardjobben heter daily-brief", () => {
    expect(read("modules/tool-gateway/src/scheduler.ts")).toMatch(/DAILY_BRIEF_JOB_NAME = "daily-brief"/);
    const jobs = schedulerJobs("apps/api/src/main.ts", "daily-brief");
    expect(jobs.length).toBe(29); // 28 -> 29: WP-EV11 (`evolution-outcome-ledger-sweep`, kun registrert med JARVIS_EV_OUTCOME_LEDGER=on; klassifisert som vedlikeholdsjobb)
    expect(jobs).not.toContain("(uttrykk)");
    expect(new Set(jobs).size).toBe(29);
    expect([...jobs].sort()).toEqual([...BRIEFING_JOBS, ...MAINTENANCE_JOBS].sort());
  });

  it("selvtest: jobbskanneren ser en ny jobb, et uttrykk som jobbnavn og standardjobben", () => {
    const probe = "apps/api/src/main.ts";
    expect(schedulerJobs(probe, "daily-brief")).toContain("daily-brief");
    // Samme AST-funksjon på syntetisk kilde: bevis for at en ukjent jobb og en dynamisk jobb vises.
    const source = ts.createSourceFile("x.ts", 'new DailyScheduler(pool); new DailyScheduler(pool, "ny-jobb", 1); new DailyScheduler(pool, name, 1);', ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) {
        const a = node.arguments?.[1];
        found.push(a === undefined ? "daily-brief" : ts.isStringLiteral(a) ? a.text : "(uttrykk)");
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toEqual(["daily-brief", "ny-jobb", "(uttrykk)"]);
  });

  it("agentprofilene i kartet er nøyaktig profilene kontrakten kjenner, og trinnene er signalmotorens CHECK-liste", () => {
    expect([...READONLY_AGENT_PROFILES, ...MUTATING_AGENT_PROFILES].sort()).toEqual([...AgentProfileSchema.options].sort());
    expect(checkList("139_situation_signals.sql", "stage_after")).toEqual([...CI_SITUATION_STAGES]);
    expect([...OMISSION_STAGES, "act", "act_notify", "escalate"].sort()).toEqual([...CI_SITUATION_STAGES].sort());
  });

  it("sjekkelisteparseren er ikke vakuøs: den finner minneområdene i en annen migrasjon", () => {
    expect(checkList("139_situation_signals.sql", "memory_space_id")).toEqual(["personal", "business", "project", "health", "home", "guest", "shared"]);
    expect(() => checkList("139_situation_signals.sql", "finnes_ikke")).toThrow(/fant ikke/);
  });
});
