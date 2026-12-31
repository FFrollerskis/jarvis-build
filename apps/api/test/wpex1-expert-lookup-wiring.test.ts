import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PROTECTED_DATA_HIDDEN_NOTE, type IdentityContext } from "@jarvis/contracts";
import { LOOKUP_SECTIONS, PgScopeResolver, RISK_CLASSES, readExpertPack, searchExpertPacks, systemClock } from "@jarvis/expert-registry";
import { renderToolResultTextForLocal, type ToolResultMessage } from "@jarvis/provider-adapters";
import { EXPERT_HIGH_RISK_DISCLAIMER, EXPERT_RISK_CLASSES, EXPERT_SECTIONS, EXPERT_UNTRUSTED_NOTICE, ExpertPackTransport, type ExpertCaller } from "@jarvis/tool-gateway";
import { expertUnitCloudSafe } from "../src/cloud-expert-screen.ts";
import { screenToolResultForCloud } from "../src/cloud-tool-screen.ts";
import { expertLookupPort, expertLookupTools, parseExpertLookupFlag } from "../src/expert-lookup-wiring.ts";
import { T_A, P_A, registerOk, startHarness, type Harness } from "../../../modules/expert-registry/test/support/harness.ts";
import { asApp, insertFreshness, publishViaGate, type VersionRef } from "../../../modules/expert-registry/test/support/seed.ts";
import { NOW as PACK_NOW, claim, companyScope, draftPack, licensedSource, supportedDraft, type Raw } from "../../../modules/expert-registry/test/support/fixtures.ts";
import { parseExpertPack } from "../../../modules/expert-registry/src/expertise-adapter.ts";
import { pageOfSection, viewOfPack } from "../../../modules/expert-registry/src/lookup-content.ts";

/**
 * WP-EX1: koblingen (flagg, port, bruksregistrering) mot ekte Postgres. Registerets regler har egne tester i `modules/expert-registry`; flyten gjennom main.ts står i `wpex1-expert-lookup-flow.test.ts`.
 */
let h: Harness;
let ref: VersionRef;

const caller = (over: Partial<ExpertCaller> = {}): ExpertCaller => ({ tenant_id: T_A, person_id: P_A, memory_space: "business", protected_channel: true, task_id: "task-1", session_id: "ses-1", ...over });
const rows = async (sql: string): Promise<Array<Record<string, unknown>>> => (await h.db.adminPool.query(sql)).rows as Array<Record<string, unknown>>;
const usage = () => rows("SELECT expert_id, version_id, kind, binding, risk_class, company_ref, source, task_id, session_id, audit_ref, event_id FROM expert_usage_events ORDER BY occurred_at");
const lookupAudit = () => rows("SELECT tool_id, action, decision, capability_class, payload, task_id, session_id, person_id, tenant_id FROM audit_events WHERE type = 'expertise.lookup'");
const read = () => expertLookupPort(h.db.appPool).read(caller(), { expert_id: "pricing", section: "claims" });

const publish = async (draft: Raw): Promise<VersionRef> => {
  const r = await registerOk(h, T_A, draft);
  const published: VersionRef = { tenant: T_A, expert_id: r.plan.expert_id, version_id: r.plan.version_id, space: "business" };
  await publishViaGate(h.db, published);
  return published;
};

/** En pakke med alle seksjonene (og ett lisensiert claim), så skjermens feltlister prøves mot registerets ekte utdata. */
const richPack = (expert_id: string, over: Parameters<typeof draftPack>[0] = {}): Raw => {
  const open = { claim_refs: ["c-001"], evidence_refs: [], taint: { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: "global" };
  return {
    ...draftPack({ expert_id, domain: expert_id.replaceAll("-", "_"), ...over }),
    checklists: [{ ...open, checklist_id: "k-1", title: "Before launch", items: [{ item_id: "i-1", text: "Confirm the buyer segment.", claim_refs: ["c-002"] }] }],
    decision_trees: [{ ...open, tree_id: "t-1", title: "Choose a model", root_node_id: "n-1", jurisdictions: ["GLOBAL"], as_of: "2026-11-01", nodes: [{ node_id: "n-1", kind: "question", text: "How many tiers are needed?", branches: [{ when: { fact: "tiers", op: "gt", value: 2 }, next_node_id: "n-2" }], escalation: "none" }, { node_id: "n-2", kind: "outcome", text: "Use three tiers.", branches: [], escalation: "professional_verification" }] }],
    examples: [{ ...open, example_id: "e-1", title: "One plan", text: "A single plan was enough for the pilot." }],
    known_unknowns: [{ ...open, unknown_id: "u-1", kind: "gap", description: "Churn data is missing.", jurisdictions: ["GLOBAL"] }]
  };
};

beforeAll(async () => {
  h = await startHarness("ex1wi");
  ref = await publish(draftPack({ expert_id: "pricing", domain: "pricing" }));
  await publish(richPack("rich", { licensed: true }));
  await publish(richPack("house", { scope: companyScope(T_A) }));
}, 240_000);

afterAll(async () => {
  await h.stop();
});

const GUARDED = { restrictedContextGuard: true } as const;

describe("flagget", () => {
  it("KUN eksakt `on` registrerer verktøyene; alt annet gir en tom liste, og en ugyldig verdi logges", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const raw of [undefined, "", "off"]) {
      expect(parseExpertLookupFlag(raw), String(raw)).toBe(false);
      expect(expertLookupTools(raw === undefined ? {} : { JARVIS_EXPERT_LOOKUP: raw }, h.db.appPool, GUARDED), String(raw)).toEqual([]);
    }
    expect(error).not.toHaveBeenCalled();
    for (const raw of ["ON", "On", " on", "on\n", "true", "1", "yes", "enforce", "observe"]) {
      expect(expertLookupTools({ JARVIS_EXPERT_LOOKUP: raw }, h.db.appPool, GUARDED), JSON.stringify(raw)).toEqual([]);
    }
    expect(error).toHaveBeenCalledTimes(9);
    expect(expertLookupTools({ JARVIS_EXPERT_LOOKUP: "on" }, h.db.appPool, GUARDED).map((d) => `${d.tool_id}.${d.action}`).sort()).toEqual(["expert.read_pack", "expert.search_packs"]);
    error.mockRestore();
  });

  it("flagget på uten begrenset-kontekst-vakten gir ingen verktøy, og det logges; flagget av logger ingenting", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(expertLookupTools({}, h.db.appPool, { restrictedContextGuard: false })).toEqual([]);
      expect(expertLookupTools({ JARVIS_EXPERT_LOOKUP: "off" }, h.db.appPool, { restrictedContextGuard: false })).toEqual([]);
      expect(error).not.toHaveBeenCalled();
      expect(expertLookupTools({ JARVIS_EXPERT_LOOKUP: "on" }, h.db.appPool, { restrictedContextGuard: false })).toEqual([]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]?.[0])).toContain("expert_lookup_requires_restricted_context_guard");
    } finally {
      error.mockRestore();
    }
  });

  it("verktøyets seksjoner og risikoklasser er registerets egne (ingen avvikende kopi)", () => {
    expect([...EXPERT_SECTIONS]).toEqual([...LOOKUP_SECTIONS]);
    expect([...EXPERT_RISK_CLASSES]).toEqual([...RISK_CLASSES]);
  });
});

describe("bruken", () => {
  it("en lesing registreres i samme tenant (bruksregister + revisjon) FØR innholdet leveres", async () => {
    const before = (await usage()).length;
    const r = await read();
    expect(r.ok).toBe(true);
    const used = (await usage()).slice(before);
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ expert_id: "pricing", version_id: ref.version_id, kind: "output", binding: false, risk_class: "low", company_ref: `company:${T_A}`, source: "expert.lookup", task_id: "task-1", session_id: "ses-1" });
    const audit = await lookupAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tool_id: "expert", action: "read_pack", decision: "allow", capability_class: "A", tenant_id: T_A, person_id: P_A, task_id: "task-1", session_id: "ses-1" });
    expect(audit[0]!["payload"]).toMatchObject({ expert_id: "pricing", version_id: ref.version_id, section: "claims", units: 3, risk_class: "low", memory_space: "business", usage_event_id: used[0]!["event_id"], audit_ref: used[0]!["audit_ref"] });
    // revisjonen bærer referanser og tall, aldri pakketeksten
    expect(JSON.stringify(audit[0])).not.toContain("list price");
  });

  it("en korrelasjons-ID registeret ikke godtar utelates; lesingen registreres fortsatt", async () => {
    const r = await expertLookupPort(h.db.appPool).read(caller({ task_id: "task med mellomrom", session_id: "s".repeat(200) }), { expert_id: "pricing", section: "claims" });
    expect(r.ok).toBe(true);
    expect((await usage()).at(-1)).toMatchObject({ task_id: null, session_id: null });
  });

  it.each(["expert_usage_events", "audit_events"])("kan ikke skrivingen til %s lykkes, leveres INGENTING", async (table) => {
    await h.db.adminPool.query(`REVOKE INSERT ON ${table} FROM jarvis_app`);
    try {
      const before = { usage: (await usage()).length, audit: (await lookupAudit()).length };
      expect(await read()).toEqual({ ok: false, refused: "usage_not_recorded" });
      // uten bruksregistrering finnes heller ingen revisjonsrad om en lesing som ikke skjedde
      expect((await lookupAudit()).length).toBe(before.audit);
      if (table === "expert_usage_events") expect((await usage()).length).toBe(before.usage);
    } finally {
      await h.db.adminPool.query(`GRANT INSERT ON ${table} TO jarvis_app`);
    }
    expect(await read()).toMatchObject({ ok: true });
  });

  it("søk registrerer ingen bruk (det leveres ikke innhold)", async () => {
    const before = (await usage()).length;
    expect(await expertLookupPort(h.db.appPool).search(caller(), {})).toMatchObject({ ok: true });
    expect((await usage()).length).toBe(before);
  });
});

describe("skyskjermen mot registerets ekte utdata", () => {
  const identity = { person_id: P_A, tenant_id: T_A, memory_space_id: "business", session_id: "ses-c", device_id: "dev-1", channel: "web", auth_strength: "strong" } as unknown as IdentityContext;
  const toolResult = async (action: "read_pack" | "search_packs", parameters: Record<string, string | number | string[]>): Promise<ToolResultMessage> => {
    const transport = new ExpertPackTransport(expertLookupPort(h.db.appPool));
    const { data } = await transport.invoke(action, parameters, "c", { identity });
    return { tool_call_id: "c", tool_name: `expert__${action}`, execution_id: "e", success: true, at: new Date().toISOString(), source: `expert.${action}`, output: data! };
  };
  const unitsOf = (out: ToolResultMessage): Array<Record<string, unknown>> => (out.output as { units: Array<Record<string, unknown>> }).units;

  it.each(EXPERT_SECTIONS.map((section) => ({ section })))("$section: global, offentlig innhold går uendret; lisensierte enheter holdes tilbake", async ({ section }) => {
    const out = await toolResult("read_pack", { expert_id: "rich", section });
    expect(out.output).toMatchObject({ ok: true, section });
    const screened = screenToolResultForCloud(out);
    const protectedUnits = unitsOf(out).filter((u) => u["protected"] === true);
    expect(unitsOf(out).length).toBeGreaterThan(protectedUnits.length);
    if (protectedUnits.length === 0) {
      expect(screened).toEqual({ result: out, withheld: 0 });
      expect(screened.result).toBe(out);
    } else {
      expect(screened.withheld).toBe(protectedUnits.length);
      expect(unitsOf(screened.result).every((u) => u["protected"] === false)).toBe(true);
      expect(JSON.stringify(screened.result.output)).not.toContain("licensed benchmark");
      // idempotent: det skjermede resultatet går urørt gjennom en gang til
      expect(screenToolResultForCloud(screened.result).result).toBe(screened.result);
    }
  });

  it("de lisensierte enhetene finnes faktisk i pakken (ellers er testen over vakuøs)", async () => {
    const out = await toolResult("read_pack", { expert_id: "rich", section: "claims" });
    expect(unitsOf(out).filter((u) => u["protected"] === true).map((u) => u["ref"])).toEqual(["c-lic"]);
  });

  it("en selskapspakke holdes tilbake i sin helhet, og søket viser skyen kun de globale", async () => {
    const out = await toolResult("read_pack", { expert_id: "house", section: "claims" });
    expect(out.output).toMatchObject({ ok: true, expert: { protected: true, scope: "company" } });
    const screened = screenToolResultForCloud(out);
    expect(screened.withheld).toBe(1);
    expect(JSON.stringify(screened.result.output)).not.toMatch(/list price|house/);

    const search = await toolResult("search_packs", { limit: 5 });
    const results = (search.output as { results: Array<{ expert_id: string }> }).results;
    expect(results.map((r) => r.expert_id).sort()).toEqual(["house", "pricing", "rich"]);
    const searched = screenToolResultForCloud(search);
    expect(searched.withheld).toBe(1);
    expect((searched.result.output as { results: Array<{ expert_id: string }> }).results.map((r) => r.expert_id).sort()).toEqual(["pricing", "rich"]);
    expect(screenToolResultForCloud(searched.result).result).toBe(searched.result);
  });

  it("et avslag fra registeret går urørt gjennom (det bærer ingen data)", async () => {
    const out = await toolResult("read_pack", { expert_id: "finnes-ikke", section: "claims" });
    expect(out.output).toMatchObject({ ok: false, refused: "not_available" });
    expect(screenToolResultForCloud(out).result).toBe(out);
  });

  // Disse publiserer egne pakker, så de står etter søketesten over.
  it("en prosedyre med ett steg som ikke kan til skyen holdes tilbake i sin helhet, også på sidene steget ikke selv står på", async () => {
    const draft = draftPack({ expert_id: "routine", domain: "routine" });
    const procedure = (draft["procedures"] as Raw[])[0]!;
    procedure["preconditions"] = [];
    procedure["steps"] = [
      { step_id: "s-1", text: "Check whether the customer has a diagnosis or takes medication.", claim_refs: ["c-001"] },
      { step_id: "s-2", text: "Confirm the customer identity.", claim_refs: ["c-001"] },
      { step_id: "s-3", text: "Send the offer to the customer.", claim_refs: ["c-002"] }
    ];
    await publish(draft);
    for (const limit of [2, 20]) {
      const seen: string[] = [];
      let offset: number | null = 0;
      while (offset !== null && seen.length < 20) {
        const out = await toolResult("read_pack", { expert_id: "routine", section: "procedures", offset, limit });
        seen.push(...unitsOf(out).map((u) => u["ref"] as string));
        expect(unitsOf(screenToolResultForCloud(out).result), `limit ${limit}, offset ${offset}`).toEqual([]);
        offset = (out.output as { next_offset: number | null }).next_offset;
      }
      expect(seen).toEqual(["p-001", "s-1", "s-2", "s-3"]);
    }
  });

  it("en claim utledet av offentlig OG lisensiert bevis går ikke til skyen", async () => {
    const draft = draftPack({ expert_id: "mixed", domain: "mixed", licensed: true });
    (draft["claims"] as Raw[]).push(claim("c-mix", { kind: "summary", statement: "A summary over both bases.", evidence_refs: [], derived_from: ["c-001", "c-lic"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" }));
    await publish(draft);
    const out = await toolResult("read_pack", { expert_id: "mixed", section: "claims" });
    expect(unitsOf(out).map((u) => u["ref"])).toEqual(["c-001", "c-002", "c-003", "c-lic", "c-mix"]);
    expect(unitsOf(screenToolResultForCloud(out).result).map((u) => u["ref"])).toEqual(["c-001", "c-002", "c-003"]);
  });
});

describe("delte grupper og skymodellen (`group_ok`)", () => {
  const identity = { person_id: P_A, tenant_id: T_A, memory_space_id: "business", session_id: "ses-g", device_id: "dev-1", channel: "web", auth_strength: "strong" } as unknown as IdentityContext;
  const bigStep = (n: number): string => `BIGSTEP-${n} ${"compare the value delivered with the nearest alternative and note the result. ".repeat(4)}`.slice(0, 290);
  const ITEMS = Array.from({ length: 16 }, (_, i) => `i-${i + 1}`);
  const STEPS = Array.from({ length: 10 }, (_, i) => `s-${i + 1}`);

  /** Offentlig, global lavrisikopakke: en prosedyre på 14 enheter og en sjekkliste på 16 punkter (begge større enn en side på 12 enheter / 3500 tegn). */
  const bigPack = (expert_id: string, lastStep = bigStep(10)): Raw => {
    const draft = draftPack({ expert_id, domain: expert_id.replaceAll("-", "_") });
    const base = (draft["procedures"] as Raw[])[0]!;
    draft["procedures"] = [{ ...base, preconditions: ["The cost base is known.", "The buyer segment is known.", "The alternative is known."], steps: STEPS.map((step_id, i) => ({ step_id, text: i === 9 ? lastStep : bigStep(i + 1), claim_refs: ["c-001"] })) }];
    draft["checklists"] = [{ checklist_id: "k-1", title: "Price review", items: ITEMS.map((item_id, i) => ({ item_id, text: `CHECKITEM-${i + 1} confirm the value.`, claim_refs: ["c-001"] })), claim_refs: ["c-001"], evidence_refs: [], taint: base["taint"], evidence_scope: "global" }];
    return draft;
  };

  type Port = ConstructorParameters<typeof ExpertPackTransport>[0];
  /** Alle sidene av en seksjon, gjennom den ekte transporten (samme resultatform som gatewayen gir motoren). */
  const pagesOf = async (expert_id: string, section: string, port: Port = expertLookupPort(h.db.appPool)): Promise<ToolResultMessage[]> => {
    const transport = new ExpertPackTransport(port);
    const pages: ToolResultMessage[] = [];
    for (let offset: number | null = 0; offset !== null && pages.length < 10; ) {
      const { data } = await transport.invoke("read_pack", { expert_id, section, offset }, "c", { identity });
      pages.push({ tool_call_id: "c", tool_name: "expert__read_pack", execution_id: "e", success: true, at: new Date().toISOString(), source: "expert.read_pack", output: data! });
      offset = (data as unknown as { next_offset: number | null }).next_offset;
    }
    return pages;
  };
  const unitsOf = (out: ToolResultMessage): Array<Record<string, unknown>> => (out.output as { units: Array<Record<string, unknown>> }).units;
  const refsOf = (pages: ToolResultMessage[]): unknown[] => pages.flatMap(unitsOf).map((u) => u["ref"]);

  it("skymodellen får hele prosedyren og sjekklisten over flere sider, og en lokal lesing av dem er ikke noe skyen ikke ville fått", async () => {
    await publish(bigPack("big"));
    for (const [section, refs] of [["procedures", ["p-001", "pre-1", "pre-2", "pre-3", ...STEPS]], ["checklists", ["k-1", ...ITEMS]]] as const) {
      const pages = await pagesOf("big", section);
      expect(pages.length, section).toBeGreaterThan(1);
      for (const page of pages) {
        const screened = screenToolResultForCloud(page);
        // `withheld === 0` er også det `conversation.ts` spør før en lokal lesing låser samtalen
        expect(screened.withheld, section).toBe(0);
        expect(screened.result).toBe(page);
      }
      expect(refsOf(pages), section).toEqual(refs);
      expect(pages.flatMap(unitsOf).every((u) => u["partial"] === true && u["group_ok"] === true), section).toBe(true);
    }
  });

  it("ett helsesteg på side 2 holder HELE prosedyren tilbake på side 1 og side 2", async () => {
    await publish(bigPack("big-health", "Check whether the customer has a diagnosis or takes medication."));
    const pages = await pagesOf("big-health", "procedures");
    expect(pages).toHaveLength(2);
    expect(refsOf([pages[0]!])).not.toContain("s-10");
    expect(refsOf([pages[1]!])).toContain("s-10");
    for (const page of pages) {
      expect(unitsOf(page).some((u) => "group_ok" in u)).toBe(false);
      const screened = screenToolResultForCloud(page);
      expect(screened.withheld).toBe(unitsOf(page).length);
      expect(unitsOf(screened.result)).toEqual([]);
    }
  });

  it("uten predikat (lasteren alene) holdes delte grupper tilbake fra skymodellen", async () => {
    const deps = { pool: h.db.appPool, clock: systemClock, scopes: new PgScopeResolver(h.db.appPool), recordUse: async () => true };
    const port: Port = { search: (who, query) => searchExpertPacks(deps, who, query), read: (who, query) => readExpertPack(deps, who, query as never) };
    for (const section of ["procedures", "checklists"]) {
      const pages = await pagesOf("big", section, port);
      expect(pages.length, section).toBeGreaterThan(1);
      for (const page of pages) expect(unitsOf(screenToolResultForCloud(page).result), section).toEqual([]);
    }
  });

  it("en full side av en delt gruppe med størst mulig metadata (høy risiko, 30 jurisdiksjoner, `group_ok`) når den lokale modellen uavkortet, også med merknadslinjen", async () => {
    // skjemaets grenser: id og domene 80 tegn, tittel 160, 30 jurisdiksjoner på 6 tegn, 8 spurte; punktene fyller sidebudsjettet, og merkene har plass i det
    const codes = Array.from({ length: 30 }, (_, i) => `NO-A${String(i + 1).padStart(2, "0")}`);
    const id = `split-${"x".repeat(74)}`;
    const draft = draftPack({ expert_id: id, domain: `split_${"y".repeat(74)}`, title: "Pricing review ".repeat(11).slice(0, 160).trim(), risk_class: "high", jurisdictions: codes });
    const base = (draft["procedures"] as Raw[])[0]!;
    draft["procedures"] = [];
    draft["checklists"] = [{ checklist_id: "k-1", title: "Price review", items: Array.from({ length: 40 }, (_, i) => ({ item_id: `i-${i + 1}`, text: `ITEM-${i + 1} ${"check the offer and note it. ".repeat(3)}`.slice(0, 66).trim(), claim_refs: ["c-001"] })), claim_refs: ["c-001"], evidence_refs: [], taint: base["taint"], evidence_scope: "global" }];
    const long = await publish(draft);
    await asApp(h.db, T_A, (c) => insertFreshness(c, long, "verified"));
    const transport = new ExpertPackTransport(expertLookupPort(h.db.appPool));
    const jurisdictions = codes.slice(0, 8);
    // `watch` viser ikke beskyttede data: transporten legger da til merknadslinjen
    for (const channel of ["web", "watch"]) {
      let offset: number | null = 0;
      let pages = 0;
      while (offset !== null && pages < 10) {
        const { data } = await transport.invoke("read_pack", { expert_id: id, section: "checklists", offset, limit: 20, jurisdictions }, "c", { identity: { ...identity, channel } as IdentityContext });
        const page = data as unknown as { ok: boolean; units: Array<{ ref: string; group_ok?: boolean }>; next_offset: number | null };
        expect(page.ok, JSON.stringify(page).slice(0, 400)).toBe(true);
        expect(page.units.every((u) => u.group_ok === true), channel).toBe(true);
        // ellers prøver testen ikke verste fall
        if (pages === 0) expect(JSON.stringify(page.units).length, channel).toBeGreaterThan(3_200);
        const message = renderToolResultTextForLocal({ tool_call_id: "c", tool_name: "expert__read_pack", execution_id: "x".repeat(120), success: true, at: new Date().toISOString(), trust: "untrusted", source: "expert.read_pack", bounds: { truncated: false, max_chars: 20_000 }, output: data! });
        expect(message, channel).not.toContain("[avkortet]");
        expect(message.includes(PROTECTED_DATA_HIDDEN_NOTE), channel).toBe(channel === "watch");
        for (const unit of page.units) expect(message, channel).toContain(`"ref":"${unit.ref}"`);
        offset = page.next_offset;
        pages += 1;
      }
      expect(pages, channel).toBeGreaterThan(1);
    }
  });
});

describe("den lokale modellen ser hele siden", () => {
  const LONG_ID = `long-${"x".repeat(75)}`;
  /** Lange enheter (de fleste i samme størrelse, den siste så stor skjemaet tillater) og lange metadata: det verste normaltilfellet. */
  const statement = (i: number): string => `LONGRULE-${i} ${"the price review procedure records the reasoning behind every discount level used by the sales team. ".repeat(i === 11 ? 19 : 6)}`;

  it("en full side med høy risiko og lange metadata når den lokale modellen uavkortet, med forbeholdet først, og sidene dekker alle enhetene", async () => {
    const draft = draftPack({ expert_id: LONG_ID, domain: `long_${"y".repeat(70)}`, title: "Pricing review ".repeat(10).trim(), risk_class: "high", jurisdictions: ["NO"] });
    const template = (draft["claims"] as Raw[])[0]!;
    draft["claims"] = Array.from({ length: 12 }, (_, i) => ({ ...template, claim_id: `c-9${String(i).padStart(2, "0")}`, statement: statement(i) }));
    draft["procedures"] = [];
    draft["changelog"] = [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: ["c-900"], from_version_id: null }];
    const long = await publish(draft);
    await asApp(h.db, T_A, (c) => insertFreshness(c, long, "verified"));

    const identity = { person_id: P_A, tenant_id: T_A, memory_space_id: "business", session_id: "ses-long", device_id: "dev-1", channel: "web", auth_strength: "strong" } as unknown as IdentityContext;
    const transport = new ExpertPackTransport(expertLookupPort(h.db.appPool));
    const seen: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null && pages < 20) {
      const { data } = await transport.invoke("read_pack", { expert_id: LONG_ID, section: "claims", jurisdictions: ["NO"], offset, limit: 20 }, "c", { identity });
      const page = data as unknown as { ok: boolean; units: Array<{ ref: string }>; next_offset: number | null; removed_units?: number };
      expect(page.ok, JSON.stringify(page).slice(0, 400)).toBe(true);
      const message = renderToolResultTextForLocal({ tool_call_id: "c", tool_name: "expert__read_pack", execution_id: "x".repeat(120), success: true, at: new Date().toISOString(), trust: "untrusted", source: "expert.read_pack", bounds: { truncated: false, max_chars: 20_000 }, output: data! });
      expect(message).not.toContain("[avkortet]");
      for (const text of [EXPERT_HIGH_RISK_DISCLAIMER, EXPERT_UNTRUSTED_NOTICE, "\"high_risk\"", "\"freshness\""]) {
        expect(message, text).toContain(text);
        expect(message.indexOf(text), text).toBeLessThan(message.indexOf("\"units\""));
      }
      for (const unit of page.units) expect(message).toContain(`"ref":"${unit.ref}"`);
      expect(page.removed_units).toBeUndefined();
      seen.push(...page.units.map((u) => u.ref));
      offset = page.next_offset;
      pages += 1;
    }
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => `c-9${String(i).padStart(2, "0")}`));
    expect(pages).toBeGreaterThan(1);
    // bruksraden bærer den effektive risikoen (pakkens), ikke den spørsmålet oppga
    expect((await usage()).filter((u) => u["expert_id"] === LONG_ID).map((u) => u["risk_class"])).toEqual(Array.from({ length: pages }, () => "high"));
  });
});

describe("hele veien fra verktøydefinisjonen", () => {
  const identity = (over: Partial<IdentityContext> = {}): IdentityContext => ({
    person_id: P_A, tenant_id: T_A, memory_space_id: "business", session_id: "ses-9", device_id: "dev-1", channel: "web", auth_strength: "strong", ...over
  }) as unknown as IdentityContext;

  it("transporten leverer innhold som data med ubetrodd-merknaden; en fremmed tenant får ingenting", async () => {
    const readDef = expertLookupTools({ JARVIS_EXPERT_LOOKUP: "on" }, h.db.appPool, GUARDED).find((d) => d.action === "read_pack")!;
    const out = (await readDef.transport.invoke("read_pack", { expert_id: "pricing", section: "claims" }, "c", { identity: identity() })).data as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, notice: expect.stringContaining("ubetrodd DATA") });
    expect(JSON.stringify(out["units"])).toContain("list price");
    const foreign = (await readDef.transport.invoke("read_pack", { expert_id: "pricing", section: "claims" }, "c", { identity: identity({ tenant_id: "tenant-b", person_id: "person-b" }) })).data;
    expect(foreign).toMatchObject({ ok: false, refused: "not_available" });
    expect(JSON.stringify(foreign)).not.toContain("list price");
  });
});

// Egne pakker publiseres inne i testene her (nederst), så testene over ikke påvirkes av dem.
describe("JARVIS_EXPERT_VERIFY i api: verifikasjonen ved bruk", () => {
  const identity = { person_id: P_A, tenant_id: T_A, memory_space_id: "business", session_id: "ses-v", device_id: "dev-1", channel: "web", auth_strength: "strong" } as unknown as IdentityContext;
  const LOOKUP = { JARVIS_EXPERT_LOOKUP: "on" };
  const VERIFY = { JARVIS_EXPERT_LOOKUP: "on", JARVIS_EXPERT_VERIFY: "on" };
  type Env = Readonly<Record<string, string>>;
  const call = async (env: Env, action: "read_pack" | "search_packs", parameters: Record<string, string | string[]>): Promise<Record<string, unknown>> => {
    const def = expertLookupTools(env, h.db.appPool, GUARDED).find((d) => d.action === action)!;
    return (await def.transport.invoke(action, parameters, "c", { identity })).data as Record<string, unknown>;
  };
  const readClaims = (env: Env, expert_id: string) => call(env, "read_pack", { expert_id, section: "claims" });
  const searchFor = async (env: Env, domain: string): Promise<string[]> => ((await call(env, "search_packs", { domains: [domain] }))["results"] as Array<{ expert_id: string }>).map((r) => r.expert_id);

  beforeAll(async () => {
    await publish(supportedDraft({ expert_id: "vfy-ok", domain: "vfy_ok" }));
    const removed = supportedDraft({ expert_id: "vfy-removed", domain: "vfy_removed" });
    (removed["claims"] as Raw[])[0] = claim("c-001", { statement: `The fee is fix${String.fromCodePoint(0x00ad)}ed.`, evidence_refs: ["src-gov", "src-std"] });
    await publish(removed);
  }, 120_000);

  it("KUN nøyaktig `on` kobler kontrollen på; en annen verdi gir ingen ekspertverktøy og logges, og uten oppslaget har flagget ingen virkning", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const raw of [undefined, "", "off", "on"]) {
        expect(expertLookupTools(raw === undefined ? LOOKUP : { ...LOOKUP, JARVIS_EXPERT_VERIFY: raw }, h.db.appPool, GUARDED), String(raw)).toHaveLength(2);
      }
      expect(error).not.toHaveBeenCalled();
      for (const raw of ["ON", "true", "1", "on ", "yes", "enforce"]) {
        expect(expertLookupTools({ ...LOOKUP, JARVIS_EXPERT_VERIFY: raw }, h.db.appPool, GUARDED), JSON.stringify(raw)).toEqual([]);
      }
      expect(error).toHaveBeenCalledTimes(6);
      expect(String(error.mock.calls[0]?.[0])).toContain("expert_lookup_verify_flag_invalid");
      expect(expertLookupTools({ JARVIS_EXPERT_VERIFY: "true" }, h.db.appPool, GUARDED)).toEqual([]);
      expect(error).toHaveBeenCalledTimes(6);
    } finally {
      error.mockRestore();
    }
  });

  it("på: en pakke uten uavhengig støtte (én utgiver og ett domene) holdes tilbake i søk og lesing og registreres ikke brukt; av: den leveres som før", async () => {
    const before = (await usage()).length;
    expect(await readClaims(VERIFY, "pricing")).toMatchObject({ ok: false, refused: "unsafe_content" });
    expect(await searchFor(VERIFY, "pricing")).toEqual([]);
    expect((await usage()).length).toBe(before);
    for (const off of [LOOKUP, { ...LOOKUP, JARVIS_EXPERT_VERIFY: "off" }]) {
      const out = await readClaims(off, "pricing");
      expect(out).toMatchObject({ ok: true });
      expect(JSON.stringify(out["units"])).toContain("list price");
      expect(await searchFor(off, "pricing")).toEqual(["pricing"]);
    }
  });

  it("på: en pakke med to uavhengige kilder (Q-26-regelen) leveres uendret", async () => {
    const on = await readClaims(VERIFY, "vfy-ok");
    expect(on).toMatchObject({ ok: true });
    expect(on["units"]).toEqual((await readClaims(LOOKUP, "vfy-ok"))["units"]);
    expect(await searchFor(VERIFY, "vfy_ok")).toEqual(["vfy-ok"]);
  });

  it("på: en versjon der importen uten verifikasjon fjernet tegn, holdes tilbake; av: den leveres", async () => {
    expect(await readClaims(VERIFY, "vfy-removed")).toMatchObject({ ok: false, refused: "unsafe_content" });
    expect(await searchFor(VERIFY, "vfy_removed")).toEqual([]);
    expect(await readClaims(LOOKUP, "vfy-removed")).toMatchObject({ ok: true });
  });
});

describe("et omstridt punkt gjennom den ekte skyskjermen: skymodellen får aldri påstandene uten forbeholdet", () => {
  const disputed = (over: Raw = {}, first: Raw = {}): Raw[] => {
    const d = draftPack();
    (d["sources"] as Raw[]).push(licensedSource("src-lic"));
    d["claims"] = [
      claim("c-001", { kind: "heuristic", statement: "The fee is usually 500 per year.", ...first }),
      claim("c-002", { kind: "heuristic", statement: "The fee is usually 700 per year.", evidence_refs: ["src-std"] }),
      claim("c-003", { statement: "The fee is paid to the registry." })
    ];
    d["procedures"] = [];
    d["decision_trees"] = [];
    d["examples"] = [];
    d["checklists"] = [];
    d["known_unknowns"] = [{ unknown_id: "u-dis", kind: "disputed", description: "Public sources disagree.", jurisdictions: ["GLOBAL"], claim_refs: ["c-001", "c-002"], evidence_refs: [], taint: { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: "global", ...over }];
    d["changelog"] = [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: ["c-001", "c-002", "c-003"], from_version_id: null }];
    const parsed = parseExpertPack(d);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.violations.slice(0, 4)));
    const built = viewOfPack(parsed.pack, { now: PACK_NOW, company_ref: null, user_ref: "user:p", protected_channel: true });
    if (!built.ok) throw new Error(built.reason);
    return [...pageOfSection(built.view, { section: "claims", offset: 0, limit: 20 }, PACK_NOW, expertUnitCloudSafe).units] as unknown as Raw[];
  };
  /** Lasterens enheter gjennom skyskjermen i samme form som verktøyet leverer dem. */
  const toCloud = (units: Raw[]): string[] => {
    const output = {
      ok: true, section: "claims", offset: 0, total_units: units.length, next_offset: null, units, notice: EXPERT_UNTRUSTED_NOTICE,
      expert: { expert_id: "pricing", version_id: `exv1_${"a".repeat(64)}`, title: "Pricing basics", domain: "pricing", jurisdictions: ["GLOBAL"], language: "en", risk_class: "low", scope: "global", protected: false }
    };
    const message: ToolResultMessage = { tool_call_id: "c", tool_name: "expert__read_pack", execution_id: "e", success: true, at: "2026-12-31T10:00:00.000Z", source: "expert.read_pack", output: output as never };
    const screened = screenToolResultForCloud(message).result.output as { units?: { ref: string }[] };
    return screened.units?.map((u) => u.ref) ?? [];
  };

  const LICENSED = { evidence_refs: ["src-lic"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" };
  const HELD = ["c-003"];
  it.each<[string, Raw, Raw, string[]]>([
    ["trygt forbehold og trygge påstander", {}, {}, ["c-001", "c-002", "c-003"]],
    ["forbeholdet viser til en lisensiert kilde", LICENSED, {}, HELD],
    ["forbeholdsteksten nevner helse", { description: "Sources disagree on whether people with a diagnosis count." }, {}, HELD],
    ["en påstand i punktet nevner helse: den andre går ikke alene", {}, { statement: "The fee is usually 500 per year for people with a diagnosis." }, HELD],
    ["en påstand i punktet hviler på en lisensiert kilde: den andre går ikke alene", {}, LICENSED, HELD]
  ])("%s", (_name, over, first, expected) => {
    expect(toCloud(disputed(over, first))).toEqual(expected);
  });
});
