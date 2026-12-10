import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_PAGE_MAX, type CatalogEntry, type CatalogGap } from "@jarvis/contracts";
import { computeDrift, detectDrift, reviewRequestsForDrift } from "../src/drift.ts";
import { baselineDigest } from "../src/service.ts";
import { grandfatheredCapabilityId } from "../src/skill.ts";
import { seedTenants, startRegistryDb } from "./support/db.ts";
import { standardCatalogEntries } from "./support/fakes.ts";
import { auditRows, countRows, expectReason, key, makeCtx, OWNER, register, step, walkTo, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 K8: seeding av eksisterende verktøy (grandfathered), nye katalogoppføringer (DISCOVERED, aldri ACTIVE), D-41-gap som synlig projeksjon og drift mot katalogen. Katalogen er DATA via porten; fixturen under er en
 * liten, håndbygd katalog (testen mot de ekte registrene ligger i `wpev18-seed-real.test.ts`).
 */
let ctx: Ctx;
let tenantCounter = 0;
beforeAll(async () => {
  const db = await startRegistryDb("ev18-seed");
  ctx = makeCtx(db);
}, 120_000);
afterAll(async () => {
  await ctx.db.stop();
});

async function freshTenant(): Promise<string> {
  tenantCounter += 1;
  const tenant = `seed-tenant-${tenantCounter}`;
  await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
  return tenant;
}

const entry = (tool_id: string, action: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  tool_id, action, risk: "A", effect: "read", network: "none", sensitivity: "business", step_up_required: false, source: "tool_manifest", ...over
});

/** Det eneste E3-verktøyet i standardkatalogen: avvises ved enhver seeding (aldri ACTIVE, uansett om tenanten er forseglet). */
const E3_REJECTED = { slug: "owner_controls.kill_switch", reason: "e3_rejected" } as const;

const GAPS: CatalogGap[] = [
  { connector_id: "calendar_x", capability: "Tilgangsstyring (deling)", status: "DEFERRED", reason: "Ikke bygget ennå; krever eget scope." },
  { connector_id: "mail_x", capability: "Slette e-post", status: "PARTIAL", reason: "Kun flytting til papirkurv." }
];

const stateRows = async (tenant: string): Promise<Array<{ slug: string; origin: string; state: string; version: string; actor_kind: string; activation_class: string; risk_class: string }>> => {
  const r = await ctx.db.adminPool.query(
    `SELECT s.slug, s.origin, h.to_state AS state, v.version, h.actor_kind, v.activation_class, v.risk_class
       FROM capability_registry_skills s
       JOIN capability_registry_versions v ON v.tenant_id = s.tenant_id AND v.ev_capability_id = s.ev_capability_id
       JOIN LATERAL (SELECT t.to_state, t.actor_kind FROM capability_registry_transitions t WHERE t.tenant_id = v.tenant_id AND t.ev_capability_id = v.ev_capability_id AND t.version = v.version ORDER BY t.seq DESC LIMIT 1) h ON true
      WHERE s.tenant_id = $1 ORDER BY s.slug`,
    [tenant]
  );
  return r.rows;
};

describe("baselineDigest (ren)", () => {
  const base = standardCatalogEntries();

  it("er uavhengig av rekkefølge og av `source`, og er et SHA-256", () => {
    const a = baselineDigest(base);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(baselineDigest([...base].reverse())).toBe(a);
    expect(baselineDigest(base.map((e) => ({ ...e, source: e.source === "tool_manifest" ? "connector_sdk" : "tool_manifest" })))).toBe(a);
  });

  it("endres av hvert faktum som styrer klassen, og av navn/handling og antall", () => {
    const a = baselineDigest(base);
    const change = (over: Partial<CatalogEntry>): string => baselineDigest(base.map((e, i) => (i === 0 ? { ...e, ...over } : e)));
    for (const over of [{ risk: "C" }, { effect: "write" }, { network: "vendor" }, { sensitivity: "restricted" }, { step_up_required: true }, { action: "renamed" }, { tool_id: "renamed" }] as Array<Partial<CatalogEntry>>) {
      expect(change(over)).not.toBe(a);
    }
    expect(baselineDigest(base.slice(1))).not.toBe(a);
    expect(baselineDigest([...base, entry("extra", "tool")])).not.toBe(a);
  });
});

describe("seedBaseline: første forsegling", () => {
  it("seeder hvert verktøy som grandfathered ACTIVE via system_seed, med utledet klasse og baseline-digest som bevis", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    ctx.catalog.catalogGaps = GAPS;
    const report = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test", task_id: "task.seed-1" });
    // E3 (authority) seedes ALDRI som ACTIVE: det rapporteres synlig i `rejected` og lagres ikke (B-M2/A-L5)
    expect(report).toMatchObject({ tenant_id: tenant, entries: 6, sealed_before: false, seeded_active: 5, registered_discovered: 0, already_present: 0, rejected: [E3_REJECTED] });
    expect(report.baseline_digest).toBe(baselineDigest(standardCatalogEntries()));
    expect(report.capability_gaps).toEqual(GAPS);

    const rows = await stateRows(tenant);
    expect(rows.map((r) => r.slug)).toEqual(["calendar.read_events", "mail.send_mail", "notes.list_notes", "notes.read_notes", "notes.write_note"]);
    for (const r of rows) {
      expect(r).toMatchObject({ origin: "grandfathered", state: "ACTIVE", version: "1.0.0", actor_kind: "system_seed" });
    }
    const byslug = Object.fromEntries(rows.map((r) => [r.slug, `${r.activation_class}/${r.risk_class}`]));
    expect(byslug).toEqual({ "calendar.read_events": "E2/A", "mail.send_mail": "E2/C", "notes.list_notes": "E1/A", "notes.read_notes": "E1/A", "notes.write_note": "E2/B" });
    expect(await ctx.reader.get(tenant, grandfatheredCapabilityId("owner_controls.kill_switch"))).toBeNull();
    for (const slug of Object.keys(byslug)) {
      const view = await ctx.reader.get(tenant, grandfatheredCapabilityId(slug));
      expect(view?.slug).toBe(slug);
      expect(view?.active_version).toBe("1.0.0");
    }
    const log = (await ctx.reader.transitionsSince(tenant, "0", 500)).entries;
    expect(log).toHaveLength(5);
    for (const e of log) {
      expect(e.from_state).toBeNull();
      expect(e.to_state).toBe("ACTIVE");
      expect(e.actor_ref).toBe("service:capability-seed");
      expect(e.task_id).toBe("task.seed-1");
      expect(e.evidence).toEqual({ kind: "baseline", baseline_digest: report.baseline_digest, catalog_ref: "catalog.baseline" });
    }
    expect((await ctx.service.verifyChain(tenant)).ok).toBe(true);
  });

  it("seedingen sender ingen hendelse (ingen forrige tilstand) og revideres per skill", async () => {
    const tenant = await freshTenant();
    const before = ctx.publisher.events.length;
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(ctx.publisher.events.length).toBe(before);
    const rows = (await auditRows(ctx.db.adminPool, tenant, "capability_registry.transition")).filter((r) => r["action"] === "none->ACTIVE");
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r["capability_class"]))).toEqual(new Set(["A", "B", "C"]));
    expect(rows.every((r) => r["actor_kind"] === "system" && r["person_id"] === "system")).toBe(true);
  });

  it("er idempotent: samme katalog gir ingen nye rader, og ingenting røres", async () => {
    const tenant = await freshTenant();
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    const rows = await countRows(ctx.db.adminPool, "capability_registry_transitions", tenant);
    const head = await ctx.reader.head(tenant);
    const again = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(again).toMatchObject({ sealed_before: true, seeded_active: 0, registered_discovered: 0, already_present: 5, rejected: [E3_REJECTED] });
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", tenant)).toBe(rows);
    expect(await ctx.reader.head(tenant)).toEqual(head);
  });

  it("er per tenant: en annen tenant får sin egen forsegling", async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    await ctx.service.seedBaseline({ tenant_id: a, source: "ev.test" });
    const second = await ctx.service.seedBaseline({ tenant_id: b, source: "ev.test" });
    expect(second).toMatchObject({ sealed_before: false, seeded_active: 5 });
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", b)).toBe(5);
  });

  it("en avviklet seedet skill gjenoppstår ikke ved ny seeding (sluggen finnes)", async () => {
    const tenant = await freshTenant();
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    const id = grandfatheredCapabilityId("notes.list_notes");
    await step(ctx, tenant, id, "1.0.0", "DEPRECATED");
    const again = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(again.already_present).toBe(5);
    expect((await ctx.reader.stateOf(tenant, id))?.state).toBe("DEPRECATED");
  });

  it("A-L5: `tool.action` er verktøyets EGEN slug: en annen skill kan ikke ta den mens verktøyet finnes i katalogen (slug_reserved)", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    await expectReason(register(ctx, tenant, { slug: "notes.read_notes" }), "slug_reserved");
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", tenant)).toBe(0);
    // et vanlig navn er fritt, også om det ligner
    await register(ctx, tenant, { slug: "notes.read_notes_plus" });
  });

  it("A-L5: en skill som tok navnet FØR verktøyet kom i katalogen blokkerer ikke seedingen: konflikten rapporteres (slug_taken), resten seedes, og skillen røres ikke", async () => {
    const tenant = await freshTenant();
    // verktøyet `notes.read_notes` finnes ikke i katalogen ennå: en annen skill (som peker på et annet verktøy) tar navnet
    ctx.catalog.catalogEntries = standardCatalogEntries().filter((e) => e.action !== "read_notes");
    const squatter = await register(ctx, tenant, { slug: "notes.read_notes", spec: { tool_refs: [{ tool_id: "notes", action: "list_notes" }] }, actor: OWNER });
    ctx.catalog.catalogEntries = standardCatalogEntries();
    const report = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(report).toMatchObject({ sealed_before: false, seeded_active: 4, already_present: 0 });
    expect(report.rejected).toEqual([{ slug: "notes.read_notes", reason: "slug_taken" }, E3_REJECTED]);
    const rows = await stateRows(tenant);
    expect(rows.find((r) => r.slug === "notes.read_notes")).toMatchObject({ origin: "manual", state: "DISCOVERED" });
    expect((await ctx.reader.get(tenant, squatter.id))?.versions[0]?.state).toBe("DISCOVERED");
  });

  it("A-L5: dedupe på VERKTØYREFERANSEN: en skill med slug `tool.action` som peker på nøyaktig det verktøyet er verktøyets egen (finnes fra før), uansett origin", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = [entry("notes", "list_notes")];
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    ctx.catalog.catalogEntries = [entry("notes", "list_notes"), entry("tasks", "list_tasks")];
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    // `tasks.list_tasks` er nå registrert som DISCOVERED av seedingen (origin discovered): en ny seeding ser at den er verktøyets egen, ikke en konflikt
    const again = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(again).toMatchObject({ seeded_active: 0, registered_discovered: 0, already_present: 2, rejected: [] });
  });

  it("A-L5: en seedet skill som har fått en NY versjon som peker på andre verktøy er fortsatt verktøyets egen (en tidligere versjons referanser teller)", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = [entry("notes", "list_notes"), entry("tasks", "list_tasks")];
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    const id = grandfatheredCapabilityId("notes.list_notes");
    await ctx.service.registerVersion({
      tenant_id: tenant, actor: OWNER, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: id, version: "2.0.0", spec: { tool_refs: [{ tool_id: "tasks", action: "list_tasks" }] }, source_ref: "radar.v2"
    });
    const again = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(again.rejected).toEqual([]);
    expect(again).toMatchObject({ seeded_active: 0, registered_discovered: 0, already_present: 2 });
  });
});

describe("seedBaseline: etter forseglingen", () => {
  it("en NY katalogoppføring blir DISCOVERED (aldri ACTIVE) via discovery-aktøren, og seedes ikke på nytt", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry("tasks", "list_tasks"), entry("tasks", "create_task", { risk: "B", effect: "write" })];
    const report = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(report).toMatchObject({ sealed_before: true, seeded_active: 0, registered_discovered: 2, already_present: 5, rejected: [E3_REJECTED] });
    const rows = await stateRows(tenant);
    const fresh = rows.filter((r) => r.slug.startsWith("tasks."));
    expect(fresh).toHaveLength(2);
    for (const r of fresh) expect(r).toMatchObject({ origin: "discovered", state: "DISCOVERED", actor_kind: "discovery" });
    expect(fresh.find((r) => r.slug === "tasks.create_task")).toMatchObject({ activation_class: "E2", risk_class: "B" });
    const again = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(again).toMatchObject({ seeded_active: 0, registered_discovered: 0, already_present: 7 });
    expect((await ctx.service.verifyChain(tenant)).ok).toBe(true);
  });

  it("en ny E3-oppføring avvises synlig (rapportert, ikke lagret) hver gang", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry("infisical", "read_secret", { risk: "D", sensitivity: "restricted" })];
    for (let i = 0; i < 2; i += 1) {
      const report = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
      expect(report.rejected).toEqual([{ slug: "infisical.read_secret", reason: "e3_rejected" }, E3_REJECTED]);
      expect(report).toMatchObject({ registered_discovered: 0, seeded_active: 0 });
    }
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", tenant)).toBe(5);
  });

  it("B-M2/A-L5: E3 seedes aldri som ACTIVE uansett tidspunkt: en NY tenant som seedes første gang med en katalog som har E3-verktøy (også ett som kom til senere) får dem avvist, ikke frosset", async () => {
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry("infisical", "rotate_all", { risk: "D", effect: "write", sensitivity: "restricted" }), entry("self_modification", "apply_patch", { risk: "D", effect: "write" })];
    const first = await ctx.service.seedBaseline({ tenant_id: await freshTenant(), source: "ev.test" });
    const second = await ctx.service.seedBaseline({ tenant_id: await freshTenant(), source: "ev.test" });
    for (const report of [first, second]) {
      expect(report).toMatchObject({ sealed_before: false, seeded_active: 5, registered_discovered: 0 });
      expect(report.rejected.map((r) => `${r.slug}:${r.reason}`)).toEqual(["infisical.rotate_all:e3_rejected", "owner_controls.kill_switch:e3_rejected", "self_modification.apply_patch:e3_rejected"]);
    }
    ctx.catalog.catalogEntries = standardCatalogEntries();
  });

  it("det er IKKE mulig å få en ny oppføring ACTIVE ved å seede igjen med en endret katalog", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry("sneaky", "do_it")];
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    const row = (await stateRows(tenant)).find((r) => r.slug === "sneaky.do_it");
    expect(row?.state).toBe("DISCOVERED");
    // ... og den kommer seg videre kun via den vanlige veien
    const id = (await ctx.reader.list(tenant, { state: "DISCOVERED" })).skills.find((s) => s.slug === "sneaky.do_it")!.ev_capability_id;
    await walkTo(ctx, tenant, id, "1.0.0", "SANDBOX");
  });
});

describe("seedBaseline: validering og atomisitet", () => {
  it("avviser en tom katalog og en ugyldig oppføring (ingenting skrives)", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = [];
    await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" }), "catalog_empty");
    ctx.catalog.catalogEntries = [{ ...entry("notes", "read_notes"), risk: "Z" } as never];
    await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" }), "catalog_invalid");
    ctx.catalog.catalogEntries = [{ ...entry("notes", "read_notes"), extra: 1 } as never];
    await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" }), "catalog_invalid");
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", tenant)).toBe(0);
  });

  it("avviser duplikater og en oppføring som ikke kan bli en gyldig slug", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = [entry("notes", "read_notes"), entry("notes", "read_notes", { risk: "B" })];
    expect((await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" }), "catalog_invalid")).detail).toBe("duplicate");
    ctx.catalog.catalogEntries = [entry("notes", "bad__action")];
    expect((await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" }), "catalog_invalid")).detail).toBe("slug");
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", tenant)).toBe(0);
  });

  it("er alt-eller-ingenting: en oppføring som ikke kan lagres tilbakestiller hele seedingen", async () => {
    const tenant = await freshTenant();
    const secretLike = ["sk", "-ant-", "abcdefghijklmnop"].join("");
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry(secretLike, "read_it")];
    await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" }), "spec_invalid");
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", tenant)).toBe(0);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", tenant)).toBe(0);
    ctx.catalog.catalogEntries = standardCatalogEntries();
  });

  it("avviser ugyldig inndata og en ugyldig gap-oppføring", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test", extra: 1 } as never), "spec_invalid");
    await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "Ev Test" }), "spec_invalid");
    ctx.catalog.catalogGaps = [{ connector_id: "x", capability: "", status: "DEFERRED", reason: "r" } as never];
    await expectReason(ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" }), "catalog_invalid");
    ctx.catalog.catalogGaps = [];
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", tenant)).toBe(0);
  });

  it("D-41-gap rapporteres som DEFERRED/PARTIAL (aldri stille utelatt), også ved en gjentatt seeding", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    ctx.catalog.catalogGaps = GAPS;
    const first = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    const second = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(first.capability_gaps.map((g) => g.status)).toEqual(["DEFERRED", "PARTIAL"]);
    expect(second.capability_gaps).toEqual(first.capability_gaps);
    ctx.catalog.catalogGaps = [];
  });

  it("en seedet skill er en vanlig skill: ny versjon går den vanlige veien og avvikler den seedede ved aktivering", async () => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    const id = grandfatheredCapabilityId("notes.read_notes");
    await ctx.service.registerVersion({
      tenant_id: tenant, actor: { kind: "discovery", ref: "service:radar-1" }, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: id, version: "1.1.0",
      spec: { tool_refs: [{ tool_id: "notes", action: "read_notes" }], eval_suite_ref: { suite_id: "golden-suite", digest: "a".repeat(64) } }, source_ref: "radar.item-8"
    });
    await walkTo(ctx, tenant, id, "1.1.0", "ACTIVE");
    expect((await ctx.reader.get(tenant, id))?.versions.map((v) => [v.version, v.state])).toEqual([["1.0.0", "DEPRECATED"], ["1.1.0", "ACTIVE"]]);
  });
});

describe("detectDrift: synlig, aldri stille", () => {
  const seeded = async (): Promise<string> => {
    const tenant = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries();
    ctx.catalog.catalogGaps = [];
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    return tenant;
  };

  it("ingen drift rett etter seeding, bortsett fra E3-verktøyet som aldri registreres (synlig som `unregistered_tool` med utledet klasse E3)", async () => {
    const tenant = await seeded();
    const report = await detectDrift(ctx.reader, tenant, ctx.catalog);
    expect(report.findings.map((f) => `${f.kind}:${f.tool_ref}`)).toEqual(["unregistered_tool:owner_controls.kill_switch"]);
    expect(report.findings[0]?.derived).toEqual({ risk_class: "D", activation_class: "E3" });
    expect(report).toMatchObject({ checked_skills: 5, checked_versions: 5, catalog_entries: 6 });
  });

  it("melder et verktøy som er borte, en endret klasse og et nytt verktøy uten skill", async () => {
    const tenant = await seeded();
    ctx.catalog.catalogEntries = [
      ...standardCatalogEntries().filter((e) => e.action !== "list_notes").map((e) => (e.action === "read_notes" ? { ...e, risk: "C" as const } : e)),
      entry("tasks", "list_tasks")
    ];
    const report = await detectDrift(ctx.reader, tenant, ctx.catalog);
    const summary = report.findings.map((f) => `${f.kind}:${f.slug ?? f.tool_ref}`).sort();
    expect(summary).toEqual(["class_raised:notes.read_notes", "tool_missing:notes.list_notes", "unregistered_tool:owner_controls.kill_switch", "unregistered_tool:tasks.list_tasks"]);
    const raised = report.findings.find((f) => f.kind === "class_raised");
    expect(raised).toMatchObject({ stored: { risk_class: "A", activation_class: "E1" }, derived: { risk_class: "C", activation_class: "E2" }, state: "ACTIVE" });
    ctx.catalog.catalogEntries = standardCatalogEntries();
  });

  it("gjennomgangsforespørsler for driften legges idempotent og flytter ingen tilstand", async () => {
    const tenant = await seeded();
    ctx.catalog.catalogEntries = standardCatalogEntries().filter((e) => e.action !== "list_notes");
    const report = await detectDrift(ctx.reader, tenant, ctx.catalog);
    const requests = reviewRequestsForDrift(tenant, report, { kind: "discovery", ref: "service:radar-1" }, "ev.capability-registry");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.reason_code).toBe("tool_missing");
    const head = await ctx.reader.head(tenant);
    const first = await Promise.all(requests.map((r) => ctx.reader.requestReview(r)));
    const second = await Promise.all(requests.map((r) => ctx.reader.requestReview(r)));
    expect(first.every((r) => r.inserted)).toBe(true);
    expect(second.every((r) => !r.inserted)).toBe(true);
    expect(await ctx.reader.head(tenant)).toEqual(head);
    expect((await ctx.reader.stateOf(tenant, grandfatheredCapabilityId("notes.list_notes")))?.state).toBe("ACTIVE");
    ctx.catalog.catalogEntries = standardCatalogEntries();
  });

  it("et nytt verktøy slutter å være `unregistered_tool` når det er registrert (DISCOVERED)", async () => {
    const tenant = await seeded();
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry("tasks", "list_tasks")];
    const refs = async (): Promise<string[]> => (await detectDrift(ctx.reader, tenant, ctx.catalog)).findings.map((f) => `${f.kind}:${f.tool_ref}`);
    expect(await refs()).toEqual(["unregistered_tool:owner_controls.kill_switch", "unregistered_tool:tasks.list_tasks"]);
    await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(await refs()).toEqual(["unregistered_tool:owner_controls.kill_switch"]);
    ctx.catalog.catalogEntries = standardCatalogEntries();
  });

  it("en avviklet skill gir ikke `tool_missing`", async () => {
    const tenant = await seeded();
    await step(ctx, tenant, grandfatheredCapabilityId("notes.list_notes"), "1.0.0", "DEPRECATED");
    ctx.catalog.catalogEntries = standardCatalogEntries().filter((e) => e.action !== "list_notes");
    expect((await detectDrift(ctx.reader, tenant, ctx.catalog)).findings.map((f) => `${f.kind}:${f.tool_ref}`)).toEqual(["unregistered_tool:owner_controls.kill_switch"]);
    ctx.catalog.catalogEntries = standardCatalogEntries();
  });

  it("avviser en ugyldig katalogoppføring (aldri en stille tom sammenligning)", async () => {
    const tenant = await seeded();
    ctx.catalog.catalogEntries = [{ ...entry("notes", "read_notes"), effect: "fly" } as never];
    await expectReason(detectDrift(ctx.reader, tenant, ctx.catalog), "catalog_invalid");
    ctx.catalog.catalogEntries = standardCatalogEntries();
  });

  it("leser alle sider når det finnes flere skills enn én side (510)", async () => {
    const tenant = await freshTenant();
    const many = Array.from({ length: 510 }, (_, i) => entry(`tool${i}`, `act${i}`));
    ctx.catalog.catalogEntries = many;
    const report = await ctx.service.seedBaseline({ tenant_id: tenant, source: "ev.test" });
    expect(report.seeded_active).toBe(510);
    const drift = await detectDrift(ctx.reader, tenant, ctx.catalog);
    expect(drift.checked_skills).toBe(510);
    expect(drift.findings).toEqual([]);
    // sidestørrelsen er kappet ved taket også når kalleren ber om mer, og en markør peker videre
    const capped = await ctx.reader.list(tenant, { limit: 100_000 });
    expect(capped.skills).toHaveLength(CAPABILITY_PAGE_MAX);
    expect(capped.next_after).toBe(capped.skills[CAPABILITY_PAGE_MAX - 1]?.ev_capability_id);
    const rest = await ctx.reader.list(tenant, { limit: 100_000, after: capped.next_after as string });
    expect(rest.skills).toHaveLength(10);
    expect(rest.next_after).toBeNull();
    ctx.catalog.catalogEntries = many.slice(0, 509);
    const missing = await detectDrift(ctx.reader, tenant, ctx.catalog);
    expect(missing.findings.map((f) => `${f.kind}:${f.slug}`)).toEqual(["tool_missing:tool509.act509"]);
    ctx.catalog.catalogEntries = standardCatalogEntries();
  }, 120_000);

  it("computeDrift over det samme gir samme svar som detectDrift (leseflaten er den eneste kilden)", async () => {
    const tenant = await seeded();
    const views = [];
    for (const s of (await ctx.reader.list(tenant, { limit: 500 })).skills) views.push((await ctx.reader.get(tenant, s.ev_capability_id))!);
    expect(computeDrift(views, standardCatalogEntries())).toEqual(await detectDrift(ctx.reader, tenant, ctx.catalog));
  });
});
