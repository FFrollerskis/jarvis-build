import { describe, expect, it } from "vitest";
import { CI_EVENT_CATALOG, CI_SITUATION_STAGES } from "../src/learning-events.ts";
import {
  BRIEFING_JOBS,
  CI_SOURCE_MAP,
  CI_TOOL_TOKEN_FORMAT,
  FINANCE_JOBS,
  HEALTH_JOBS,
  LEARNING_EXCLUDED_SPACES,
  LEARNING_EXCLUDED_TOOL_KEYS,
  LEARNING_EXCLUDED_TOOL_PREFIXES,
  MAINTENANCE_JOBS,
  MUTATING_AGENT_PROFILES,
  OMISSION_STAGES,
  READONLY_AGENT_PROFILES,
  TASK_FAMILIES,
  TASK_FAMILY_IDS,
  TASK_FAMILY_REQUIRED_FACTS,
  TASK_FAMILY_SOURCES,
  UNKNOWN_TASK_FAMILY,
  ciSourceDef,
  classifyTaskFamily,
  mayReadColumn,
  normalizeTaskFamily,
  taskFamilyDef,
  type TaskFamilyDecision,
  type TaskFamilyFactName,
  type TaskFamilyFacts,
  type TaskFamilySource
} from "../src/task-family.ts";

/**
 * WP-CI0 K4/K5: baseline-oppgavefamilier og kilde-/oppbevaringskartet (rene deler). Repo-testene (programindeks, migrasjoner, oppbevaringskode, sletteplan, DailyScheduler-jobbene) ligger i `modules/core/test/wpci0-source-map.test.ts`,
 * og paritetstesten mot verktøygatewayens utvalgslås ligger i `modules/tool-gateway/test/wpci0-restricted-tool-parity.test.ts`.
 * Fiks-runde 1 (F2/F3): faktaene er OBLIGATORISKE per kilde (`TASK_FAMILY_REQUIRED_FACTS`), og en utelatelse eller feil type gir aldri læring.
 */
const ELIGIBLE = ["scheduled.briefing", "agent.readonly", "tool.read", "conversation.turn", "situation.omission"];
/** Faktaene ALLE kilder må levere (sensitivitet og minneområde). */
const OK_FACTS = { data_sensitivity: "PRIVATE", memory_space: "personal" } as const;
const classify = (facts: TaskFamilyFacts): TaskFamilyDecision => classifyTaskFamily(facts);

/** KOMPLETTE fakta per kilde (alle påkrevde fakta oppgitt og gyldige). De tre første er berettigede familier; de to siste er det aldri. */
const COMPLETE: Readonly<Record<TaskFamilySource, TaskFamilyFacts>> = {
  scheduler_job: { source: "scheduler_job", job_name: "daily-brief", ...OK_FACTS },
  agent_task: { source: "agent_task", agent_profile: "research", ...OK_FACTS },
  tool_execution: { source: "tool_execution", action_class: "A", tool_name: "calendar", action: "read_events", ...OK_FACTS },
  conversation_turn: { source: "conversation_turn", restricted: false, ...OK_FACTS },
  situation_assessment: { source: "situation_assessment", situation_stage: "ignore", ...OK_FACTS },
  incident: { source: "incident", ...OK_FACTS },
  commitment: { source: "commitment", ...OK_FACTS }
};
const without = (facts: TaskFamilyFacts, ...names: string[]): TaskFamilyFacts => Object.fromEntries(Object.entries(facts).filter(([key]) => !names.includes(key)));
const ELIGIBLE_SOURCES: readonly TaskFamilySource[] = ["scheduler_job", "agent_task", "tool_execution", "conversation_turn", "situation_assessment"];

describe("TASK_FAMILIES: liten, lukket og bevisst utvidbar liste", () => {
  it("har nøyaktig de ti pinnede id-ene (>= 6), unike, i kanonisk rekkefølge, og UNKNOWN er aldri en familie", () => {
    expect([...TASK_FAMILY_IDS]).toEqual([
      "scheduled.briefing", "scheduled.maintenance", "agent.readonly", "agent.mutating", "tool.read", "tool.write_reversible", "conversation.turn", "situation.omission", "incident.lifecycle", "commitment.tracking"
    ]);
    expect(TASK_FAMILIES.map((f) => f.id)).toEqual([...TASK_FAMILY_IDS]);
    expect(TASK_FAMILIES.length).toBeGreaterThanOrEqual(6);
    expect(new Set(TASK_FAMILY_IDS).size).toBe(TASK_FAMILY_IDS.length);
    expect(TASK_FAMILY_IDS as readonly string[]).not.toContain(UNKNOWN_TASK_FAMILY);
    for (const id of TASK_FAMILY_IDS) expect(id).toMatch(/^[a-z]+\.[a-z_]+$/);
  });

  it("læringsberettiget er STANDARD false og true kun for de fem pinnede familiene med risikotak A (aldri B-D)", () => {
    const eligible = TASK_FAMILIES.filter((f) => f.learning_eligible).map((f) => f.id);
    expect(eligible).toEqual(ELIGIBLE);
    for (const f of TASK_FAMILIES) {
      if (f.learning_eligible) expect(f.risk_ceiling, f.id).toBe("A");
      if (f.risk_ceiling !== "A") expect(f.learning_eligible, f.id).toBe(false);
    }
    expect(TASK_FAMILIES.filter((f) => !f.learning_eligible).map((f) => f.id)).toEqual(["scheduled.maintenance", "agent.mutating", "tool.write_reversible", "incident.lifecycle", "commitment.tracking"]);
  });

  it("hver familie har tittel, begrunnelse, eier og minst én kilde; kildene er tabell, hendelse i katalogen, eller eksplisitt planlagt", () => {
    const events = new Set<string>(CI_EVENT_CATALOG.map((e) => e.type));
    for (const f of TASK_FAMILIES) {
      expect(f.title_no.length, f.id).toBeGreaterThan(3);
      expect(f.rationale_no.length, f.id).toBeGreaterThan(20);
      expect(f.owner_component, f.id).toMatch(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/);
      expect(f.source_refs.length, f.id).toBeGreaterThan(0);
      for (const r of f.source_refs) {
        expect(["table", "event", "planned"], `${f.id} ${r.kind}`).toContain(r.kind);
        if (r.kind === "event") expect(events.has(r.ref), `${f.id} -> ${r.ref}`).toBe(true);
        if (r.kind === "table") expect(r.ref, f.id).toMatch(/^[a-z][a-z0-9_]*$/);
      }
    }
    // Kun forpliktelsene er eksplisitt planlagt; alt annet finnes i repoet.
    expect(TASK_FAMILIES.filter((f) => f.source_refs.some((r) => r.kind === "planned")).map((f) => f.id)).toEqual(["commitment.tracking"]);
  });

  it("familiene og kildekartet henger sammen i begge retninger (en tabellkilde i en familie finnes i kartet med familien, og omvendt)", () => {
    for (const f of TASK_FAMILIES) {
      for (const r of f.source_refs.filter((x) => x.kind === "table")) {
        const src = CI_SOURCE_MAP.find((s) => s.kind === "table" && s.ref === r.ref);
        expect(src, `${f.id} -> ${r.ref}`).toBeDefined();
        expect(src?.families, `${f.id} -> ${r.ref}`).toContain(f.id);
        expect(src?.owner_component, `${f.id} -> ${r.ref}`).toBe(f.owner_component);
      }
      for (const r of f.source_refs.filter((x) => x.kind === "planned")) expect(CI_SOURCE_MAP.find((s) => s.kind === "planned" && s.ref === r.ref)?.families, f.id).toContain(f.id);
    }
    for (const s of CI_SOURCE_MAP) {
      for (const id of s.families) {
        const f = taskFamilyDef(id);
        expect(f, `${s.id} -> ${id}`).toBeDefined();
        expect(f?.source_refs.some((r) => (r.kind === "table" || r.kind === "planned") && r.ref === s.ref), `${s.id} -> ${id}`).toBe(true);
      }
    }
  });

  it("listen og oppføringene er frosset (uforanderlig)", () => {
    expect(Object.isFrozen(TASK_FAMILIES)).toBe(true);
    expect(Object.isFrozen(TASK_FAMILY_IDS)).toBe(true);
    for (const f of TASK_FAMILIES) {
      expect(Object.isFrozen(f), f.id).toBe(true);
      expect(Object.isFrozen(f.source_refs), f.id).toBe(true);
    }
    expect(() => (TASK_FAMILIES as unknown as unknown[]).push({})).toThrow(TypeError);
    for (const list of [BRIEFING_JOBS, MAINTENANCE_JOBS, FINANCE_JOBS, HEALTH_JOBS, READONLY_AGENT_PROFILES, MUTATING_AGENT_PROFILES, OMISSION_STAGES, LEARNING_EXCLUDED_SPACES, LEARNING_EXCLUDED_TOOL_PREFIXES, LEARNING_EXCLUDED_TOOL_KEYS]) expect(Object.isFrozen(list)).toBe(true);
  });

  it("oppslag er Map-oppslag og normalisering gir bare eksakte treff (ingen fuzzy matching)", () => {
    for (const id of TASK_FAMILY_IDS) {
      expect(taskFamilyDef(id)?.id).toBe(id);
      expect(normalizeTaskFamily(id)).toBe(id);
    }
    for (const bad of ["UNKNOWN", "Tool.Read", "tool.read ", " tool.read", "tool_read", "tool", "constructor", "__proto__", "toString", "", null, undefined, 1, {}, []]) {
      expect(normalizeTaskFamily(bad), String(bad)).toBe("UNKNOWN");
      expect(taskFamilyDef(bad), String(bad)).toBeUndefined();
    }
  });
});

describe("classifyTaskFamily: ren, deterministisk, UNKNOWN er et gyldig svar", () => {
  it("planlagte jobber: oppsummeringsjobbene og vedlikeholdsjobbene; alle 29 jobbene i main.ts klassifiseres, ukjente jobber er UNKNOWN", () => {
    for (const job of BRIEFING_JOBS) expect(classify({ source: "scheduler_job", job_name: job }).task_family, job).toBe("scheduled.briefing");
    for (const job of MAINTENANCE_JOBS) expect(classify({ source: "scheduler_job", job_name: job }).task_family, job).toBe("scheduled.maintenance");
    expect(BRIEFING_JOBS.length + MAINTENANCE_JOBS.length).toBe(29); // 28 -> 29: WP-EV11 (`evolution-outcome-ledger-sweep`)
    expect(MAINTENANCE_JOBS).toContain("evolution-outcome-ledger-sweep");
    for (const bad of ["ukjent-jobb", "Daily-Brief", "daily-brief ", "daily_brief", "", null, undefined, 3]) {
      const d = classify({ source: "scheduler_job", job_name: bad });
      expect(d.task_family, String(bad)).toBe("UNKNOWN");
      expect(d.reason, String(bad)).toBe("unknown_job");
      expect(d.risk_ceiling).toBeNull();
      expect(d.learning_eligible).toBe(false);
    }
    expect(new Set([...BRIEFING_JOBS, ...MAINTENANCE_JOBS]).size).toBe(29);
    expect([...MAINTENANCE_JOBS]).toEqual([...MAINTENANCE_JOBS].sort());
    for (const f of FINANCE_JOBS) expect(MAINTENANCE_JOBS, f).toContain(f);
    for (const h of HEALTH_JOBS) expect(MAINTENANCE_JOBS, h).toContain(h);
  });

  it("agentprofiler: forsker og verifiserer er uten endringer, kode og executive kan endre, alt annet er UNKNOWN", () => {
    for (const p of READONLY_AGENT_PROFILES) expect(classify({ source: "agent_task", agent_profile: p }).task_family, p).toBe("agent.readonly");
    for (const p of MUTATING_AGENT_PROFILES) expect(classify({ source: "agent_task", agent_profile: p }).task_family, p).toBe("agent.mutating");
    for (const bad of ["Research", "research ", "admin", "", null, undefined, 1]) expect(classify({ source: "agent_task", agent_profile: bad }), String(bad)).toMatchObject({ task_family: "UNKNOWN", reason: "unknown_agent_profile" });
    expect([...READONLY_AGENT_PROFILES, ...MUTATING_AGENT_PROFILES].sort()).toEqual(["coding", "executive", "research", "verifier"]);
  });

  it("verktøyutførelser: klasse A og B er baseline, klasse C og D er over baselinen (UNKNOWN), alt annet er ukjent klasse", () => {
    expect(classify({ source: "tool_execution", action_class: "A" })).toMatchObject({ task_family: "tool.read", reason: "baseline_rule", risk_ceiling: "A" });
    expect(classify({ source: "tool_execution", action_class: "B" })).toMatchObject({ task_family: "tool.write_reversible", reason: "baseline_rule", risk_ceiling: "B" });
    for (const c of ["C", "D"]) expect(classify({ source: "tool_execution", action_class: c })).toMatchObject({ task_family: "UNKNOWN", reason: "risk_above_baseline", risk_ceiling: null, learning_eligible: false });
    for (const bad of ["a", "E", "AB", "", null, undefined, 1, "A "]) expect(classify({ source: "tool_execution", action_class: bad }), String(bad)).toMatchObject({ task_family: "UNKNOWN", reason: "unknown_action_class" });
  });

  it("samtaleturer, hendelser og forpliktelser har hver sin familie", () => {
    expect(classify({ source: "conversation_turn" }).task_family).toBe("conversation.turn");
    expect(classify({ source: "incident" }).task_family).toBe("incident.lifecycle");
    expect(classify({ source: "commitment" }).task_family).toBe("commitment.tracking");
  });

  it("situasjonsvurderinger: trinn uten handling er baseline; handlingstrinn er utenfor baselinen; ukjent trinn er UNKNOWN", () => {
    for (const s of OMISSION_STAGES) expect(classify({ source: "situation_assessment", situation_stage: s }).task_family, s).toBe("situation.omission");
    for (const s of ["act", "act_notify", "escalate"]) expect(classify({ source: "situation_assessment", situation_stage: s }), s).toMatchObject({ task_family: "UNKNOWN", reason: "stage_outside_baseline" });
    for (const bad of ["Ignore", "", "later", null, undefined, 5]) expect(classify({ source: "situation_assessment", situation_stage: bad }), String(bad)).toMatchObject({ task_family: "UNKNOWN", reason: "unknown_stage" });
    expect([...OMISSION_STAGES]).toEqual(["ignore", "remember", "inform", "suggest"]);
  });

  it("ukjent eller manglende kilde og ugyldige fakta gir UNKNOWN uten å kaste (aldri gjetting)", () => {
    for (const bad of [{}, { source: "other" }, { source: "TOOL_EXECUTION" }, { source: null }, { source: 1 }]) expect(classify(bad as TaskFamilyFacts), JSON.stringify(bad)).toMatchObject({ task_family: "UNKNOWN", reason: "unknown_source" });
    const throwing = { get source(): string { throw new Error("hemmelig"); } };
    const proxy = new Proxy({}, { get() { throw new Error("hemmelig"); } });
    const proxyOwnKeys = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("hemmelig"); } });
    for (const bad of [null, undefined, 1, "x", [], () => 1, throwing, proxy, proxyOwnKeys, Symbol("s")]) {
      let d: TaskFamilyDecision | undefined;
      expect(() => { d = classifyTaskFamily(bad); }, String(typeof bad)).not.toThrow();
      expect(d).toMatchObject({ task_family: "UNKNOWN", reason: "invalid_facts", learning_eligible: false });
      expect(JSON.stringify(d)).not.toContain("hemmelig");
    }
  });

  it("er ren og deterministisk: samme fakta gir samme svar, inndata endres ikke, svaret (og listene) er frosset", () => {
    const facts = { source: "tool_execution", action_class: "A", tool_name: "calendar", action: "read_events", memory_space: "business", data_sensitivity: "PRIVATE" };
    const snapshot = JSON.stringify(facts);
    const a = classifyTaskFamily(facts);
    const b = classifyTaskFamily(facts);
    expect(b).toEqual(a);
    expect(JSON.stringify(facts)).toBe(snapshot);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.learning_blocks)).toBe(true);
    expect(Object.isFrozen(a.missing_facts)).toBe(true);
    expect(Object.isFrozen(classifyTaskFamily({}).missing_facts)).toBe(true);
  });
});

describe("læringsberettigelse: standard false; helse, økonomi, gjesterom og SECRET_RESTRICTED er ALLTID false (D-378)", () => {
  const eligibleFacts: Record<string, TaskFamilyFacts> = {
    "scheduled.briefing": COMPLETE.scheduler_job,
    "agent.readonly": COMPLETE.agent_task,
    "tool.read": COMPLETE.tool_execution,
    "conversation.turn": COMPLETE.conversation_turn,
    "situation.omission": { ...COMPLETE.situation_assessment, memory_space: "home" }
  };

  it("de fem berettigede familiene er berettiget når alle påkrevde fakta er oppgitt og ingenting begrenser", () => {
    for (const [family, facts] of Object.entries(eligibleFacts)) {
      expect(classify(facts), family).toMatchObject({ task_family: family, learning_eligible: true, learning_blocks: [], missing_facts: [] });
    }
  });

  it("de fem øvrige familiene er aldri berettiget (family_not_eligible, og ingenting annet), uansett fakta", () => {
    const cases: TaskFamilyFacts[] = [
      { source: "scheduler_job", job_name: "situation-sweep", ...OK_FACTS },
      { source: "agent_task", agent_profile: "coding", ...OK_FACTS },
      { source: "tool_execution", action_class: "B", tool_name: "calendar", action: "create_event", ...OK_FACTS },
      COMPLETE.incident as TaskFamilyFacts,
      COMPLETE.commitment as TaskFamilyFacts
    ];
    for (const facts of cases) {
      const d = classify(facts);
      expect(d.learning_eligible, JSON.stringify(facts)).toBe(false);
      expect(d.learning_blocks, JSON.stringify(facts)).toEqual(["family_not_eligible"]);
    }
  });

  it("sensitivitet må oppgis og være gyldig: uten den er svaret ikke-læring (facts_missing), med feil form sensitivity_unknown; SECRET_RESTRICTED er aldri læring", () => {
    const base = { source: "conversation_turn", restricted: false, memory_space: "personal" } as const;
    for (const ok of ["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL"]) expect(classify({ ...base, data_sensitivity: ok }).learning_eligible, ok).toBe(true);
    expect(classify({ ...base, data_sensitivity: "SECRET_RESTRICTED" })).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_sensitivity"] });
    expect(classify({ ...base })).toMatchObject({ learning_eligible: false, learning_blocks: ["facts_missing"], missing_facts: ["data_sensitivity"] });
    expect(classify({ ...base, data_sensitivity: undefined })).toMatchObject({ learning_eligible: false, learning_blocks: ["facts_missing"], missing_facts: ["data_sensitivity"] });
    for (const bad of [null, "", "private", "PRIVATE ", "secret_restricted", 1, {}]) expect(classify({ ...base, data_sensitivity: bad }), String(bad)).toMatchObject({ learning_eligible: false, learning_blocks: ["sensitivity_unknown"], missing_facts: [] });
  });

  it("helse og gjesterom er aldri læring; ugyldig minneområde er heller ikke læring; de andre områdene er det; uten område er svaret ikke læring", () => {
    const base = { source: "conversation_turn", restricted: false, data_sensitivity: "PRIVATE" } as const;
    for (const space of LEARNING_EXCLUDED_SPACES) expect(classify({ ...base, memory_space: space }), space).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_space"] });
    for (const space of ["personal", "business", "project", "home", "shared"]) expect(classify({ ...base, memory_space: space }).learning_eligible, space).toBe(true);
    for (const bad of ["Health", "global", "", null, 1]) expect(classify({ ...base, memory_space: bad }), String(bad)).toMatchObject({ learning_eligible: false, learning_blocks: ["unknown_space"] });
    expect(classify({ ...base })).toMatchObject({ learning_eligible: false, learning_blocks: ["facts_missing"], missing_facts: ["memory_space"] });
    expect([...LEARNING_EXCLUDED_SPACES]).toEqual(["health", "guest"]);
  });

  it("begrenset-flagget (messages.restricted) er påkrevd for samtaleturer og stenger læring; en ikke-boolsk verdi også (lukket feil)", () => {
    const base = { source: "conversation_turn", ...OK_FACTS } as const;
    expect(classify({ ...base, restricted: true })).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_flag"] });
    expect(classify({ ...base, restricted: false })).toMatchObject({ learning_eligible: true, learning_blocks: [] });
    expect(classify({ ...base })).toMatchObject({ learning_eligible: false, learning_blocks: ["facts_missing"], missing_facts: ["restricted"] });
    for (const bad of ["ja", 1, 0, null, {}, "false", []]) expect(classify({ ...base, restricted: bad }), String(bad)).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_flag"] });
    // For en kilde uten kolonnen er flagget valgfritt, men oppgitt som true eller feil type stenger det fortsatt.
    expect(classify({ ...COMPLETE.tool_execution, restricted: false }).learning_eligible).toBe(true);
    expect(classify({ ...COMPLETE.tool_execution, restricted: true }).learning_blocks).toEqual(["restricted_flag"]);
    expect(classify({ ...COMPLETE.tool_execution, restricted: "x" }).learning_blocks).toEqual(["restricted_flag"]);
  });

  it("økonomi- og helseverktøy (finance_*, health_*) og økonomi-/helsejobber er aldri læring, selv i en ellers berettiget familie, uansett bokstavstørrelse", () => {
    const tool = (tool_name: unknown, action: unknown = "read_events"): TaskFamilyFacts => ({ source: "tool_execution", action_class: "A", tool_name, action, ...OK_FACTS });
    for (const name of ["finance_stripe", "finance", "FINANCE_VIPPS", "health_ingest", "health", "Health_Sync"]) {
      expect(classify(tool(name)), name).toMatchObject({ task_family: "tool.read", learning_eligible: false, learning_blocks: ["restricted_domain"] });
    }
    for (const name of ["calendar_read", "financial_news", "healthcheck", "finances", "calendar"]) expect(classify(tool(name)).learning_eligible, name).toBe(true);
    for (const job of [...FINANCE_JOBS, ...HEALTH_JOBS]) expect(classify({ source: "scheduler_job", job_name: job, ...OK_FACTS }).learning_blocks, job).toContain("restricted_domain");
  });

  it("flere begrensninger samles (ingen skjuler en annen), og en ukjent familie er aldri berettiget", () => {
    const d = classify({ source: "conversation_turn", memory_space: "health", data_sensitivity: "SECRET_RESTRICTED", restricted: true });
    expect([...d.learning_blocks].sort()).toEqual(["restricted_flag", "restricted_sensitivity", "restricted_space"]);
    expect(d.learning_eligible).toBe(false);
    expect(classify({ source: "nope", ...OK_FACTS })).toMatchObject({ learning_eligible: false, learning_blocks: ["unknown_family"] });
  });

  it("egenskapstest (20 000 tilfeldige fakta): berettiget er NØYAKTIG det et uavhengig orakel sier (begge veier), og alle fem familier forekommer", () => {
    let s = 12345;
    const rnd = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)] as T;
    /** 60 % et gyldig, vanlig svar; ellers hva som helst fra hele listen (også feil typer og utelatelser). */
    const field = <T,>(good: T, all: readonly T[]): T => (rnd() < 0.6 ? good : pick(all));
    const sources = ["scheduler_job", "agent_task", "tool_execution", "conversation_turn", "situation_assessment", "incident", "commitment", "x", undefined];
    const jobs = [...BRIEFING_JOBS, ...MAINTENANCE_JOBS, "ukjent", undefined, 5];
    const profiles = ["research", "verifier", "coding", "executive", "x", undefined, []];
    const classes = ["A", "B", "C", "D", "x", undefined, 1];
    const tools = ["calendar", "finance_x", "health_x", "Finance", "executive", "memory", "finance-x", "finances", "healthcheck", "HEALTH", undefined, 5, [], "a.b", "", "x".repeat(65)];
    const actions = ["read_events", "get_finance_center", "get_value_center", "get_evolution_center", "get_capability_status", "GET_FINANCE_CENTER", undefined, 5, "", "a b"];
    const stages = [...[...CI_SITUATION_STAGES].reverse(), "x", undefined];
    const spaces = ["personal", "business", "project", "health", "home", "guest", "shared", "x", undefined, 1];
    const sens = ["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED", "x", undefined, 1];
    const flags = [true, false, undefined, "x", 0];

    const RESTRICTED_KEYS = new Set(["executive.get_finance_center", "executive.get_value_center", "executive.get_evolution_center"]);
    const restrictedTool = (tool: unknown, action: unknown): boolean => typeof tool === "string" && (/^(?:finance|health)(?:[^a-z0-9]|$)/i.test(tool) || (typeof action === "string" && RESTRICTED_KEYS.has(`${tool}.${action}`.toLowerCase())));
    const wellFormed = (v: unknown): boolean => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v);
    /** Uavhengig orakel: skrevet fra reglene, ikke fra implementasjonen. */
    const oracle = (f: Record<string, unknown>): boolean => {
      const eligibleFamily =
        f["source"] === "scheduler_job" ? (BRIEFING_JOBS as readonly unknown[]).includes(f["job_name"]) :
        f["source"] === "agent_task" ? (READONLY_AGENT_PROFILES as readonly unknown[]).includes(f["agent_profile"]) :
        f["source"] === "tool_execution" ? f["action_class"] === "A" :
        f["source"] === "conversation_turn" ? true :
        f["source"] === "situation_assessment" ? (OMISSION_STAGES as readonly unknown[]).includes(f["situation_stage"]) :
        false;
      if (!eligibleFamily) return false;
      if (!["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL"].includes(f["data_sensitivity"] as string)) return false;
      if (!["personal", "business", "project", "home", "shared"].includes(f["memory_space"] as string)) return false;
      if (f["source"] === "conversation_turn" ? f["restricted"] !== false : f["restricted"] !== undefined && f["restricted"] !== false) return false;
      if (f["tool_name"] !== undefined && !wellFormed(f["tool_name"])) return false;
      if (f["action"] !== undefined && !wellFormed(f["action"])) return false;
      if (f["source"] === "tool_execution" && (!wellFormed(f["tool_name"]) || !wellFormed(f["action"]))) return false;
      // Økonomi- og helsejobber er begrenset uansett kilde (et oppgitt jobbnavn teller selv om kilden ikke er en planlagt jobb).
      if ((FINANCE_JOBS as readonly unknown[]).includes(f["job_name"]) || (HEALTH_JOBS as readonly unknown[]).includes(f["job_name"])) return false;
      return !restrictedTool(f["tool_name"], f["action"]);
    };

    let eligible = 0;
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i += 1) {
      const facts = {
        source: field("tool_execution", sources),
        job_name: field("daily-brief", jobs),
        agent_profile: field("research", profiles),
        action_class: field("A", classes),
        tool_name: field("calendar", tools),
        action: field("read_events", actions),
        situation_stage: field("ignore", stages),
        memory_space: field("personal", spaces),
        data_sensitivity: field("PRIVATE", sens),
        restricted: field(false, flags)
      };
      const d = classifyTaskFamily(facts);
      expect(d.learning_eligible, JSON.stringify(facts)).toBe(oracle(facts));
      if (!d.learning_eligible) continue;
      eligible += 1;
      seen.add(d.task_family);
      expect(ELIGIBLE, JSON.stringify(facts)).toContain(d.task_family);
      expect(d.risk_ceiling).toBe("A");
      expect(d.learning_blocks).toEqual([]);
      expect(d.missing_facts).toEqual([]);
    }
    // Ikke vakuøs: et solid antall berettigede svar ble kontrollert mot oraklet, og alle fem berettigede familier forekom.
    expect(eligible).toBeGreaterThan(150);
    expect([...seen].sort()).toEqual([...ELIGIBLE].sort());
  });
});

describe("F2: faktaene er OBLIGATORISKE per kilde (ingen utelatelse og ingen feil type kan gi læring)", () => {
  /** Hva en feil type gir per faktum: egen blokk der den finnes, ellers facts_missing. */
  const DEDICATED: Partial<Record<TaskFamilyFactName, string>> = { memory_space: "unknown_space", data_sensitivity: "sensitivity_unknown", restricted: "restricted_flag" };
  const WRONG_TYPES: readonly unknown[] = [[], {}, ["x"], 5, 0, true, null, Symbol("s"), () => 1, { toString: () => "calendar" }];

  it("de påkrevde faktaene per kilde er pinnet (sensitivitet og minneområde for alle; verktøy og handling for verktøyutførelser; restricted for samtaleturer)", () => {
    expect(Object.keys(TASK_FAMILY_REQUIRED_FACTS)).toEqual([...TASK_FAMILY_SOURCES]);
    expect(TASK_FAMILY_REQUIRED_FACTS).toEqual({
      scheduler_job: ["data_sensitivity", "job_name", "memory_space"],
      agent_task: ["agent_profile", "data_sensitivity", "memory_space"],
      tool_execution: ["action", "action_class", "data_sensitivity", "memory_space", "tool_name"],
      conversation_turn: ["data_sensitivity", "memory_space", "restricted"],
      situation_assessment: ["data_sensitivity", "memory_space", "situation_stage"],
      incident: ["data_sensitivity", "memory_space"],
      commitment: ["data_sensitivity", "memory_space"]
    });
    for (const source of TASK_FAMILY_SOURCES) {
      const list = TASK_FAMILY_REQUIRED_FACTS[source];
      expect(Object.isFrozen(list), source).toBe(true);
      expect([...list], source).toEqual([...list].sort());
      expect(list, source).toContain("data_sensitivity");
      expect(list, source).toContain("memory_space");
    }
  });

  it("positiv kontroll: de komplette faktaene har ingen manglende fakta, og hver berettiget kilde gir læring", () => {
    for (const source of TASK_FAMILY_SOURCES) {
      expect(classify(COMPLETE[source]).missing_facts, source).toEqual([]);
      expect(classify(COMPLETE[source]).learning_eligible, source).toBe(ELIGIBLE_SOURCES.includes(source));
      // De komplette faktaene har nøyaktig de påkrevde faktaene (pluss kilden): ingen overflødige, ingen manglende.
      expect(Object.keys(COMPLETE[source]).filter((k) => k !== "source").sort(), source).toEqual([...TASK_FAMILY_REQUIRED_FACTS[source]]);
    }
  });

  it("selvtest per kilde × hvert manglende fakta: utelatelsen gir aldri læring og navngir faktumet i missing_facts (facts_missing)", () => {
    let combinations = 0;
    for (const source of TASK_FAMILY_SOURCES) {
      for (const name of TASK_FAMILY_REQUIRED_FACTS[source]) {
        const d = classify(without(COMPLETE[source], name));
        expect(d.learning_eligible, `${source} uten ${name}`).toBe(false);
        expect(d.learning_blocks, `${source} uten ${name}`).toContain("facts_missing");
        expect(d.missing_facts, `${source} uten ${name}`).toContain(name);
        expect(Object.isFrozen(d.missing_facts)).toBe(true);
        // Et faktum som er utelatt men ikke kan avgjøre familien, endrer ikke familien; en familiedefinerende utelatelse gir UNKNOWN med en egen årsak.
        const identity = ["job_name", "agent_profile", "action_class", "situation_stage"].includes(name);
        expect(d.task_family === "UNKNOWN", `${source} uten ${name}`).toBe(identity);
        combinations += 1;
      }
    }
    expect(combinations).toBe(Object.values(TASK_FAMILY_REQUIRED_FACTS).reduce((n, list) => n + list.length, 0));
  });

  it("selvtest per kilde × hvert faktum med FEIL TYPE: aldri læring; egen blokk der den finnes (unknown_space, sensitivity_unknown, restricted_flag), ellers facts_missing med navnet", () => {
    for (const source of TASK_FAMILY_SOURCES) {
      for (const name of TASK_FAMILY_REQUIRED_FACTS[source]) {
        for (const wrong of WRONG_TYPES) {
          const d = classify({ ...COMPLETE[source], [name]: wrong });
          expect(d.learning_eligible, `${source}.${name}=${String(typeof wrong)}`).toBe(false);
          const dedicated = DEDICATED[name];
          if (dedicated !== undefined && wrong !== undefined) {
            // `null` er til stede men ugyldig; `true` for restricted er en gyldig blokk (restricted_flag) uansett.
            expect(d.learning_blocks, `${source}.${name}=${String(typeof wrong)}`).toContain(dedicated);
          } else {
            expect(d.learning_blocks, `${source}.${name}=${String(typeof wrong)}`).toContain("facts_missing");
            expect(d.missing_facts, `${source}.${name}=${String(typeof wrong)}`).toContain(name);
          }
        }
      }
    }
  });

  it("ingen delmengde av utelatelser kan gi læring: alle 2^n - 1 ikke-tomme delmengder av de påkrevde faktaene for hver berettiget kilde er avvist", () => {
    let checked = 0;
    for (const source of ELIGIBLE_SOURCES) {
      const required = TASK_FAMILY_REQUIRED_FACTS[source];
      for (let mask = 1; mask < 1 << required.length; mask += 1) {
        const omitted = required.filter((_, i) => (mask & (1 << i)) !== 0);
        const d = classify(without(COMPLETE[source], ...omitted));
        expect(d.learning_eligible, `${source} uten ${omitted.join(",")}`).toBe(false);
        expect(d.learning_blocks, `${source} uten ${omitted.join(",")}`).toContain("facts_missing");
        for (const name of omitted) expect(d.missing_facts, `${source} uten ${omitted.join(",")}`).toContain(name);
        checked += 1;
      }
    }
    expect(checked).toBe(ELIGIBLE_SOURCES.reduce((n, source) => n + (1 << TASK_FAMILY_REQUIRED_FACTS[source].length) - 1, 0));
    // Sammenligning: den fulle mengden er berettiget (ellers ville «alle avvist» vært vakuøst).
    for (const source of ELIGIBLE_SOURCES) expect(classify(COMPLETE[source]).learning_eligible, source).toBe(true);
  });

  it("verktøynavn og handling med feil type behandles likt som de andre faktaene: matrise, objekt, tall og blank er IKKE ignorert (reviewerens P04-funn)", () => {
    for (const name of ["tool_name", "action"] as const) {
      for (const wrong of [["calendar"], { toString: () => "calendar" }, 5, "", " calendar", "calendar ", "cal endar", "a.b", "x".repeat(65), "é", String.fromCodePoint(0xff46) + "x"]) {
        const d = classify({ ...COMPLETE.tool_execution, [name]: wrong });
        expect(d, `${name}=${JSON.stringify(wrong)}`).toMatchObject({ learning_eligible: false, missing_facts: [name] });
        expect(d.learning_blocks).toContain("facts_missing");
      }
    }
    // Også når kilden ikke krever dem: oppgitt med feil type er ikke «ingen verdi».
    expect(classify({ ...COMPLETE.conversation_turn, tool_name: ["finance_x"] })).toMatchObject({ learning_eligible: false, missing_facts: ["tool_name"] });
    expect(classify({ ...COMPLETE.conversation_turn, action: {} })).toMatchObject({ learning_eligible: false, missing_facts: ["action"] });
    // Formen er registerets: alle slike navn er gyldige.
    for (const ok of ["calendar", "finance_spend", "home-assistant", "A1", "x".repeat(64)]) expect(CI_TOOL_TOKEN_FORMAT.test(ok), ok).toBe(true);
    for (const bad of ["", "-x", "_x", " x", "x ", "x.y", "x".repeat(65), "x\n"]) expect(CI_TOOL_TOKEN_FORMAT.test(bad), JSON.stringify(bad)).toBe(false);
  });

  it("facts_missing og missing_facts henger sammen: tom liste betyr ingen facts_missing, ikke-tom betyr facts_missing, listen er sortert og uten dubletter, og den gjengir aldri verdier", () => {
    const d = classify({ source: "tool_execution", action_class: "A", tool_name: { toString: () => "hemmelig-verdi" } });
    expect(d.learning_blocks).toContain("facts_missing");
    expect(d.missing_facts).toEqual(["action", "data_sensitivity", "memory_space", "tool_name"]);
    expect(JSON.stringify(d)).not.toContain("hemmelig-verdi");
    for (const facts of [{}, { source: "x" }, COMPLETE.conversation_turn, { source: "incident" }, { source: "tool_execution" }]) {
      const r = classify(facts as TaskFamilyFacts);
      expect(r.learning_blocks.includes("facts_missing"), JSON.stringify(facts)).toBe(r.missing_facts.length > 0);
      expect([...r.missing_facts]).toEqual([...new Set(r.missing_facts)].sort());
    }
    // En ukjent eller manglende kilde krever bare sensitiviteten (uten den er svaret aldri læring).
    expect(classify({ source: "x" })).toMatchObject({ learning_blocks: ["unknown_family", "facts_missing"], missing_facts: ["data_sensitivity"] });
    expect(classify({ source: "x", data_sensitivity: "PRIVATE" }).missing_facts).toEqual([]);
  });

  it("fakta leses ÉN gang, og kun som egne egenskaper: en getter som endrer svar, arvede fakta og en forurenset prototype kan ikke lure vurderingen", () => {
    let reads = 0;
    const flipping = { ...COMPLETE.conversation_turn };
    Object.defineProperty(flipping, "memory_space", { enumerable: true, get: () => { reads += 1; return reads === 1 ? "health" : "personal"; } });
    expect(classify(flipping)).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_space"] });
    expect(reads).toBe(1);
    reads = 0;
    const flippingBack = { ...COMPLETE.conversation_turn };
    Object.defineProperty(flippingBack, "memory_space", { enumerable: true, get: () => { reads += 1; return reads === 1 ? "personal" : "health"; } });
    expect(classify(flippingBack).learning_eligible).toBe(true);
    expect(reads).toBe(1);
    // Arvede fakta er ikke fakta (en klasseinstans eller Object.create kan ikke levere dem, og en forurenset prototype heller ikke).
    const inherited = Object.create({ ...COMPLETE.conversation_turn }) as TaskFamilyFacts;
    expect(classify(inherited)).toMatchObject({ task_family: "UNKNOWN", reason: "unknown_source", learning_eligible: false });
    const partlyInherited = Object.assign(Object.create({ memory_space: "personal" }) as object, without(COMPLETE.conversation_turn, "memory_space"));
    expect(classify(partlyInherited as TaskFamilyFacts)).toMatchObject({ learning_eligible: false, missing_facts: ["memory_space"] });
    const nullProto = Object.assign(Object.create(null) as object, COMPLETE.conversation_turn);
    expect(classify(nullProto as TaskFamilyFacts).learning_eligible).toBe(true);
    // En `__proto__`-nøkkel fra JSON er en egen nøkkel og ikke et faktum.
    const parsed = JSON.parse('{"source":"conversation_turn","data_sensitivity":"PRIVATE","restricted":false,"__proto__":{"memory_space":"personal"}}') as TaskFamilyFacts;
    expect(classify(parsed)).toMatchObject({ learning_eligible: false, missing_facts: ["memory_space"] });
  });
});

describe("F3: økonomi-/helseprediktatet speiler verktøygatewayens utvalgslås (verktøy OG handling)", () => {
  const tool = (tool_name: unknown, action: unknown): TaskFamilyFacts => ({ source: "tool_execution", action_class: "A", tool_name, action, ...OK_FACTS });
  const KEYS = ["executive.get_evolution_center", "executive.get_finance_center", "executive.get_value_center"];

  it("listene er pinnet: prefiksene finance og health, og de tre begrensede kontrollsenter-handlingene (sortert)", () => {
    expect([...LEARNING_EXCLUDED_TOOL_PREFIXES]).toEqual(["finance", "health"]);
    expect([...LEARNING_EXCLUDED_TOOL_KEYS]).toEqual(KEYS);
    expect([...LEARNING_EXCLUDED_TOOL_KEYS]).toEqual([...LEARNING_EXCLUDED_TOOL_KEYS].sort());
  });

  it("de tre kontrollsenter-handlingene under executive gir restricted_domain (uansett bokstavstørrelse), mens de øvrige executive-handlingene er berettiget", () => {
    for (const key of KEYS) {
      const [toolId, action] = key.split(".") as [string, string];
      expect(classify(tool(toolId, action)), key).toMatchObject({ task_family: "tool.read", learning_eligible: false, learning_blocks: ["restricted_domain"] });
      expect(classify(tool(toolId.toUpperCase(), action.toUpperCase())).learning_blocks, key).toEqual(["restricted_domain"]);
    }
    for (const action of ["get_capability_status", "get_memory_center", "get_agent_center", "get_operations_center", "get_privacy_center", "get_security_center", "get_self_diagnosis", "get_slo_report"]) {
      expect(classify(tool("executive", action)), action).toMatchObject({ learning_eligible: true, learning_blocks: [] });
    }
    // Handlingen alene (under et annet verktøy) er ikke begrenset.
    expect(classify(tool("calendar", "get_finance_center")).learning_eligible).toBe(true);
  });

  it("{tool_execution, klasse A, tool_name: executive} UTEN handling blokkeres (lukket feil: uten handling kan ikke et begrenset senter utelukkes)", () => {
    const d = classify({ source: "tool_execution", action_class: "A", tool_name: "executive", ...OK_FACTS });
    expect(d).toMatchObject({ task_family: "tool.read", learning_eligible: false, learning_blocks: ["facts_missing"], missing_facts: ["action"] });
    for (const action of [undefined, null, "", 5, [], {}]) expect(classify(tool("executive", action)).learning_eligible, String(action)).toBe(false);
  });

  it("prefiks-regelen: verktøy-ID-en selv og alt med skilletegn etter prefikset er begrenset; ord som bare starter likt er det ikke", () => {
    for (const name of ["finance", "finance_spend", "finance_stripe", "finance-x", "FINANCE", "Finance_Vipps", "health", "health_ingest", "HEALTH-x", "Health_Sync"]) {
      expect(classify(tool(name, "read_events")), name).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_domain"] });
    }
    for (const name of ["finances", "financial_news", "finance2", "healthcheck", "healthy", "wealth", "calendar", "memory"]) expect(classify(tool(name, "read_events")).learning_eligible, name).toBe(true);
  });

  it("forkledning: fullbredde-tegn, blanke og punktum er ikke en vei utenom (de normaliseres eller avvises som ugyldig verktøynavn)", () => {
    const fullwidthF = String.fromCodePoint(0xff46);
    for (const name of [`${fullwidthF}inance_x`, ` finance_x`, `finance_x `, "finance.spend", "finance\n", "financé_x"]) {
      const d = classify(tool(name, "read_events"));
      expect(d.learning_eligible, JSON.stringify(name)).toBe(false);
    }
    // Fullbredde normaliseres til prefikset, så også domeneblokken står (ikke bare «ugyldig navn»).
    expect(classify(tool(`${fullwidthF}inance_x`, "read_events")).learning_blocks).toContain("restricted_domain");
  });

  it("jobber: økonomi- og helsejobber er begrenset uansett hvilken kilde som oppgir jobbnavnet", () => {
    for (const job of [...FINANCE_JOBS, ...HEALTH_JOBS]) {
      expect(classify({ source: "scheduler_job", job_name: job, ...OK_FACTS }).learning_blocks, job).toContain("restricted_domain");
      expect(classify({ ...COMPLETE.conversation_turn, job_name: job }).learning_blocks, job).toContain("restricted_domain");
    }
  });
});

describe("CI_SOURCE_MAP: kilde-/oppbevaringskartet (rene deler)", () => {
  it("har nøyaktig de åtte pinnede kildene (syv tabeller og én planlagt), unike id-er og alltid regelen «aldri rå nyttelast»", () => {
    expect(CI_SOURCE_MAP.map((s) => s.id)).toEqual(["tool_executions", "messages", "situation_signal_log", "incidents", "scheduler_state", "tasks", "events", "jx_commitments"]);
    expect(CI_SOURCE_MAP.filter((s) => s.kind === "planned").map((s) => s.id)).toEqual(["jx_commitments"]);
    expect(new Set(CI_SOURCE_MAP.map((s) => s.id)).size).toBe(CI_SOURCE_MAP.length);
    for (const s of CI_SOURCE_MAP) expect(s.copy_rule, s.id).toBe("refs_and_features_only");
  });

  it("kolonnelistene er disjunkte (en kolonne er enten scope, ref, feature eller rå, aldri to), uten duplikater; rå kolonner er aldri lesbare", () => {
    for (const s of CI_SOURCE_MAP) {
      const all = [...s.scope_columns, ...s.ref_columns, ...s.feature_columns, ...s.raw_columns];
      expect(new Set(all).size, s.id).toBe(all.length);
      for (const c of s.raw_columns) expect(mayReadColumn(s.id, c), `${s.id}.${c}`).toBeNull();
      for (const c of s.scope_columns) expect(mayReadColumn(s.id, c), `${s.id}.${c}`).toBe("scope");
      for (const c of s.ref_columns) expect(mayReadColumn(s.id, c), `${s.id}.${c}`).toBe("ref");
      for (const c of s.feature_columns) expect(mayReadColumn(s.id, c), `${s.id}.${c}`).toBe("feature");
    }
  });

  it("standard avslag: en kolonne som ikke står på noen liste er ikke lesbar, og ukjente kilder og ikke-strenger gir null", () => {
    expect(mayReadColumn("messages", "message_id")).toBe("ref");
    expect(mayReadColumn("messages", "content")).toBeNull();
    expect(mayReadColumn("messages", "ny_kolonne")).toBeNull();
    for (const bad of [null, undefined, 1, {}, "constructor", "__proto__", "ukjent"]) expect(mayReadColumn(bad, "x"), String(bad)).toBeNull();
    for (const bad of [null, undefined, 1, {}, ""]) expect(mayReadColumn("messages", bad), String(bad)).toBeNull();
    expect(ciSourceDef("messages")?.owner_component).toBe("core.conversation");
    expect(ciSourceDef("constructor")).toBeUndefined();
  });

  it("det rå innholdet er nettopp det som må være rått: samtaleinnhold, hendelsesnyttelast, agentens mål og resultat, verktøyets før/etter-tilstand, signalenes fakta", () => {
    const raw = (id: string): readonly string[] => ciSourceDef(id)?.raw_columns ?? [];
    expect(raw("messages")).toContain("content");
    expect(raw("events")).toContain("payload");
    for (const c of ["goal", "contract", "result"]) expect(raw("tasks")).toContain(c);
    for (const c of ["before_state", "after_state"]) expect(raw("tool_executions")).toContain(c);
    expect(raw("situation_signal_log")).toContain("facts");
  });

  it("oppbevaringen er dagens: 180 dager for ferdige verktøyutførelser, 30 for signalloggen, 90 for planlegger-tilstand; resten har ingen automatisk sletting (eierbeslutning E2 #6)", () => {
    const retention = (id: string) => ciSourceDef(id)?.retention;
    expect(retention("tool_executions")).toMatchObject({ kind: "days", days: 180 });
    expect(retention("situation_signal_log")).toMatchObject({ kind: "days", days: 30 });
    expect(retention("scheduler_state")).toMatchObject({ kind: "days", days: 90 });
    for (const id of ["messages", "incidents", "tasks", "events", "jx_commitments"]) expect(retention(id)?.kind, id).toBe("none_owner_decision");
    for (const s of CI_SOURCE_MAP) {
      expect(s.retention.basis_no.length, s.id).toBeGreaterThan(20);
      if (s.retention.kind === "days") expect(Number.isInteger(s.retention.days) && s.retention.days > 0, s.id).toBe(true);
    }
  });

  it("sletteflaten er ærlig: ingen kilde påstår en plan-rad uten at den er en tabell; tenant-uskopede kilder har ingen scope-kolonner", () => {
    for (const s of CI_SOURCE_MAP) {
      if (s.erasure === "plan_row") expect(s.kind, s.id).toBe("table");
      if (s.erasure === "not_tenant_scoped") expect(s.scope_columns, s.id).toEqual([]);
      if (s.kind === "table" && s.erasure !== "not_tenant_scoped") expect(s.scope_columns, s.id).toContain("tenant_id");
      if (s.kind === "planned") expect(s.erasure).toBe("planned");
    }
    // `tasks` er en plan-rad etter WP-SECFIX23 (sletting på person-omfang dekker nå oppgavene).
    expect(CI_SOURCE_MAP.filter((s) => s.erasure === "plan_row").map((s) => s.id)).toEqual(["messages", "situation_signal_log", "incidents", "tasks"]);
    expect(CI_SOURCE_MAP.filter((s) => s.erasure === "append_only_debt").map((s) => s.id)).toEqual(["tool_executions", "events"]);
  });

  it("kartet er frosset", () => {
    expect(Object.isFrozen(CI_SOURCE_MAP)).toBe(true);
    for (const s of CI_SOURCE_MAP) {
      expect(Object.isFrozen(s), s.id).toBe(true);
      for (const list of [s.families, s.scope_columns, s.ref_columns, s.feature_columns, s.raw_columns]) expect(Object.isFrozen(list), s.id).toBe(true);
      expect(Object.isFrozen(s.fact_model), s.id).toBe(true);
      expect(Object.isFrozen(s.fact_model.origins), s.id).toBe(true);
      for (const def of Object.values(s.fact_model.origins)) expect(Object.isFrozen(def), s.id).toBe(true);
    }
  });

  it("F2: HVER kilde har sin faktamodell, og den følger påkravene: opprinnelsene er nøyaktig de påkrevde faktaene, hver kilde som classifyTaskFamily kjenner leses av nøyaktig én tabell (transporttabellen har ingen)", () => {
    const sources = CI_SOURCE_MAP.map((s) => s.fact_model.task_family_source);
    expect(sources.filter((x): x is TaskFamilySource => x !== null).sort()).toEqual([...TASK_FAMILY_SOURCES].sort());
    expect(new Set(sources.filter((x) => x !== null)).size).toBe(TASK_FAMILY_SOURCES.length);
    expect(CI_SOURCE_MAP.filter((s) => s.fact_model.task_family_source === null).map((s) => s.id)).toEqual(["events"]);
    for (const s of CI_SOURCE_MAP) {
      const model = s.fact_model;
      const required = model.task_family_source === null ? [] : TASK_FAMILY_REQUIRED_FACTS[model.task_family_source];
      expect(Object.keys(model.origins).sort(), s.id).toEqual([...required]);
      expect(model.note_no.length, s.id).toBeGreaterThan(20);
      for (const [name, def] of Object.entries(model.origins)) {
        expect(["column", "derived_in_flight", "static_map", "producer_supplied"], `${s.id}.${name}`).toContain(def.origin);
        expect(def.note_no.length, `${s.id}.${name}`).toBeGreaterThan(15);
        // En kolonne oppgis for column og derived_in_flight (aldri ellers).
        expect(def.column !== undefined, `${s.id}.${name}`).toBe(def.origin === "column" || def.origin === "derived_in_flight");
      }
      // Sensitivitet finnes aldri som kolonne: den er alltid produsentens plikt (D-378).
      if (model.task_family_source !== null) expect(model.origins.data_sensitivity?.origin, s.id).toBe("producer_supplied");
      // Familiene tabellen er kilde til er nøyaktig de kilden klassifiseres til (en tom liste for en transporttabell).
      if (model.task_family_source === null) expect(s.families, s.id).toEqual([]);
    }
  });

  it("F2: hver kilde klassifiseres til familiene kartet påstår (kildekobling tabell -> classifyTaskFamily-kilde er riktig)", () => {
    const sample: Readonly<Record<TaskFamilySource, readonly TaskFamilyFacts[]>> = {
      scheduler_job: [{ source: "scheduler_job", job_name: "daily-brief" }, { source: "scheduler_job", job_name: "situation-sweep" }],
      agent_task: [{ source: "agent_task", agent_profile: "research" }, { source: "agent_task", agent_profile: "coding" }],
      tool_execution: [{ source: "tool_execution", action_class: "A" }, { source: "tool_execution", action_class: "B" }],
      conversation_turn: [{ source: "conversation_turn" }],
      situation_assessment: [{ source: "situation_assessment", situation_stage: "ignore" }],
      incident: [{ source: "incident" }],
      commitment: [{ source: "commitment" }]
    };
    for (const s of CI_SOURCE_MAP) {
      const source = s.fact_model.task_family_source;
      if (source === null) continue;
      const families = sample[source].map((facts) => classify(facts).task_family);
      expect([...new Set(families)].sort(), s.id).toEqual([...s.families].sort());
    }
  });
});
