import { describe, expect, it } from "vitest";
import { CI_EVENT_CATALOG } from "../src/learning-events.ts";
import {
  BRIEFING_JOBS,
  CI_SOURCE_MAP,
  FINANCE_JOBS,
  HEALTH_JOBS,
  LEARNING_EXCLUDED_SPACES,
  MAINTENANCE_JOBS,
  MUTATING_AGENT_PROFILES,
  OMISSION_STAGES,
  READONLY_AGENT_PROFILES,
  TASK_FAMILIES,
  TASK_FAMILY_IDS,
  UNKNOWN_TASK_FAMILY,
  ciSourceDef,
  classifyTaskFamily,
  mayReadColumn,
  normalizeTaskFamily,
  taskFamilyDef,
  type TaskFamilyDecision,
  type TaskFamilyFacts
} from "../src/task-family.ts";

/**
 * WP-CI0 K4/K5: baseline-oppgavefamilier og kilde-/oppbevaringskartet (rene deler). Repo-testene (programindeks, migrasjoner, oppbevaringskode, sletteplan, DailyScheduler-jobbene) ligger i `modules/core/test/wpci0-source-map.test.ts`.
 */
const ELIGIBLE = ["scheduled.briefing", "agent.readonly", "tool.read", "conversation.turn", "situation.omission"];
const OK_FACTS = { data_sensitivity: "PRIVATE" } as const;
const classify = (facts: TaskFamilyFacts): TaskFamilyDecision => classifyTaskFamily(facts);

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
    for (const list of [BRIEFING_JOBS, MAINTENANCE_JOBS, FINANCE_JOBS, HEALTH_JOBS, READONLY_AGENT_PROFILES, MUTATING_AGENT_PROFILES, OMISSION_STAGES, LEARNING_EXCLUDED_SPACES]) expect(Object.isFrozen(list)).toBe(true);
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
  it("planlagte jobber: oppsummeringsjobbene og vedlikeholdsjobbene; alle 28 jobbene i main.ts klassifiseres, ukjente jobber er UNKNOWN", () => {
    for (const job of BRIEFING_JOBS) expect(classify({ source: "scheduler_job", job_name: job }).task_family, job).toBe("scheduled.briefing");
    for (const job of MAINTENANCE_JOBS) expect(classify({ source: "scheduler_job", job_name: job }).task_family, job).toBe("scheduled.maintenance");
    expect(BRIEFING_JOBS.length + MAINTENANCE_JOBS.length).toBe(28);
    for (const bad of ["ukjent-jobb", "Daily-Brief", "daily-brief ", "daily_brief", "", null, undefined, 3]) {
      const d = classify({ source: "scheduler_job", job_name: bad });
      expect(d.task_family, String(bad)).toBe("UNKNOWN");
      expect(d.reason, String(bad)).toBe("unknown_job");
      expect(d.risk_ceiling).toBeNull();
      expect(d.learning_eligible).toBe(false);
    }
    expect(new Set([...BRIEFING_JOBS, ...MAINTENANCE_JOBS]).size).toBe(28);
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
    for (const bad of [null, undefined, 1, "x", [], () => 1, throwing, proxy, Symbol("s")]) {
      let d: TaskFamilyDecision | undefined;
      expect(() => { d = classifyTaskFamily(bad); }, String(typeof bad)).not.toThrow();
      expect(d).toMatchObject({ task_family: "UNKNOWN", reason: "invalid_facts", learning_eligible: false });
      expect(JSON.stringify(d)).not.toContain("hemmelig");
    }
  });

  it("er ren og deterministisk: samme fakta gir samme svar, inndata endres ikke, svaret er frosset", () => {
    const facts = { source: "tool_execution", action_class: "A", memory_space: "business", data_sensitivity: "PRIVATE" };
    const snapshot = JSON.stringify(facts);
    const a = classifyTaskFamily(facts);
    const b = classifyTaskFamily(facts);
    expect(b).toEqual(a);
    expect(JSON.stringify(facts)).toBe(snapshot);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.learning_blocks)).toBe(true);
  });
});

describe("læringsberettigelse: standard false; helse, økonomi, gjesterom og SECRET_RESTRICTED er ALLTID false (D-378)", () => {
  const eligibleFacts: Record<string, TaskFamilyFacts> = {
    "scheduled.briefing": { source: "scheduler_job", job_name: "daily-brief", ...OK_FACTS },
    "agent.readonly": { source: "agent_task", agent_profile: "research", ...OK_FACTS },
    "tool.read": { source: "tool_execution", action_class: "A", tool_name: "calendar_read", ...OK_FACTS },
    "conversation.turn": { source: "conversation_turn", memory_space: "personal", ...OK_FACTS },
    "situation.omission": { source: "situation_assessment", situation_stage: "ignore", memory_space: "home", ...OK_FACTS }
  };

  it("de fem berettigede familiene er berettiget når sensitivitet er oppgitt og ingenting begrenser", () => {
    for (const [family, facts] of Object.entries(eligibleFacts)) {
      expect(classify(facts), family).toMatchObject({ task_family: family, learning_eligible: true, learning_blocks: [] });
    }
  });

  it("de fem øvrige familiene er aldri berettiget (family_not_eligible), uansett fakta", () => {
    const cases: TaskFamilyFacts[] = [
      { source: "scheduler_job", job_name: "situation-sweep", ...OK_FACTS },
      { source: "agent_task", agent_profile: "coding", ...OK_FACTS },
      { source: "tool_execution", action_class: "B", tool_name: "calendar_write", ...OK_FACTS },
      { source: "incident", ...OK_FACTS },
      { source: "commitment", ...OK_FACTS }
    ];
    for (const facts of cases) {
      const d = classify(facts);
      expect(d.learning_eligible, JSON.stringify(facts)).toBe(false);
      expect(d.learning_blocks, JSON.stringify(facts)).toContain("family_not_eligible");
    }
  });

  it("sensitivitet må oppgis og være gyldig: uten den (eller med feil form) er svaret ikke-læring; SECRET_RESTRICTED er aldri læring", () => {
    const base = { source: "conversation_turn" } as const;
    for (const ok of ["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL"]) expect(classify({ ...base, data_sensitivity: ok }).learning_eligible, ok).toBe(true);
    expect(classify({ ...base, data_sensitivity: "SECRET_RESTRICTED" })).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_sensitivity"] });
    for (const bad of [undefined, null, "", "private", "PRIVATE ", "secret_restricted", 1, {}]) expect(classify({ ...base, data_sensitivity: bad }), String(bad)).toMatchObject({ learning_eligible: false, learning_blocks: ["sensitivity_unknown"] });
  });

  it("helse og gjesterom er aldri læring; ugyldig minneområde er heller ikke læring; de andre områdene er det", () => {
    const base = { source: "conversation_turn", ...OK_FACTS } as const;
    for (const space of LEARNING_EXCLUDED_SPACES) expect(classify({ ...base, memory_space: space }), space).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_space"] });
    for (const space of ["personal", "business", "project", "home", "shared"]) expect(classify({ ...base, memory_space: space }).learning_eligible, space).toBe(true);
    for (const bad of ["Health", "global", "", null, 1]) expect(classify({ ...base, memory_space: bad }), String(bad)).toMatchObject({ learning_eligible: false, learning_blocks: ["unknown_space"] });
    expect([...LEARNING_EXCLUDED_SPACES]).toEqual(["health", "guest"]);
  });

  it("begrenset-flagget (messages.restricted) stenger læring; en ikke-boolsk verdi også (lukket feil)", () => {
    const base = { source: "conversation_turn", ...OK_FACTS } as const;
    expect(classify({ ...base, restricted: true })).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_flag"] });
    expect(classify({ ...base, restricted: false }).learning_eligible).toBe(true);
    for (const bad of ["ja", 1, 0, null, {}]) expect(classify({ ...base, restricted: bad }), String(bad)).toMatchObject({ learning_eligible: false, learning_blocks: ["restricted_flag"] });
  });

  it("økonomi- og helseverktøy (finance_*, health_*) og økonomi-/helsejobber er aldri læring, selv i en ellers berettiget familie, uansett bokstavstørrelse", () => {
    for (const tool of ["finance_stripe", "finance", "FINANCE_VIPPS", "health_ingest", "health", "Health_Sync"]) {
      expect(classify({ source: "tool_execution", action_class: "A", tool_name: tool, ...OK_FACTS }), tool).toMatchObject({ task_family: "tool.read", learning_eligible: false, learning_blocks: ["restricted_domain"] });
    }
    for (const tool of ["calendar_read", "financial_news", "healthcheck", "finances", ""]) expect(classify({ source: "tool_execution", action_class: "A", tool_name: tool, ...OK_FACTS }).learning_eligible, tool).toBe(true);
    for (const job of [...FINANCE_JOBS, ...HEALTH_JOBS]) expect(classify({ source: "scheduler_job", job_name: job, ...OK_FACTS }).learning_blocks, job).toContain("restricted_domain");
  });

  it("flere begrensninger samles (ingen skjuler en annen), og en ukjent familie er aldri berettiget", () => {
    const d = classify({ source: "conversation_turn", memory_space: "health", data_sensitivity: "SECRET_RESTRICTED", restricted: true });
    expect([...d.learning_blocks].sort()).toEqual(["restricted_flag", "restricted_sensitivity", "restricted_space"]);
    expect(d.learning_eligible).toBe(false);
    expect(classify({ source: "nope", ...OK_FACTS })).toMatchObject({ learning_eligible: false, learning_blocks: ["unknown_family"] });
  });

  it("egenskapstest (20 000 tilfeldige fakta): berettiget betyr alltid en berettiget familie med tak A og ingen begrensning (uavhengig orakel)", () => {
    let s = 12345;
    const rnd = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)] as T;
    const sources = ["scheduler_job", "agent_task", "tool_execution", "conversation_turn", "situation_assessment", "incident", "commitment", "x", undefined];
    const jobs = [...BRIEFING_JOBS, ...MAINTENANCE_JOBS, "ukjent", undefined];
    const profiles = ["research", "verifier", "coding", "executive", "x", undefined];
    const classes = ["A", "B", "C", "D", "x", undefined];
    const tools = ["calendar_read", "finance_x", "health_x", "Finance", undefined];
    const stages = ["ignore", "remember", "inform", "suggest", "act", "act_notify", "escalate", "x", undefined];
    const spaces = ["personal", "business", "project", "health", "home", "guest", "shared", "x", undefined];
    const sens = ["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED", "x", undefined];
    const flags = [true, false, undefined, "x"];
    let eligible = 0;
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i += 1) {
      const facts = { source: pick(sources), job_name: pick(jobs), agent_profile: pick(profiles), action_class: pick(classes), tool_name: pick(tools), situation_stage: pick(stages), memory_space: pick(spaces), data_sensitivity: pick(sens), restricted: pick(flags) };
      const d = classifyTaskFamily(facts);
      if (!d.learning_eligible) continue;
      eligible += 1;
      seen.add(d.task_family);
      expect(ELIGIBLE, JSON.stringify(facts)).toContain(d.task_family);
      expect(d.risk_ceiling).toBe("A");
      expect(d.learning_blocks).toEqual([]);
      expect(["health", "guest", "x"], JSON.stringify(facts)).not.toContain(facts.memory_space);
      expect(["SECRET_RESTRICTED", "x", undefined], JSON.stringify(facts)).not.toContain(facts.data_sensitivity);
      expect(facts.restricted === true || facts.restricted === "x", JSON.stringify(facts)).toBe(false);
      if (facts.source === "tool_execution") expect(String(facts.tool_name).toLowerCase().startsWith("finance") || String(facts.tool_name).toLowerCase().startsWith("health"), JSON.stringify(facts)).toBe(false);
      if (facts.source === "scheduler_job") expect([...FINANCE_JOBS, ...HEALTH_JOBS], JSON.stringify(facts)).not.toContain(facts.job_name);
    }
    // Ikke vakuøs: tilfellene dekker alle fem berettigede familier, og et solid antall berettigede svar ble kontrollert mot oraklet.
    expect(eligible).toBeGreaterThan(150);
    expect([...seen].sort()).toEqual([...ELIGIBLE].sort());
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
    expect(CI_SOURCE_MAP.filter((s) => s.erasure === "plan_row").map((s) => s.id)).toEqual(["messages", "situation_signal_log", "incidents"]);
    expect(CI_SOURCE_MAP.filter((s) => s.erasure === "append_only_debt").map((s) => s.id)).toEqual(["tool_executions", "events"]);
  });

  it("kartet er frosset", () => {
    expect(Object.isFrozen(CI_SOURCE_MAP)).toBe(true);
    for (const s of CI_SOURCE_MAP) {
      expect(Object.isFrozen(s), s.id).toBe(true);
      for (const list of [s.families, s.scope_columns, s.ref_columns, s.feature_columns, s.raw_columns]) expect(Object.isFrozen(list), s.id).toBe(true);
    }
  });
});
