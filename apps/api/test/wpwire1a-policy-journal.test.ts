import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import type { PolicyAuditSinkStats } from "@jarvis/core";
import { ControlCenterRegistry, ExecutiveService, ExecutiveTransport, controlSection, type ControlCenterReport, type ControlSection } from "@jarvis/executive";
import type { PolicyAuditStats } from "@jarvis/policy";
import type { ToolDefinition, ToolInvocationContext } from "@jarvis/tool-gateway";
import { createAuthorityCenter } from "../src/control-center/authority.ts";
import { POLICY_JOURNAL_FLAG, POLICY_JOURNAL_MAX_DENIES, POLICY_JOURNAL_MAX_GROUPS } from "../src/control-center/policy-journal.ts";
import { registerControlCenters } from "../src/control-center/register.ts";
import { productionToolDefinitions } from "./support/production-tools.ts";
import { ScriptedPool, type RecordedQuery, type ScriptedRule } from "./support/scripted-pool.ts";

/**
 * WP-WIRE1a: visningen av den varige policy-journalen (ekte SQL og RLS bevises i wpwire1a-policy-journal-db.test.ts, ekte sammensetning i wpwire1a-policy-journal-flight.test.ts).
 * Her: AV er usynlig (ingen spørring, byte-like seksjoner), PÅ krever eksakt `on` OG sluk `db`, og visningen bærer kun lukkede, redigerte og klippede felter.
 */
const NOW = new Date("2027-01-01T12:00:00.000Z");
const ME: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-owner", memory_space_id: "personal", session_id: "s", device_id: "dev-current", channel: "web", auth_strength: "signed" };
const DEFS: ToolDefinition[] = productionToolDefinitions();
const HERE = dirname(fileURLToPath(import.meta.url));

const SINK: PolicyAuditSinkStats = {
  mode: "db", queued: 0, max_queue: 2_000, max_per_tenant: 1_600, pressure: "ok", written: 12, rejected_full: 0, rejected_tenant_cap: 0, rejected_invalid: 0, skipped_unattributable: 0, flush_failures: 0, consecutive_failures: 0,
  last_failure_at: null, last_failure: null, last_written_at: NOW.toISOString(), degraded: false
};
const GATEWAY: PolicyAuditStats = { sink: "external", in_memory: 0, dropped_in_memory: 0, sink_failures: 0, sink_rejected: 0, last_failure_at: null, last_failure: null };
const policyAudit = (): { gateway: PolicyAuditStats; sink: PolicyAuditSinkStats } => ({ gateway: GATEWAY, sink: SINK });

type Rows = Array<Record<string, unknown>>;
interface Journal { totals?: Rows | Error; groups?: Rows; denies?: Rows }

const journalRules = (j: Journal = {}): ScriptedRule[] => [
  { match: /groups_total/, rows: j.groups ?? [{ decision: "DENY", reason: "kill_switch_active", capability_class: "A", n24: 1, n7: 3, groups_total: 2 }, { decision: "ALLOW", reason: "class_a_read", capability_class: "A", n24: 5, n7: 9, groups_total: 2 }] },
  { match: /decision = 'DENY'/, rows: j.denies ?? [{ decided_at: new Date("2027-01-01T11:00:00.000Z"), tool_id: "executive", action: "get_control_center", capability_class: "A", reason: "kill_switch_active", actor_kind: "person", process: "api" }] },
  { match: /FROM policy_decisions/, rows: j.totals ?? [{ decision: "ALLOW", n24: 5, n7: 9 }, { decision: "DENY", n24: 1, n7: 3 }] }
];

const journalQueries = (pool: ScriptedPool): RecordedQuery[] => pool.queries.filter((q) => /policy_decisions/.test(q.sql));

async function report(opts: { pool: ScriptedPool; policyJournal?: true; ownerHttp?: boolean }): Promise<ControlCenterReport> {
  const center = createAuthorityCenter({
    pool: opts.pool.asPool(),
    env: {},
    // To eier-tenanter, leserens IKKE først: journalen leses under leserens egen tenant, ikke under en annen av eierens.
    authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-other", "tenant-owner"] },
    toolGateway: { list: () => DEFS, get: (t: string, a: string) => DEFS.find((d) => d.tool_id === t && d.action === a), policyFlags: () => ({ class_d_pipeline_enforced: true, credential_binding_active: true }) },
    ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] },
    killSwitch: { currentStateDurable: async () => null },
    policyAudit,
    ...(opts.policyJournal ? { policyJournal: opts.policyJournal } : {})
  });
  const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
  registry.register(center);
  // Eierens HTTP-rute sier `ownerHttpResponse`; uten den finnes journalen ikke (se «modellveien» under).
  return (await registry.report("authority", ME, opts.ownerHttp === false ? {} : { ownerHttpResponse: true })) as ControlCenterReport;
}

const journalSection = (r: ControlCenterReport): ControlSection | undefined => r.sections.find((s) => s.id === "policy_journal");

describe("AV og PÅ i Autoritet-senteret", () => {
  it("AV: ingen spørring mot journalen og ingen seksjon; PÅ: samme seksjoner byte for byte, og journalen sist", async () => {
    const offPool = new ScriptedPool(journalRules());
    const off = await report({ pool: offPool });
    expect(journalQueries(offPool)).toEqual([]);
    expect(journalSection(off)).toBeUndefined();

    const onPool = new ScriptedPool(journalRules());
    const on = await report({ pool: onPool, policyJournal: true });
    expect(journalQueries(onPool)).toHaveLength(3);
    expect(on.sections.at(-1)?.id).toBe("policy_journal");
    expect(JSON.stringify(on.sections.slice(0, -1))).toBe(JSON.stringify(off.sections));
    expect(JSON.stringify(on.actions)).toBe(JSON.stringify(off.actions));
  });

  it("alle spørringene kjører tenant-skopet under leserens tenant og SELEKTERER aldri person, sesjon, oppgave eller spor", async () => {
    const pool = new ScriptedPool(journalRules());
    await report({ pool, policyJournal: true });
    for (const q of journalQueries(pool)) {
      expect(q.tenant).toBe("tenant-owner");
      expect(q.sql).toMatch(/WHERE tenant_id = \$1/);
      expect(q.sql).not.toMatch(/person_id|session_id|task_id|trace_id|\*\s+FROM/);
    }
    // Vinduene regnes fra senterets klokke: nå minus 24 timer og nå minus 7 døgn (avslagslisten har ingen grense i tid).
    const [h24, d7] = [new Date(NOW.getTime() - 86_400_000), new Date(NOW.getTime() - 7 * 86_400_000)];
    expect(journalQueries(pool).map((q) => q.params)).toEqual([["tenant-owner", h24, d7], ["tenant-owner", h24, d7], ["tenant-owner"]]);
    const source = readFileSync(join(HERE, "..", "src", "control-center", "policy-journal.ts"), "utf8");
    for (const sql of source.match(/`[^`]*FROM policy_decisions[^`]*`/g) ?? []) expect(sql).not.toMatch(/person_id|session_id|task_id|trace_id/);
  });

  it("innholdet: tellinger per vindu, grunn og klasse, og de nyeste avslagene med kun lukkede felter", async () => {
    const section = journalSection(await report({ pool: new ScriptedPool(journalRules()), policyJournal: true })) as ControlSection;
    expect(section.status).toBe("OK");
    expect(section.summary_no).toContain("Siste 24 t: 6 avgjørelser (1 avslag). Siste 7 d: 12 (3 avslag).");
    expect(section.items.map((i) => i.id)).toEqual(["journal_totals", "journal_group_1", "journal_group_2", "journal_deny_1"]);
    expect(section.items[0]?.facts).toEqual({ allow_24h: 5, deny_24h: 1, allow_7d: 9, deny_7d: 3 });
    // Vanligste først (7 døgn), uansett rekkefølgen radene kom i.
    expect(section.items[1]?.facts).toEqual({ decision: "ALLOW", reason: "class_a_read", capability_class: "A", count_24h: 5, count_7d: 9 });
    expect(section.items[2]?.facts).toEqual({ decision: "DENY", reason: "kill_switch_active", capability_class: "A", count_24h: 1, count_7d: 3 });
    expect(section.items[3]).toMatchObject({
      label: "Avslag: executive.get_control_center", observed_at: "2027-01-01T11:00:00.000Z",
      facts: { decided_at: "2027-01-01T11:00:00.000Z", tool_id: "executive", action: "get_control_center", capability_class: "A", reason: "kill_switch_active", actor_kind: "person", process: "api" }
    });
    for (const item of section.items) expect(Object.keys(item.facts ?? {})).not.toEqual(expect.arrayContaining(["person_id", "session_id", "task_id", "trace_id"]));
  });

  it("grensene er 20 avslag og 40 grupper (faste tall), og flere kombinasjoner enn det sies det fra om", async () => {
    expect([POLICY_JOURNAL_MAX_DENIES, POLICY_JOURNAL_MAX_GROUPS]).toEqual([20, 40]);
    const groups = Array.from({ length: 47 }, (_, i) => ({ decision: "ALLOW", reason: `reason_${i}`, capability_class: "A", n24: 1, n7: 1, groups_total: 47 }));
    const pool = new ScriptedPool(journalRules({ groups }));
    const section = journalSection(await report({ pool, policyJournal: true })) as ControlSection;
    expect(section.items.filter((i) => i.id.startsWith("journal_group_"))).toHaveLength(40);
    expect(section.summary_no).toContain("7 sjeldnere grunnkombinasjoner vises ikke.");
    expect(pool.queries.find((q) => /decision = 'DENY'/.test(q.sql))?.sql).toContain("ORDER BY decided_at DESC, decision_id LIMIT 20");
    // Rå kombinasjoner hentes med et høyt tak, så sammenslåingen (samme grove kode) skjer før grensen på 40.
    expect(pool.queries.find((q) => /groups_total/.test(q.sql))?.sql).toContain("LIMIT 1000");
  });

  it("rå kombinasjoner utover taket telles med i det som ikke vises", async () => {
    const groups = [{ decision: "ALLOW", reason: "class_a_read", capability_class: "A", n24: 1, n7: 1, groups_total: 1_500 }];
    const section = journalSection(await report({ pool: new ScriptedPool(journalRules({ groups })), policyJournal: true })) as ControlSection;
    expect(section.summary_no).toContain("1499 sjeldnere grunnkombinasjoner vises ikke.");
  });

  it("fiendtlig radinnhold redigeres og klippes, og ukjente verdier blir «ukjent»", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const groups = [{ decision: "SNEAKY", reason: `lekkasje ${token}\u0000\u001b[31m rødt`, capability_class: "Z", n24: 1, n7: 1, groups_total: 1 }];
    const denies = [{ decided_at: "ikke en dato", tool_id: `${"x".repeat(119)}\u{1F600}`, action: "a".repeat(400), capability_class: "D", reason: "r".repeat(300), actor_kind: "root", process: null }];
    const section = journalSection(await report({ pool: new ScriptedPool(journalRules({ groups, denies })), policyJournal: true })) as ControlSection;
    const text = JSON.stringify(section);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/\\u0000|\\u001b/);
    const group = section.items.find((i) => i.id === "journal_group_1");
    expect(group?.facts).toMatchObject({ decision: "DENY", capability_class: "ukjent" });
    const deny = section.items.find((i) => i.id === "journal_deny_1");
    expect(deny?.facts).toMatchObject({ decided_at: null, actor_kind: "ukjent", process: null });
    expect(String(deny?.facts?.["reason"]).length).toBe(120);
    expect(String(deny?.facts?.["action"]).length).toBe(120);
    const tool = String(deny?.facts?.["tool_id"]);
    expect(tool).toBe("x".repeat(119));
    expect(/[\ud800-\udfff]/.test(tool)).toBe(false);
  });

  it("en journal som ikke kan leses gir UKJENT seksjon uten feiltekst; resten av senteret står", async () => {
    const pool = new ScriptedPool(journalRules({ totals: new Error("SELECT * FROM policy_decisions failed for tenant-owner") }));
    const result = await report({ pool, policyJournal: true });
    const section = journalSection(result) as ControlSection;
    expect(section).toMatchObject({ status: "UNKNOWN", measured: false, items: [] });
    expect(section.summary_no).toBe("Ikke målt: journalen kunne ikke leses (Error)");
    expect(result.sections.find((s) => s.id === "policies")?.items.map((i) => i.id)).toContain("policy_audit");
  });
});

describe("register.ts: PÅ krever eksakt `on` OG sluk `db`", () => {
  async function sectionsFor(env: Record<string, string>, withSink: boolean): Promise<string[]> {
    const pool = new ScriptedPool(journalRules());
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registerControlCenters(registry, {
      pool: pool.asPool(), env, toolGateway: { list: () => DEFS, get: () => undefined } as never,
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] } as never,
      killSwitch: { currentStateDurable: async () => null },
      ...(withSink ? { policyAudit } : {})
    });
    const result = (await registry.report("authority", ME, { ownerHttpResponse: true })) as ControlCenterReport;
    expect(journalQueries(pool).length > 0).toBe(result.sections.some((s) => s.id === "policy_journal"));
    return result.sections.map((s) => s.id);
  }

  it("flagget eksakt `on` og sluk koblet: seksjonen finnes", async () => {
    expect(await sectionsFor({ [POLICY_JOURNAL_FLAG]: "on" }, true)).toContain("policy_journal");
  });

  it("andre verdier, og sluk AV, gir ingen seksjon og ingen spørring", async () => {
    for (const value of ["", "true", "ON", " on", "1", "off"]) expect(await sectionsFor({ [POLICY_JOURNAL_FLAG]: value }, true), value).not.toContain("policy_journal");
    expect(await sectionsFor({}, true)).not.toContain("policy_journal");
    expect(await sectionsFor({ [POLICY_JOURNAL_FLAG]: "on" }, false)).not.toContain("policy_journal");
  });
});

describe("modellveien får aldri journalen (kun eierens HTTP-rute)", () => {
  const CLOUD = { provider: "anthropic", model: "claude-sonnet-5" };
  const LOCAL = { provider: "gemma_local", model: "gemma" };

  function transportWithJournal(pool: ScriptedPool): ExecutiveTransport {
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registry.register(createAuthorityCenter({
      pool: pool.asPool(), env: {}, authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-owner"] }, toolGateway: { list: () => DEFS, get: () => undefined },
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] }, killSwitch: { currentStateDurable: async () => null }, policyAudit, policyJournal: true
    }));
    return new ExecutiveTransport(new ExecutiveService({} as never, { controlCenters: registry, servedLocally: (m) => m.provider === LOCAL.provider }));
  }

  async function ask(parameters: Record<string, JsonValue>, context: Omit<ToolInvocationContext, "identity">): Promise<{ text: string; queries: number }> {
    const pool = new ScriptedPool(journalRules());
    const result = await transportWithJournal(pool).invoke("get_control_center", parameters, "", { identity: ME, ...context });
    return { text: JSON.stringify(result.data), queries: journalQueries(pool).length };
  }

  it("senteret og oversikten: uten HTTP-merket, og med en modell i løkka (sky eller lokal), finnes verken spørring eller seksjon; kun eierens rute får den", async () => {
    for (const parameters of [{ center: "authority" }, {}]) {
      const owner = await ask(parameters, { resultAudience: "owner_http" });
      expect(owner.queries, JSON.stringify(parameters)).toBe(3);
      expect(owner.text).toContain("policy_journal");
      for (const context of [{}, { servingModel: CLOUD }, { servingModel: LOCAL }, { resultAudience: "owner_http" as const, servingModel: CLOUD }, { resultAudience: "owner_http" as const, servingModel: LOCAL }]) {
        const model = await ask(parameters, context);
        expect(model.queries, `${JSON.stringify(parameters)} ${JSON.stringify(context)}`).toBe(0);
        expect(model.text).not.toContain("policy_journal");
        expect(model.text).not.toContain("journal_");
      }
    }
  });

  it("registeret uten HTTP-merket (også den finansfrie skybyggingen) gir ingen seksjon og ingen spørring", async () => {
    const pool = new ScriptedPool(journalRules());
    expect(journalSection(await report({ pool, policyJournal: true, ownerHttp: false }))).toBeUndefined();
    expect(journalQueries(pool)).toEqual([]);
  });

  it("samtidige bygginger deler aldri svar mellom eierens rute og et modellkall", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => { release = done; });
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registry.register({
      id: "authority", title_no: "Autoritet", description_no: "test",
      async build(ctx) {
        await gate;
        return { sections: [controlSection({ id: ctx.ownerHttpResponse === true ? "eier" : "modell", title_no: "S", source: "test", summary_no: "s", observed_at: NOW.toISOString() })], actions: [] };
      }
    });
    const pending = [registry.report("authority", ME, { ownerHttpResponse: true }), registry.report("authority", ME, {}), registry.overview(ME, { ownerHttpResponse: true }), registry.overview(ME, {})] as const;
    release();
    const [owner, model, ownerOverview, modelOverview] = await Promise.all(pending);
    expect(owner?.sections.map((s) => s.id)).toEqual(["eier"]);
    expect(model?.sections.map((s) => s.id)).toEqual(["modell"]);
    expect(ownerOverview.centers[0]?.sections.map((s) => s.id)).toEqual(["eier"]);
    expect(modelOverview.centers[0]?.sections.map((s) => s.id)).toEqual(["modell"]);
  });

  it("HTTP-merket settes kun ett sted i produksjonskoden: i `/control`-ruten i server.ts", () => {
    const root = join(HERE, "..", "..", "..");
    // Et sted som SETTER merket (egenskap, tilordning eller kortform) - ikke lesing (`context.resultAudience`), ikke typedeklarasjonen (`resultAudience?:`) og ikke gatewayens videreføring av kallerens verdi.
    // Også `x.resultAudience = …` (med `??=`, `||=`, `&&=`) og `["resultAudience"]: …`; av gatewayens videreføring unntas kun selve uttrykket, aldri resten av linjen.
    const setter = /(?<!\w)resultAudience["'`\]]*\s*(?::|(?:\?\?|\|\||&&)?=(?!=))|(?<![.\w])resultAudience\s*[,}]/;
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(path); }
        else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) {
          for (const line of readFileSync(path, "utf8").split("\n")) {
            if (setter.test(line.replace(/resultAudience: request\.resultAudience(?=\s*[},])/g, "")) && !/^\s*(\*|\/\/|\/\*)/.test(line)) hits.push(`${relative(root, path)}: ${line.trim()}`);
          }
        }
      }
    };
    for (const top of ["apps", "modules", "packages"]) for (const name of readdirSync(join(root, top))) if (existsSync(join(root, top, name, "src"))) walk(join(root, top, name, "src"));
    expect(hits).toEqual([expect.stringMatching(/^apps\/api\/src\/server\.ts: .*action: "get_control_center".*resultAudience: "owner_http"/)]);
  });
});
