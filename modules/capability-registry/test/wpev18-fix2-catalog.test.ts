import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CapabilityCatalogPort, CatalogEntry } from "@jarvis/contracts";
import { CapabilityRegistryError } from "../src/errors.ts";
import { CapabilityLifecycleService } from "../src/service.ts";
import { standardCatalogEntries } from "./support/fakes.ts";
import { DISCOVERY, OWNER, RELEASE, SUITE, auditRows, countRows, key, nextSlug, register, specInput, startCtx, step, versionView, walkTo, type Ctx } from "./support/harness.ts";
import { seedTenants } from "./support/db.ts";

/**
 * WP-EV18 fiks-runde 2: KATALOGEN (en annen komponents DATA) i registreringen, aktiveringen og seedingen.
 *  B-L3:  duplikater (samme `tool_id.action` to ganger) gir en rekkefølgeavhengig klasse: avvist lukket (`catalog_invalid:duplicate`) også ved registrering og aktivering, ikke bare ved seeding.
 *  B-L5 (S33): en ugyldig katalogoppføring for en referert handling avvises (`catalog_invalid`), aldri brukt som fakta.
 *  B-I2:  en katalogport som kaster gir en LUKKET `catalog_unavailable` (aldri portens egen tekst; fail-closed; revidert som et avslag). Trygge kanter (avvikling) trenger ikke katalogen og går fortsatt.
 *  B-L4:  «forseglet» er kun «minst én grandfathered skill finnes»; en første seeding der ingenting kan seedes avvises (`catalog_invalid:no_seedable`), uten rader.
 */
const MARK = "CATALOG_ECHO_MARKER_91d2";
const T = "fx2-catalog";
let ctx: Ctx;
let tenantCounter = 0;

beforeAll(async () => {
  ctx = await startCtx("ev18-fix2-catalog", [T]);
}, 180_000);
afterAll(async () => {
  await ctx.db.stop();
});
beforeEach(() => {
  ctx.catalog.catalogEntries = standardCatalogEntries();
  ctx.catalog.catalogGaps = [];
});

const entry = (tool_id: string, action: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({ tool_id, action, risk: "A", effect: "read", network: "none", sensitivity: "business", step_up_required: false, source: "tool_manifest", ...over });
const E2_DELETE = { effect: "delete", risk: "C" } as const;

const svcWith = (catalog: CapabilityCatalogPort): CapabilityLifecycleService =>
  new CapabilityLifecycleService({ pool: ctx.db.appPool, clock: ctx.clock, authority: ctx.authority, catalog, ids: ctx.ids, events: ctx.publisher });

async function freshTenant(): Promise<string> {
  tenantCounter += 1;
  const tenant = `fx2-cat-${tenantCounter}`;
  await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
  return tenant;
}

const reasonOf = async (p: Promise<unknown>): Promise<{ reason: string; detail: string | null; message: string; code: string }> => {
  try {
    await p;
  } catch (error) {
    if (error instanceof CapabilityRegistryError) return { reason: error.reason, detail: error.detail, message: error.message, code: error.code };
    throw error;
  }
  return { reason: "OK", detail: null, message: "", code: "" };
};

const tableCounts = async (tenant: string): Promise<number[]> =>
  Promise.all(["capability_registry_skills", "capability_registry_versions", "capability_registry_transitions"].map((t) => countRows(ctx.db.adminPool, t, tenant)));

const registerInput = (tenant: string, tool: [string, string], over: Record<string, unknown> = {}): never =>
  ({ tenant_id: tenant, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rg"), slug: nextSlug("c2"), spec: specInput({ tool_refs: [{ tool_id: tool[0], action: tool[1] }] }), source_ref: "radar.1", ...over }) as never;

describe("B-L3: duplikater i katalogen avvises lukket ved registrering og aktivering (i begge rekkefølger)", () => {
  const lowFirst = (): CatalogEntry[] => [entry("dup", "do_it"), entry("dup", "do_it", E2_DELETE)];
  const highFirst = (): CatalogEntry[] => [entry("dup", "do_it", E2_DELETE), entry("dup", "do_it")];

  it.each([
    ["lav klasse først", lowFirst],
    ["høy klasse først", highFirst]
  ])("registrering av en skill som refererer det duplikate verktøyet (%s): catalog_invalid:duplicate, ingen rader, revidert uten verktøynavn", async (_name, make) => {
    const t = await freshTenant();
    ctx.catalog.catalogEntries = make();
    const out = await reasonOf(ctx.service.registerSkill(registerInput(t, ["dup", "do_it"])));
    expect(out).toMatchObject({ reason: "catalog_invalid", detail: "duplicate", message: "capability_registry:catalog_invalid:duplicate", code: "DB_DATA.CONSTRAINT_VIOLATION" });
    expect(await tableCounts(t)).toEqual([0, 0, 0]);
    const denied = await auditRows(ctx.db.adminPool, t, "capability_registry.register_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]?.["reason"]).toBe("catalog_invalid");
    expect(JSON.stringify(denied[0])).not.toMatch(/dup|do_it/);
  });

  it("et duplikat for et ANNET verktøy blokkerer også (hele katalogen er ugyldig, som ved seeding): ingen rekkefølgeavhengig klasse kan oppstå", async () => {
    const t = await freshTenant();
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry("notes", "list_notes")];
    expect((await reasonOf(ctx.service.registerSkill(registerInput(t, ["notes", "read_notes"])))).detail).toBe("duplicate");
    expect(await tableCounts(t)).toEqual([0, 0, 0]);
  });

  it("registerVersion avviser det samme", async () => {
    const t = await freshTenant();
    const base = await register(ctx, t);
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), entry("notes", "read_notes", { risk: "B" })];
    const out = await reasonOf(ctx.service.registerVersion({ tenant_id: t, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: base.id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" }));
    expect(out).toMatchObject({ reason: "catalog_invalid", detail: "duplicate" });
    expect(await countRows(ctx.db.adminPool, "capability_registry_versions", t)).toBe(1);
  });

  it.each([
    ["lav klasse først", (): CatalogEntry[] => [entry("notes", "read_notes"), entry("notes", "read_notes", E2_DELETE), entry("notes", "list_notes")]],
    ["høy klasse først", (): CatalogEntry[] => [entry("notes", "read_notes", E2_DELETE), entry("notes", "read_notes"), entry("notes", "list_notes")]]
  ])("aktivering med et duplikat i katalogen (%s): catalog_invalid:duplicate, tilstanden er uendret (aldri en klasse som avhenger av rekkefølgen)", async (_name, make) => {
    const t = await freshTenant();
    const s = await register(ctx, t);
    await walkTo(ctx, t, s.id, s.version, "APPROVED");
    ctx.catalog.catalogEntries = make();
    const out = await reasonOf(step(ctx, t, s.id, s.version, "ACTIVE", { actor: RELEASE }));
    expect(out).toMatchObject({ reason: "catalog_invalid", detail: "duplicate" });
    expect((await versionView(ctx, t, s.id, s.version)).state).toBe("APPROVED");
  });

  it("seeding avviste duplikater fra før (uendret), og et katalog uten duplikater fungerer som før", async () => {
    const t = await freshTenant();
    ctx.catalog.catalogEntries = [entry("a", "x"), entry("a", "x")];
    expect(await reasonOf(ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" }))).toMatchObject({ reason: "catalog_invalid", detail: "duplicate" });
    ctx.catalog.catalogEntries = [entry("a", "x"), entry("a", "y")];
    expect((await ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" })).seeded_active).toBe(2);
  });
});

describe("B-L5 (S33): en ugyldig katalogoppføring for en referert handling avvises, aldri brukt som fakta", () => {
  it.each([
    ["ukjent risikoklasse", { risk: "Z" }],
    ["ukjent effekt", { effect: "wipe" }],
    ["ukjent sensitivitet", { sensitivity: "secret" }],
    ["ukjent nett", { network: "tor" }],
    ["step_up_required som streng", { step_up_required: "yes" }],
    ["manglende kilde", { source: undefined }]
  ])("%s: registrering og aktivering gir catalog_invalid og ingen rad", async (_name, over) => {
    const t = await freshTenant();
    const ok = await register(ctx, t);
    await walkTo(ctx, t, ok.id, ok.version, "APPROVED");
    const rows = await tableCounts(t);
    const invalid = (e: CatalogEntry): CatalogEntry => ({ ...e, ...over }) as unknown as CatalogEntry;
    ctx.catalog.catalogEntries = [...standardCatalogEntries(), invalid(entry("badtool", "do_it"))];
    const reg = await reasonOf(ctx.service.registerSkill(registerInput(t, ["badtool", "do_it"])));
    expect(reg.reason, reg.message).toBe("catalog_invalid");
    expect(await tableCounts(t)).toEqual(rows);
    // aktivering av en eksisterende skill hvis verktøy NÅ har en ugyldig oppføring: samme avvisning (fail-closed), aldri en stille bruk
    ctx.catalog.catalogEntries = standardCatalogEntries().map((e) => (e.tool_id === "notes" && e.action === "read_notes" ? invalid(e) : e));
    const act = await reasonOf(step(ctx, t, ok.id, ok.version, "ACTIVE", { actor: RELEASE }));
    expect(act.reason, act.message).toBe("catalog_invalid");
    expect((await versionView(ctx, t, ok.id, ok.version)).state).toBe("APPROVED");
    expect(await tableCounts(t)).toEqual(rows);
  });
});

describe("B-I2: en katalogport som kaster gir en lukket catalog_unavailable (aldri portens tekst), og en trygg kant går fortsatt", () => {
  const hostile: ReadonlyArray<[string, CapabilityCatalogPort]> = [
    ["async kast", { entries: async () => { throw new Error(MARK); }, gaps: async () => [] }],
    ["synkront kast", { entries: () => { throw new Error(MARK); }, gaps: async () => [] } as never],
    ["avvist løfte", { entries: () => Promise.reject(new Error(MARK)), gaps: async () => [] }],
    ["kast av en streng", { entries: async () => { throw MARK; }, gaps: async () => [] }],
    ["ikke en liste", { entries: async () => undefined as never, gaps: async () => [] }],
    ["en getter som kaster i en oppføring", { entries: async () => [{ get tool_id(): string { throw new Error(MARK); }, action: "x" }] as never, gaps: async () => [] }],
    ["en funksjon i en oppføring", { entries: async () => [{ tool_id: "notes", action: "read_notes", extra: () => MARK }] as never, gaps: async () => [] }]
  ];

  it.each(hostile.map(([name, port]) => ({ name, port })))("$name: registrering, versjon og aktivering avvises lukket og revideres uten portens tekst; tilstanden er uendret", async ({ port }) => {
    const t = await freshTenant();
    const s = await register(ctx, t);
    await walkTo(ctx, t, s.id, s.version, "APPROVED");
    const broken = svcWith(port);
    const rows = await tableCounts(t);
    const reg = await reasonOf(broken.registerSkill(registerInput(t, ["notes", "read_notes"])));
    const ver = await reasonOf(broken.registerVersion({ tenant_id: t, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: s.id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" }));
    const v = await versionView(ctx, t, s.id, s.version);
    const act = await reasonOf(
      broken.transition({ tenant_id: t, actor: RELEASE, source: "ev.test", idempotency_key: key("act"), ev_capability_id: s.id, version: s.version, to_state: "ACTIVE", expected_prev_hash: v.head_hash, evidence: { kind: "canary", canary_ref: key("can"), result: "pass" } } as never)
    );
    for (const out of [reg, ver, act]) {
      expect(out.reason, out.message).toBe("catalog_unavailable");
      expect(out.message).toBe("capability_registry:catalog_unavailable");
      expect(out.code).toBe("WORKER_INFRA.STATE_UNKNOWN");
      expect(out.message).not.toContain(MARK);
    }
    expect(await tableCounts(t)).toEqual(rows);
    expect((await versionView(ctx, t, s.id, s.version)).state).toBe("APPROVED");
    // avslagene er revidert (som alle andre avslag), med en fast kode og uten portens tekst
    const denied = [...(await auditRows(ctx.db.adminPool, t, "capability_registry.register_denied")), ...(await auditRows(ctx.db.adminPool, t, "capability_registry.transition_denied"))].filter((r) => r["reason"] === "catalog_unavailable");
    expect(denied).toHaveLength(3);
    expect(Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM audit_events a WHERE row_to_json(a)::text LIKE '%' || $1 || '%'", [MARK])).rows[0]?.n)).toBe(0);
  });

  it.each(hostile.map(([name, port]) => ({ name, port })))("seeding ($name i entries()): catalog_unavailable og ingen rader", async ({ port }) => {
    const t = await freshTenant();
    const out = await reasonOf(svcWith(port).seedBaseline({ tenant_id: t, source: "ev.test" }));
    expect(out).toMatchObject({ reason: "catalog_unavailable", message: "capability_registry:catalog_unavailable", code: "WORKER_INFRA.STATE_UNKNOWN" });
    expect(out.message).not.toContain(MARK);
    expect(await tableCounts(t)).toEqual([0, 0, 0]);
  });

  it.each([
    ["async kast", async (): Promise<never> => { throw new Error(MARK); }],
    ["avvist løfte", (): Promise<never> => Promise.reject(new Error(MARK))],
    ["ikke en liste", async (): Promise<never> => undefined as never],
    ["en getter som kaster i et gap", async (): Promise<never> => [{ get connector_id(): string { throw new Error(MARK); } }] as never]
  ])("seeding (%s i gaps()): catalog_unavailable og ingen rader", async (_name, gaps) => {
    const t = await freshTenant();
    const out = await reasonOf(svcWith({ entries: async () => [entry("a", "x")], gaps }).seedBaseline({ tenant_id: t, source: "ev.test" }));
    expect(out).toMatchObject({ reason: "catalog_unavailable", message: "capability_registry:catalog_unavailable" });
    expect(await tableCounts(t)).toEqual([0, 0, 0]);
  });

  it.each([
    ["en null-oppføring", null],
    ["en streng som oppføring", "notes.read_notes"],
    ["et tall som oppføring", 7]
  ])("%s (leses, men er ikke en oppføring): catalog_invalid i registrering og seeding, ingen rader", async (_name, bad) => {
    const t = await freshTenant();
    const port: CapabilityCatalogPort = { entries: async () => [bad] as never, gaps: async () => [] };
    const reg = await reasonOf(svcWith(port).registerSkill(registerInput(t, ["notes", "read_notes"])));
    expect(reg).toMatchObject({ reason: "catalog_invalid", detail: "shape" });
    expect(await reasonOf(svcWith(port).seedBaseline({ tenant_id: t, source: "ev.test" }))).toMatchObject({ reason: "catalog_invalid" });
    expect(await tableCounts(t)).toEqual([0, 0, 0]);
  });

  it("en katalog som er nede stenger ikke trygge kanter: SANDBOX, VERIFIED og avvikling går (de bruker ikke katalogen), men APPROVED og ACTIVE avvises", async () => {
    const t = await freshTenant();
    const s = await register(ctx, t);
    const broken = svcWith({ entries: async () => { throw new Error(MARK); }, gaps: async () => [] });
    const move = async (to: "SANDBOX" | "VERIFIED" | "APPROVED" | "DEPRECATED"): Promise<string> => {
      const v = await versionView(ctx, t, s.id, s.version);
      const evidence =
        to === "SANDBOX" ? { kind: "sandbox_run", run_ref: key("run"), credential_scope: "sandbox" }
        : to === "VERIFIED" ? { kind: "eval_result", run_ref: key("ev"), suite_id: SUITE.suite_id, suite_digest: SUITE.digest, result: "pass" }
        : to === "DEPRECATED" ? { kind: "deprecation", reason_code: "owner_decision" }
        : undefined;
      const actor = to === "VERIFIED" ? RELEASE : to === "DEPRECATED" || to === "APPROVED" ? OWNER : DISCOVERY;
      const ref = key("ap");
      if (to === "APPROVED") ctx.authority.grant(ref, { tenant_id: t, ev_capability_id: s.id, version: s.version, spec_hash: v.spec_hash, target_state: "APPROVED" }, ctx.clock.now());
      return (await reasonOf(broken.transition({ tenant_id: t, actor, source: "ev.test", idempotency_key: key("mv"), ev_capability_id: s.id, version: s.version, to_state: to, expected_prev_hash: v.head_hash, ...(evidence !== undefined ? { evidence } : {}), ...(to === "APPROVED" ? { approval_ref: ref } : {}) } as never))).reason;
    };
    expect(await move("SANDBOX")).toBe("OK");
    expect(await move("VERIFIED")).toBe("OK");
    expect(await move("APPROVED")).toBe("catalog_unavailable");
    expect((await versionView(ctx, t, s.id, s.version)).state).toBe("VERIFIED");
    expect(await move("DEPRECATED")).toBe("OK");
    expect((await versionView(ctx, t, s.id, s.version)).state).toBe("DEPRECATED");
  });
});

describe("B-L4: «forseglet» er kun «minst én grandfathered skill finnes»; en første seeding der ingenting kan seedes avvises", () => {
  const e3 = (): CatalogEntry[] => [entry("infisical", "get_health"), entry("owner_controls", "kill_switch", { risk: "D", effect: "control", sensitivity: "restricted", step_up_required: true })];

  it("en første seeding med KUN E3-oppføringer: catalog_invalid:no_seedable, ingen rader, og tenanten er fortsatt uforseglet", async () => {
    const t = await freshTenant();
    ctx.catalog.catalogEntries = e3();
    const out = await reasonOf(ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" }));
    expect(out).toMatchObject({ reason: "catalog_invalid", detail: "no_seedable", message: "capability_registry:catalog_invalid:no_seedable" });
    expect(await tableCounts(t)).toEqual([0, 0, 0]);
    expect(await auditRows(ctx.db.adminPool, t, "capability_registry.transition")).toEqual([]);
    // en senere seeding med noe som kan seedes er den FØRSTE seedingen (ikke en etterfølger av en stille, tom en)
    ctx.catalog.catalogEntries = [...e3(), entry("notes", "read_notes")];
    const report = await ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" });
    expect(report).toMatchObject({ sealed_before: false, seeded_active: 1, registered_discovered: 0 });
    expect(report.rejected.map((r) => r.reason)).toEqual(["e3_rejected", "e3_rejected"]);
  });

  it("en første seeding der alt allerede er tatt av en annen skill (slug_taken) gir også no_seedable", async () => {
    const t = await freshTenant();
    ctx.catalog.catalogEntries = standardCatalogEntries().filter((e) => e.tool_id !== "later");
    const owner = await ctx.service.registerSkill({ tenant_id: t, actor: OWNER, source: "ev.test", idempotency_key: key("sq"), slug: "later.tool_x", spec: specInput(), source_ref: "owner.1" });
    expect(owner.replayed).toBe(false);
    ctx.catalog.catalogEntries = [entry("later", "tool_x")];
    const out = await reasonOf(ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" }));
    expect(out).toMatchObject({ reason: "catalog_invalid", detail: "no_seedable" });
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", t)).toBe(1);
  });

  it("en FORSEGLET tenant kan seedes på nytt uten at ingenting nytt er seedbart (idempotent: ingen feil), og med kun E3 som nytt: avvist i rapporten, ikke som feil", async () => {
    const t = await freshTenant();
    ctx.catalog.catalogEntries = [entry("notes", "read_notes"), entry("notes", "list_notes")];
    expect(await ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" })).toMatchObject({ sealed_before: false, seeded_active: 2 });
    const again = await ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" });
    expect(again).toMatchObject({ sealed_before: true, seeded_active: 0, registered_discovered: 0, already_present: 2 });
    ctx.catalog.catalogEntries = [...ctx.catalog.catalogEntries, entry("infisical", "get_health")];
    const more = await ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" });
    expect(more).toMatchObject({ sealed_before: true, seeded_active: 0, registered_discovered: 0, already_present: 2 });
    expect(more.rejected).toEqual([{ slug: "infisical.get_health", reason: "e3_rejected" }]);
  });

  it("en første seeding med minst én seedbar oppføring er uendret: E3-oppføringene står i rejected, resten er grandfathered ACTIVE", async () => {
    const t = await freshTenant();
    ctx.catalog.catalogEntries = [...e3(), entry("notes", "read_notes"), entry("mail", "send_mail", { risk: "C", effect: "send", network: "vendor", sensitivity: "private" })];
    const report = await ctx.service.seedBaseline({ tenant_id: t, source: "ev.test" });
    expect(report).toMatchObject({ sealed_before: false, seeded_active: 2, registered_discovered: 0, already_present: 0 });
    expect(report.rejected.map((r) => r.slug).sort()).toEqual(["infisical.get_health", "owner_controls.kill_switch"]);
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", t)).toBe(2);
  });
});
