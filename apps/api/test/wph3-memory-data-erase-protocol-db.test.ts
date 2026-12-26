import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ERASURE_PLAN_CHANGED, ErasureService, type ErasurePlanView, type ErasureScope } from "@jarvis/erasure";
import { LocalHashEmbedding, MemoryJsonExporter } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { MEMORY_DATA_AUDIT_TYPES, MemoryDataService, memoryDataLedgerId, type MemoryDataErased, type MemoryDataResult, type MemoryDataScopeInput } from "../src/memory-data.ts";
import { startH0Db, type H0Db } from "./support/h0-db.ts";
import { memoryWorld, seedMemoryWorld, type MemoryWorld } from "./support/wph3-memory-world.ts";

/**
 * WP-H3 fiksrunde 1 (D2 + D4, review A-M2/A-L1/B-1/B-2/B-4/A-I2): PROTOKOLLEN rundt den bekreftede slettingen, mot EKTE Postgres som EKTE app-rolle med EKTE `ErasureService` og `PolicyGateway`. Bevist:
 *  - plan = utførelse: for alle omfang (person, minneområde, tenant) er det planen teller NØYAKTIG det som slettes og står i kvitteringen (ingenting skjult, ingenting beholdt-men-slettet, bystander urørt), uten falsk `plan_changed` (også en open-loop med TO koblinger);
 *  - kvitteringsnøkkelen: samme nøkkel + annet omfang = 409 `idempotency_key_scope_mismatch` UANSETT status (fullført, feilet, ventende); feilet + samme omfang = NY utførelse med riktig kvittering (`error` nullstilt); ekte feil -> nytt forsøk -> replay;
 *  - «det bekreftede antallet er det som slettes» (TOCTOU): en rad som kommer inn (eller forsvinner) mellom forhåndsvisning og sletting gir ROLLBACK og 409 `plan_changed` med en fersk plan - ingenting slettet, kvittering `failed` med fast kode;
 *    HVA SOM IKKE ER BUNDET (PARTIAL, dokumentert): HVILKE rader - en bytting med samme antall oppdages ikke (testen under beviser at grensen er reell, ikke at den er ønsket);
 *  - høyst ÉN sletting om gangen per prosess (429 `erase_in_progress`, uten å røre databasen), også med en liten pool; en feilet opplåsing gir `release(true)` på lås-tilkoblingen.
 */
let db: H0Db;
const OWNER = "person-ep-owner";
const OTHER = "person-ep-other";
const NAMES = ["pvp", "pvi", "pvs", "pvb", "pvh", "pvt", "fother", "fsame", "pend", "real", "toctou", "less", "swap", "empty", "direct", "sem", "sem2", "unlock"] as const;
type WorldName = (typeof NAMES)[number];
const W = Object.fromEntries(NAMES.map((n) => [n, memoryWorld(`tenant-ep-${n}`, OWNER, OTHER)])) as Record<WorldName, MemoryWorld>;
const BY = memoryWorld("tenant-ep-bystander", "person-ep-foreign", "person-ep-foreign2");
const OWNER_TENANTS = NAMES.map((n) => W[n].tenant);
const idOf = (w: MemoryWorld, person = OWNER, extra: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: person, tenant_id: w.tenant, memory_space_id: "personal", session_id: "s-ep", device_id: "d-ep", channel: "web", auth_strength: "signed", ...extra
});
const KEY = (n: number | string): string => `erase-ep-${n}-0123456789`;
const BUSINESS: MemoryDataScopeInput = { kind: "memory_space", space: "business" };
const killSwitch = new KillSwitch();
let policy: PolicyGateway;
let erasure: ErasureService;
let service: MemoryDataService;
let tables: string[] = [];

const ok = <T>(r: MemoryDataResult<T>): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.status}:${r.error}`);
  return r.data;
};
const failure = <T>(r: MemoryDataResult<T>): Extract<MemoryDataResult<T>, { ok: false }> => {
  if (r.ok) throw new Error("expected a failure, got ok");
  return r;
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** WP-MC13b: hver revisjonsrad får nøyaktig ett ledd i revisjonskjeden (migrasjon 180), så de to tabellene vokser likt. */
const auditRows = (n: number): { audit_events: number; audit_event_chain: number } => ({ audit_events: n, audit_event_chain: n });

/** Radantall per tabell med `tenant_id` for én tenant (kun > 0), lest som superbruker i ÉN spørring. */
async function snapshot(tenant: string): Promise<Record<string, number>> {
  const sql = tables.map((t) => `SELECT '${t}' AS t, count(*)::int AS n FROM "${t}" WHERE tenant_id = $1`).join(" UNION ALL ");
  const rows = (await db.adminPool.query(sql, [tenant])).rows as Array<{ t: string; n: number }>;
  return Object.fromEntries(rows.filter((r) => r.n > 0).map((r) => [r.t, r.n]));
}
function diff(before: Record<string, number>, after: Record<string, number>): { lost: Record<string, number>; gained: Record<string, number> } {
  const lost: Record<string, number> = {};
  const gained: Record<string, number> = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const d = (before[t] ?? 0) - (after[t] ?? 0);
    if (d > 0) lost[t] = d;
    if (d < 0) gained[t] = -d;
  }
  return { lost, gained };
}
const countOf = async (table: string, tenant: string, extra = ""): Promise<number> => Number((await db.adminPool.query(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1 ${extra}`, [tenant])).rows[0].n);
const audits = async (tenant: string): Promise<Array<{ type: string; payload: Record<string, unknown> }>> =>
  (await db.adminPool.query("SELECT type, payload FROM audit_events WHERE tenant_id = $1 AND type LIKE 'memory_data.%' ORDER BY audit_id", [tenant])).rows;
interface ReceiptRow { status: string; error: string | null; scope_type: string; scope_summary: Record<string, unknown>; record_counts: Record<string, number>; completed_at: Date | null }
const receipt = async (tenant: string, key: string): Promise<ReceiptRow | undefined> =>
  (await db.adminPool.query("SELECT status, error, scope_type, scope_summary, record_counts, completed_at FROM erasure_requests WHERE request_id = $1", [memoryDataLedgerId(tenant, key)])).rows[0] as ReceiptRow | undefined;
const advisoryLocks = async (): Promise<number> => Number((await db.adminPool.query("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory'")).rows[0].n);

type Erasing = Pick<ErasureService, "previewErasure" | "executeErasure">;
/** Tjeneste mot den EKTE slettetjenesten, men med et innhugg rett FØR selve slettingen (etter forhåndsvisning, digest-sjekk og revisjon): her skjer TOCTOU-et. */
const racing = (beforeExecute: () => Promise<void>): Erasing => ({
  previewErasure: (s: ErasureScope) => erasure.previewErasure(s),
  executeErasure: async (p: Parameters<ErasureService["executeErasure"]>[0]) => { await beforeExecute(); return erasure.executeErasure(p); }
});
const serviceWith = (erasing: Erasing, pool: pg.Pool = db.appPool): MemoryDataService => new MemoryDataService({ pool, exporter: new MemoryJsonExporter(db.appPool), erasure: erasing });
const eraseParams = (key: string, plan: ErasurePlanView): { idempotencyKey: string; confirm: true; confirmPlanDigest: string } => ({ idempotencyKey: key, confirm: true, confirmPlanDigest: plan.plan_digest });

/** En åpen-løkke-rad kan ha flere koblinger (ingen CHECK forbyr det): her ticket-kobling OG churn-type på samme rad. */
async function seedLoops(tenant: string): Promise<void> {
  const tag = tenant.replace(/[^a-z0-9]/gi, "");
  const a = db.adminPool;
  await a.query("INSERT INTO support_tickets (ticket_id, tenant_id, memory_space_id, subject) VALUES ($1, $2, 'business', 'Syntetisk sak')", [`tk-${tag}-1`, tenant]);
  await a.query(
    `INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, ticket_id, loop_type, detection_key, reason) VALUES
       ($1, $4, 'business', $5, 'overdue_followup', $2, 'kun ticket-kobling'),
       ($3, $4, 'business', $5, 'customer_churn_risk', $6, 'ticket-kobling OG churn-type på samme rad'),
       ($7, $4, 'business', NULL, 'customer_churn_risk', $8, 'kun churn-type')`,
    [`ol-${tag}-1`, `dk-${tag}-1`, `ol-${tag}-2`, tenant, `tk-${tag}-1`, `dk-${tag}-2`, `ol-${tag}-3`, `dk-${tag}-3`]
  );
}

beforeAll(async () => {
  db = await startH0Db("wph3ep");
  const a = db.adminPool;
  const all = [...NAMES.map((n) => W[n]), BY];
  for (const w of all) await a.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [w.tenant]);
  for (const person of [OWNER, OTHER, BY.owner, BY.other]) await a.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  for (const n of NAMES) for (const person of [OWNER, OTHER]) await a.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [person, W[n].tenant, person === OWNER ? "owner" : "member"]);
  for (const person of [BY.owner, BY.other]) await a.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [person, BY.tenant]);
  for (const n of NAMES) if (n !== "empty") await seedMemoryWorld(a, W[n]);
  await seedMemoryWorld(a, BY);
  // Fiksrunde 2 (delta-review B-L2 / A-F5a): seeden har KUN en UTGÅENDE lenke (eierens minne -> den andres). Verdenen «pvi» får i tillegg en INNKOMMENDE lenke (den andres minne -> eierens), så en plan som bare ser fra-siden (`from_item_id`) feiler.
  await a.query(
    `INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by) VALUES ($1, 'personal', $2, $3, 'similar', 0.5, 'test')`,
    [W.pvi.tenant, W.pvi.ids.items.otherPerson, W.pvi.ids.items.personal]
  );
  await seedLoops(W.pvb.tenant);
  await seedLoops(W.pvt.tenant);
  // «empty»: de registrerte rommene, men ingen data
  const emptyTag = W.empty.tenant.replace(/[^a-z0-9]/gi, "");
  for (const space of ["personal", "business", "project", "home", "guest", "shared", "health"]) await a.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-${emptyTag}-${space}`, W.empty.tenant, space]);
  const r = await a.query(
    `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' ORDER BY 1`
  );
  tables = (r.rows as Array<{ table_name: string }>).map((x) => x.table_name).filter((t) => /^[a-z0-9_]+$/.test(t));
  // en feilbryter som kan slås på per tenant: en rad i `deadlines` kan ikke slettes mens flagget står (en ekte feil midt i slettingen, rullet tilbake)
  await a.query("CREATE TABLE wph3_fail_flag (tenant_id text PRIMARY KEY)");
  await a.query(
    `CREATE FUNCTION wph3_boom() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $fn$ BEGIN
       IF EXISTS (SELECT 1 FROM wph3_fail_flag WHERE tenant_id = OLD.tenant_id) THEN RAISE EXCEPTION 'intern feil med nokkel %', '${W.real.secrets.token}'; END IF; RETURN OLD; END $fn$`
  );
  await a.query("CREATE TRIGGER wph3_boom BEFORE DELETE ON deadlines FOR EACH ROW EXECUTE FUNCTION wph3_boom()");
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, authority: { owner_person_id: OWNER, owner_tenants: OWNER_TENANTS } });
  erasure = new ErasureService(db.appPool, policy, new LocalHashEmbedding());
  service = new MemoryDataService({ pool: db.appPool, exporter: new MemoryJsonExporter(db.appPool), erasure });
}, 300_000);

afterAll(async () => { await db?.stop(); }, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// A. Plan = utførelse
// ---------------------------------------------------------------------------------------------------------------------

async function planVsExec(label: string, w: MemoryWorld, scope: MemoryDataScopeInput): Promise<{
  res: MemoryDataResult<MemoryDataErased>; plan: ErasurePlanView; lost: Record<string, number>; gained: Record<string, number>;
  hidden: string[]; mismatch: Array<{ table: string; planned: number; lost: number }>; retainedChanged: string[];
  receiptVsLost: Array<{ table: string; receipt: number; lost: number }>; receiptVsPlan: Array<{ table: string; receipt: number; planned: number }>; bystanderUnchanged: boolean;
}> {
  const id = idOf(w);
  const before = await snapshot(w.tenant);
  const byBefore = await snapshot(BY.tenant);
  const plan = ok(await service.plan(id, scope));
  const res = await service.erase(id, scope, eraseParams(KEY(label), plan));
  const after = await snapshot(w.tenant);
  const byAfter = await snapshot(BY.tenant);
  const { lost, gained } = diff(before, after);
  const planned: Record<string, number> = Object.fromEntries(plan.deleted.map((d) => [d.table, d.count]));
  const hidden = Object.keys(lost).filter((t) => planned[t] === undefined);
  const mismatch = Object.keys(planned).filter((t) => (lost[t] ?? 0) !== planned[t]).map((t) => ({ table: t, planned: planned[t] as number, lost: lost[t] ?? 0 }));
  const retainedNamed = new Set(plan.retained.flatMap((x) => x.tables));
  // en tabell kan stå BÅDE i planen og i det som beholdes (delvis beholdt, f.eks. entiteter andres minner bruker): da er tapet dekket av `mismatch` (planlagt == tapt); tabeller som KUN beholdes, mister ingenting
  const retainedChanged = [...retainedNamed].filter((t) => planned[t] === undefined && before[t] !== undefined && (after[t] ?? 0) < (before[t] as number));
  const counts: Record<string, number> = res.ok ? res.data.record_counts : {};
  const receiptVsLost = [...new Set([...Object.keys(counts), ...Object.keys(lost)])].filter((t) => (counts[t] ?? 0) !== (lost[t] ?? 0)).map((t) => ({ table: t, receipt: counts[t] ?? 0, lost: lost[t] ?? 0 }));
  const receiptNonZero = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
  const receiptVsPlan = [...new Set([...Object.keys(receiptNonZero), ...Object.keys(planned)])].filter((t) => (receiptNonZero[t] ?? 0) !== (planned[t] ?? 0)).map((t) => ({ table: t, receipt: receiptNonZero[t] ?? 0, planned: planned[t] ?? 0 }));
  return { res, plan, lost, gained, hidden, mismatch, retainedChanged, receiptVsLost, receiptVsPlan, bystanderUnchanged: JSON.stringify(byBefore) === JSON.stringify(byAfter) };
}

describe("plan = utførelse: det planen teller er NØYAKTIG det som slettes og står i kvitteringen (alle tabeller med tenant_id)", () => {
  const expectConsistent = (r: Awaited<ReturnType<typeof planVsExec>>): void => {
    expect(r.res.ok, JSON.stringify(r.res.ok ? "" : r.res)).toBe(true);
    expect(r.hidden, "tabeller som mistet rader uten å stå i planen").toEqual([]);
    expect(r.mismatch, "planlagt antall er ikke det som ble borte").toEqual([]);
    expect(r.retainedChanged, "tabeller planen sier beholdes har mistet rader").toEqual([]);
    expect(r.receiptVsLost, "kvitteringen sier noe annet enn det som ble borte").toEqual([]);
    expect(r.receiptVsPlan, "kvitteringen sier noe annet enn planen").toEqual([]);
    expect(r.gained, "kun kvitteringen og de to revisjonsradene kommer til").toEqual({ erasure_requests: 1, ...auditRows(2) });
    expect(r.bystanderUnchanged).toBe(true);
  };

  it("person: lenkene (`memory_links`) som henger på personens minner står i planen og i kvitteringen (de ble tidligere bare slettet av FK-kaskaden), og den andre personens data er urørt", async () => {
    const r = await planVsExec("pvp", W.pvp, { kind: "person" });
    expectConsistent(r);
    expect(r.plan.deleted.find((d) => d.table === "memory_links")).toMatchObject({ count: 1, class: "derived" });
    expect(r.lost["memory_links"]).toBe(1);
    expect(ok(r.res).record_counts["memory_links"]).toBe(1);
    expect(r.lost["memory_items"]).toBeGreaterThan(0);
    expect(await countOf("memory_items", W.pvp.tenant, `AND owner_person_id = '${OTHER}'`)).toBe(1);
  });

  it("person: en INNKOMMENDE lenke (den andres minne -> eierens minne) står i planen, slettes og står i kvitteringen på lik linje med den utgående (B-L2): plan = utførelse = kvittering, og den andres minne er urørt", async () => {
    const w = W.pvi;
    // verdenen har to lenker mellom de samme to minnene, en i hver retning (seeden: utgående; testen: innkommende)
    const directions = (await db.adminPool.query("SELECT from_item_id, to_item_id, kind FROM memory_links WHERE tenant_id = $1 ORDER BY kind", [w.tenant])).rows;
    expect(directions).toEqual([
      { from_item_id: w.ids.items.personal, to_item_id: w.ids.items.otherPerson, kind: "related" },
      { from_item_id: w.ids.items.otherPerson, to_item_id: w.ids.items.personal, kind: "similar" }
    ]);
    const r = await planVsExec("pvi", w, { kind: "person" });
    expectConsistent(r);
    expect(r.plan.deleted.find((d) => d.table === "memory_links")).toMatchObject({ count: 2, class: "derived" });
    expect(r.lost["memory_links"]).toBe(2);
    expect(ok(r.res).record_counts["memory_links"]).toBe(2);
    expect(await countOf("memory_links", w.tenant)).toBe(0);
    expect(await countOf("memory_items", w.tenant, `AND owner_person_id = '${OTHER}'`)).toBe(1);
  });

  it("minneområde personal og health: planen = utførelse", async () => {
    const personal = await planVsExec("pvs", W.pvs, { kind: "memory_space", space: "personal" });
    expectConsistent(personal);
    expect(personal.lost["memory_links"]).toBe(1);
    expect(personal.lost["memory_vectors"]).toBe(2);
    const health = await planVsExec("pvh", W.pvh, { kind: "memory_space", space: "health" });
    expectConsistent(health);
    expect(health.lost).toEqual({ memory_items: 1 });
  });

  it("minneområde business med en open-loop med TO koblinger: telles ÉN gang i planen, slettes én gang og gir ikke et falskt `plan_changed` (D2b)", async () => {
    const r = await planVsExec("pvb", W.pvb, BUSINESS);
    expectConsistent(r);
    // tre rader: kun ticket-kobling, ticket-kobling OG churn-type (to koblinger), kun churn-type
    expect(r.plan.deleted.find((d) => d.table === "business_open_loops")?.count).toBe(3);
    expect(r.lost["business_open_loops"]).toBe(3);
    expect(ok(r.res).record_counts["business_open_loops"]).toBe(3);
    expect(r.lost["support_tickets"]).toBe(1);
  });

  it("tenant: planen = utførelse for hele tenanten (open-loopen med to koblinger telles også her én gang)", async () => {
    const r = await planVsExec("pvt", W.pvt, { kind: "tenant" });
    expectConsistent(r);
    expect(r.plan.deleted.find((d) => d.table === "business_open_loops")?.count).toBe(3);
    expect(r.lost["business_open_loops"]).toBe(3);
    expect(Object.keys(r.lost).length).toBeGreaterThan(10);
  });

  it("en tom tenant: planen har blokkeringen `scope_matches_nothing`, og en sletting av ingenting fullføres med 0 rader (alle bekreftede antall er 0)", async () => {
    const id = idOf(W.empty);
    const plan = ok(await service.plan(id, { kind: "tenant" }));
    expect(plan.blockers).toContain("scope_matches_nothing");
    expect(plan.deleted).toEqual([]);
    const res = await service.erase(id, { kind: "tenant" }, eraseParams(KEY("empty"), plan));
    expect(res).toMatchObject({ ok: true, data: { status: "completed", rows_deleted: 0, idempotent_replay: false } });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// B. Kvitteringsnøkkelen: omfang for ALLE statuser, ny utførelse etter en feilet kvittering
// ---------------------------------------------------------------------------------------------------------------------

describe("kvitteringsnøkkelen: samme nøkkel + annet omfang avvises uansett status; en feilet kvittering gir en NY utførelse med riktig kvittering (A-M2, A-L1, B-1)", () => {
  const insertReceipt = async (tenant: string, key: string, status: "failed" | "pending", scope: Record<string, unknown>, error: string | null): Promise<void> => {
    await db.adminPool.query(
      `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, record_counts, actor_person_id, started_at, completed_at, error)
       VALUES ($1, $2, $3, $4::jsonb, $5, '{}'::jsonb, $6, now(), NULL, $7)`,
      [memoryDataLedgerId(tenant, key), tenant, scope["type"], JSON.stringify(scope), status, OWNER, error]
    );
  };

  it("FEILET kvittering for person-omfanget + samme nøkkel for et ANNET omfang: 409 `idempotency_key_scope_mismatch`, ingenting slettes, kvitteringen er urørt og ingen intensjon revideres - og så fungerer samme nøkkel for det OPPRINNELIGE omfanget", async () => {
    const w = W.fother;
    const personScope = { type: "person", tenant_id: w.tenant, person_id: OWNER };
    await insertReceipt(w.tenant, KEY("fo"), "failed", personScope, "tidligere feil");
    const before = await snapshot(w.tenant);
    const planB = ok(await service.plan(idOf(w), BUSINESS));
    const mismatch = await service.erase(idOf(w), BUSINESS, eraseParams(KEY("fo"), planB));
    expect(mismatch).toMatchObject({ ok: false, status: 409, error: "idempotency_key_scope_mismatch" });
    expect(diff(before, await snapshot(w.tenant))).toEqual({ lost: {}, gained: {} });
    expect(await receipt(w.tenant, KEY("fo"))).toMatchObject({ status: "failed", scope_type: "person", error: "tidligere feil", scope_summary: personScope });
    expect(await audits(w.tenant)).toEqual([]);
    // det OPPRINNELIGE omfanget (person) med samme nøkkel: en NY utførelse, og kvitteringen sier nå sant
    const planP = ok(await service.plan(idOf(w), { kind: "person" }));
    const done = ok(await service.erase(idOf(w), { kind: "person" }, eraseParams(KEY("fo"), planP)));
    expect(done).toMatchObject({ status: "completed", idempotent_replay: false, scope: { type: "person", person_id: OWNER } });
    expect(done.rows_deleted).toBeGreaterThan(0);
    expect(await receipt(w.tenant, KEY("fo"))).toMatchObject({ status: "completed", scope_type: "person", scope_summary: personScope, error: null });
    // og nå som kvitteringen er fullført for person-omfanget, kan den ikke brukes som kvittering for business-omfanget (verken som replay eller som ny sletting)
    const afterPerson = await snapshot(w.tenant);
    expect(await service.erase(idOf(w), BUSINESS, { idempotencyKey: KEY("fo"), confirm: false, confirmPlanDigest: undefined })).toMatchObject({ ok: false, status: 409, error: "idempotency_key_scope_mismatch" });
    expect(await service.erase(idOf(w), BUSINESS, eraseParams(KEY("fo"), planB))).toMatchObject({ ok: false, status: 409, error: "idempotency_key_scope_mismatch" });
    expect(diff(afterPerson, await snapshot(w.tenant))).toEqual({ lost: {}, gained: {} });
  });

  it("FEILET kvittering + SAMME omfang: en NY utførelse (ikke en replay av den feilede kvitteringen) - slettingen skjer, kvitteringen blir `completed` med riktige tellere og `error` nullstilt", async () => {
    const w = W.fsame;
    const scope = { type: "memory_space", tenant_id: w.tenant, memory_space_id: "business" };
    await insertReceipt(w.tenant, KEY("fs"), "failed", scope, "tidligere feil");
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(1);
    const plan = ok(await service.plan(idOf(w), BUSINESS));
    const done = ok(await service.erase(idOf(w), BUSINESS, eraseParams(KEY("fs"), plan)));
    expect(done).toMatchObject({ status: "completed", idempotent_replay: false, plan_digest: plan.plan_digest });
    expect(done.record_counts["memory_items"]).toBe(1);
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(0);
    const row = await receipt(w.tenant, KEY("fs"));
    expect(row).toMatchObject({ status: "completed", scope_type: "memory_space", scope_summary: scope, error: null });
    expect(row?.completed_at).not.toBeNull();
    expect(row?.record_counts["memory_items"]).toBe(1);
    expect((await audits(w.tenant)).map((x) => x.type)).toEqual([MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseCompleted]);
  });

  it("VENTENDE kvittering: annet omfang = 409, samme omfang = en ny utførelse (en `pending` rad er aldri et bevis på at noe ble slettet)", async () => {
    const w = W.pend;
    const businessScope = { type: "memory_space", tenant_id: w.tenant, memory_space_id: "business" };
    await insertReceipt(w.tenant, KEY("pe1"), "pending", { type: "person", tenant_id: w.tenant, person_id: OWNER }, null);
    const plan = ok(await service.plan(idOf(w), BUSINESS));
    expect(await service.erase(idOf(w), BUSINESS, eraseParams(KEY("pe1"), plan))).toMatchObject({ ok: false, status: 409, error: "idempotency_key_scope_mismatch" });
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(1);
    await insertReceipt(w.tenant, KEY("pe2"), "pending", businessScope, null);
    const done = ok(await service.erase(idOf(w), BUSINESS, eraseParams(KEY("pe2"), plan)));
    expect(done).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(0);
    expect(await receipt(w.tenant, KEY("pe2"))).toMatchObject({ status: "completed", error: null });
  });

  it("en EKTE feil midt i slettingen: alt rulles tilbake, kvitteringen blir `failed` (feilteksten er renset), samme nøkkel kan prøves på nytt og gir en riktig kvittering, og en senere replay gir de samme tellerne", async () => {
    const w = W.real;
    const flag = (on: boolean): Promise<unknown> => (on ? db.adminPool.query("INSERT INTO wph3_fail_flag (tenant_id) VALUES ($1)", [w.tenant]) : db.adminPool.query("DELETE FROM wph3_fail_flag WHERE tenant_id = $1", [w.tenant]));
    await flag(true);
    const before = await snapshot(w.tenant);
    const plan = ok(await service.plan(idOf(w), BUSINESS));
    const first = await service.erase(idOf(w), BUSINESS, eraseParams(KEY("re"), plan));
    expect(first).toEqual({ ok: false, status: 500, error: "erasure_failed" });
    // alt er rullet tilbake: kun kvitteringen og de to revisjonsradene er kommet til
    expect(diff(before, await snapshot(w.tenant))).toEqual({ lost: {}, gained: { erasure_requests: 1, ...auditRows(2) } });
    const failed = await receipt(w.tenant, KEY("re"));
    expect(failed).toMatchObject({ status: "failed", scope_type: "memory_space", scope_summary: { type: "memory_space", tenant_id: w.tenant, memory_space_id: "business" } });
    expect(failed?.error).toContain("intern feil");
    expect(failed?.error ?? "").not.toContain(w.secrets.token);
    expect((await audits(w.tenant)).map((x) => [x.type, x.payload["error_code"]])).toEqual([[MEMORY_DATA_AUDIT_TYPES.eraseRequested, undefined], [MEMORY_DATA_AUDIT_TYPES.eraseFailed, "execution_failed"]]);
    expect(await advisoryLocks()).toBe(0);

    await flag(false);
    const plan2 = ok(await service.plan(idOf(w), BUSINESS));
    expect(plan2.plan_digest).toBe(plan.plan_digest);
    const retry = ok(await service.erase(idOf(w), BUSINESS, eraseParams(KEY("re"), plan2)));
    expect(retry).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(retry.record_counts["memory_items"]).toBe(1);
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(0);
    const completed = await receipt(w.tenant, KEY("re"));
    expect(completed).toMatchObject({ status: "completed", error: null });
    expect(completed?.completed_at).not.toBeNull();
    expect(completed?.record_counts).toEqual(retry.record_counts);

    const auditsBefore = (await audits(w.tenant)).length;
    const replay = ok(await service.erase(idOf(w), BUSINESS, { idempotencyKey: KEY("re"), confirm: false, confirmPlanDigest: undefined }));
    expect(replay).toMatchObject({ status: "completed", idempotent_replay: true, plan_digest: null });
    expect(replay.record_counts).toEqual(retry.record_counts);
    expect((await audits(w.tenant)).length).toBe(auditsBefore);
    expect((await audits(w.tenant)).map((x) => x.type)).toEqual([
      MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseFailed, MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseCompleted
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// C. Det bekreftede antallet er det som slettes (TOCTOU) - og grensen som IKKE er bundet
// ---------------------------------------------------------------------------------------------------------------------

describe("det bekreftede antallet er det som slettes: en endring mellom forhåndsvisning og sletting gir ROLLBACK og 409 `plan_changed` (A-M2, B-2)", () => {
  it("en RAD SOM KOMMER INN etter planen og før slettingen: 409 med en fersk plan, INGENTING slettet, kvittering `failed` med fast kode, revisjon `plan_changed` - og et nytt forsøk med den ferske planen fullfører (og nullstiller feilen)", async () => {
    const w = W.toctou;
    const late = (): Promise<unknown> => db.adminPool.query(
      `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, keywords)
       VALUES ('mi-late-1', $1, 'business', $2, 'semantic', 'Sen rad', 'skrevet etter planen', $3, now(), now(), 'trusted', 'normal', '{}')`, [w.tenant, OWNER, w.ids.sources.conv]
    );
    const svc = serviceWith(racing(async () => { await late(); }));
    const before = await snapshot(w.tenant);
    const plan = ok(await svc.plan(idOf(w), BUSINESS));
    expect(plan.deleted.find((d) => d.table === "memory_items")?.count).toBe(1);
    const res = failure(await svc.erase(idOf(w), BUSINESS, eraseParams(KEY("to"), plan)));
    expect(res).toMatchObject({ ok: false, status: 409, error: "plan_changed" });
    expect(res.plan).toMatchObject({ writes: false, scope: { type: "memory_space", memory_space: "business" } });
    expect(res.plan?.deleted.find((d) => d.table === "memory_items")?.count).toBe(2);
    expect(res.plan?.plan_digest).not.toBe(plan.plan_digest);
    // INGENTING er slettet: kun raden som kom inn, kvitteringen og de to revisjonsradene
    expect(diff(before, await snapshot(w.tenant))).toEqual({ lost: {}, gained: { memory_items: 1, erasure_requests: 1, ...auditRows(2) } });
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(2);
    expect(await receipt(w.tenant, KEY("to"))).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED, scope_type: "memory_space" });
    const rows = await audits(w.tenant);
    expect(rows.map((x) => x.type)).toEqual([MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseFailed]);
    expect(rows[1]?.payload).toMatchObject({ error_code: "plan_changed", ledger_id: memoryDataLedgerId(w.tenant, KEY("to")) });
    expect(JSON.stringify(rows)).not.toContain("Sen rad");
    expect(await advisoryLocks()).toBe(0);

    // et nytt forsøk med den ferske planen (uten innhugget): fullført, med begge radene, og feilen er nullstilt
    const fresh = ok(await service.plan(idOf(w), BUSINESS));
    expect(fresh.plan_digest).toBe(res.plan?.plan_digest);
    const done = ok(await service.erase(idOf(w), BUSINESS, eraseParams(KEY("to"), fresh)));
    expect(done).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(done.record_counts["memory_items"]).toBe(2);
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(0);
    expect(await receipt(w.tenant, KEY("to"))).toMatchObject({ status: "completed", error: null });
  });

  it("en RAD SOM FORSVINNER mellom planen og slettingen (færre slettet enn bekreftet) gir også `plan_changed` - sammenligningen gjelder begge retninger", async () => {
    const w = W.less;
    const svc = serviceWith(racing(async () => { await db.adminPool.query("DELETE FROM deadlines WHERE tenant_id = $1", [w.tenant]); }));
    const before = await snapshot(w.tenant);
    const plan = ok(await svc.plan(idOf(w), BUSINESS));
    expect(plan.deleted.find((d) => d.table === "deadlines")?.count).toBe(1);
    const res = failure(await svc.erase(idOf(w), BUSINESS, eraseParams(KEY("le"), plan)));
    expect(res).toMatchObject({ status: 409, error: "plan_changed" });
    expect(res.plan?.deleted.find((d) => d.table === "deadlines")).toBeUndefined();
    // kun raden som ble fjernet utenfra er borte; slettingen rullet alt annet tilbake
    expect(diff(before, await snapshot(w.tenant))).toEqual({ lost: { deadlines: 1 }, gained: { erasure_requests: 1, ...auditRows(2) } });
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(1);
    expect(await receipt(w.tenant, KEY("le"))).toMatchObject({ status: "failed", error: "plan_changed" });
  });

  it("PARTIAL (dokumentert grense): en BYTTING med samme antall (én rad ut, en annen inn i samme omfang) oppdages IKKE - digesten og antallene binder omfang og antall, ikke radene; den nye raden slettes uten å ha vært i planen", async () => {
    const w = W.swap;
    const swapRows = async (): Promise<void> => {
      await db.adminPool.query("DELETE FROM memory_items WHERE tenant_id = $1 AND space = 'business'", [w.tenant]);
      await db.adminPool.query(
        `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, keywords)
         VALUES ('mi-swapped-in', $1, 'business', $2, 'semantic', 'Byttet inn', 'en annen rad enn den som ble planlagt', $3, now(), now(), 'trusted', 'normal', '{}')`, [w.tenant, OWNER, w.ids.sources.conv]
      );
    };
    const svc = serviceWith(racing(swapRows));
    const plan = ok(await svc.plan(idOf(w), BUSINESS));
    const done = ok(await svc.erase(idOf(w), BUSINESS, eraseParams(KEY("sw"), plan)));
    expect(done).toMatchObject({ status: "completed", plan_digest: plan.plan_digest });
    expect(done.record_counts["memory_items"]).toBe(1);
    expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(0);
    expect(await countOf("memory_items", w.tenant, "AND memory_item_id = 'mi-swapped-in'")).toBe(0);
  });

  it("selve slettetjenesten (`executeErasure` med `expectedCounts`): riktige antall fullfører; feil antall = `failed` med den faste koden, ROLLBACK, kvittering `failed`, én strukturert logglinje med tabell og tall (aldri innhold); uten `expectedCounts` ingen kontroll", async () => {
    const w = W.direct;
    const scope: ErasureScope = { type: "memory_space", tenant_id: w.tenant, memory_space_id: "business" };
    const id = idOf(w);
    const preview = await erasure.previewErasure(scope);
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    try {
      // for mange bekreftet (planen sa 2 minner, slettingen finner 1)
      const tooMany = await erasure.executeErasure({ scope, requestId: memoryDataLedgerId(w.tenant, KEY("d1")), identity: id, expectedCounts: { ...preview.affected, memory_items: 2 } });
      expect(tooMany).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED, record_counts: {}, idempotent_replay: false });
      // en tabell som mangler i de bekreftede tellingene, men har rader, er et avvik (regnes som 0)
      const withoutItems: Record<string, number> = Object.fromEntries(Object.entries(preview.affected).filter(([table]) => table !== "memory_items"));
      expect(withoutItems).not.toHaveProperty("memory_items");
      const missing = await erasure.executeErasure({ scope, requestId: memoryDataLedgerId(w.tenant, KEY("d2")), identity: id, expectedCounts: withoutItems });
      expect(missing).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED });
      expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(1);
      expect(await receipt(w.tenant, KEY("d1"))).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED });
      const line = logged.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return undefined; } }).find((o) => o?.["msg"] === "erasure_plan_changed");
      expect(line).toMatchObject({ msg: "erasure_plan_changed", request_id: memoryDataLedgerId(w.tenant, KEY("d1")), tenant_id: w.tenant, scope_type: "memory_space", table: "memory_items", expected: 2, actual: 1 });
      expect(Object.keys(line ?? {}).sort()).toEqual(["actual", "expected", "msg", "request_id", "scope_type", "table", "tenant_id"]);
      // de RIKTIGE antallene fullfører, og `expectedCounts` utelatt gir uendret oppførsel (ingen kontroll)
      const exact = await erasure.executeErasure({ scope, requestId: memoryDataLedgerId(w.tenant, KEY("d3")), identity: id, expectedCounts: preview.affected });
      expect(exact).toMatchObject({ status: "completed", idempotent_replay: false });
      expect(exact.record_counts["deadlines"]).toBe(1);
      expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(0);
      await db.adminPool.query(
        `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, keywords)
         VALUES ('mi-direct-late', $1, 'business', $2, 'semantic', 'Sen rad', 'ingen bekreftet plan', $3, now(), now(), 'trusted', 'normal', '{}')`, [w.tenant, OWNER, w.ids.sources.conv]
      );
      const unchecked = await erasure.executeErasure({ scope, requestId: memoryDataLedgerId(w.tenant, KEY("d4")), identity: id });
      expect(unchecked).toMatchObject({ status: "completed" });
      expect(unchecked.error).toBeUndefined();
      expect(unchecked.record_counts["memory_items"]).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// D. Høyst ÉN sletting om gangen per prosess (B-4) og opprydding av lås-tilkoblingen (S16/S17)
// ---------------------------------------------------------------------------------------------------------------------

/** En pool som teller `connect()` (for å bevise at en avvist forespørsel ikke rører databasen). */
function countingPool(pool: pg.Pool): { pool: pg.Pool; connects: () => number } {
  let n = 0;
  const wrapped = new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") return (...args: unknown[]) => { n += 1; return (target.connect as (...a: unknown[]) => unknown)(...args); };
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    }
  }) as unknown as pg.Pool;
  return { pool: wrapped, connects: () => n };
}

describe("høyst ÉN sletting om gangen per prosess: en samtidig andre avvises (429 `erase_in_progress`) uten å røre databasen, og semaforen slippes alltid (B-4)", () => {
  it("en andre sletting (annen nøkkel) mens den første kjører: 429, INGEN pool.connect(), den første fullføres, og neste sletting er ikke avvist (semaforen er sluppet også etter 409)", async () => {
    const w = W.sem;
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let entered: () => void = () => undefined;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const counting = countingPool(db.appPool);
    const svc = serviceWith({ previewErasure: (s) => erasure.previewErasure(s), executeErasure: async (p) => { entered(); await hold; return erasure.executeErasure(p); } }, counting.pool);
    const plan = ok(await svc.plan(idOf(w), BUSINESS));
    const first = svc.erase(idOf(w), BUSINESS, eraseParams(KEY("s1"), plan));
    await enteredPromise;
    const connectsBefore = counting.connects();
    expect(connectsBefore).toBeGreaterThan(0);
    const second = await svc.erase(idOf(w), BUSINESS, eraseParams(KEY("s2"), plan));
    expect(second).toEqual({ ok: false, status: 429, error: "erase_in_progress" });
    expect(counting.connects()).toBe(connectsBefore);
    expect(await countOf("erasure_requests", w.tenant, `AND request_id = '${memoryDataLedgerId(w.tenant, KEY("s2"))}'`)).toBe(0);
    release();
    expect(ok(await first)).toMatchObject({ status: "completed" });
    // semaforen er sluppet etter en vellykket sletting: en bekreftelse som mangler gir 409 (ikke 429), og den slipper også semaforen
    expect(await svc.erase(idOf(w), BUSINESS, { idempotencyKey: KEY("s3"), confirm: false, confirmPlanDigest: undefined })).toMatchObject({ ok: false, status: 409, error: "confirmation_required" });
    expect(await svc.erase(idOf(w), BUSINESS, { idempotencyKey: KEY("s3"), confirm: false, confirmPlanDigest: undefined })).toMatchObject({ ok: false, status: 409, error: "confirmation_required" });
  });

  it("en sletting som KASTER slipper semaforen (neste forsøk er ikke 429), og et ugyldig omfang gir 400 uten å ta semaforen", async () => {
    const w = W.sem;
    let calls = 0;
    const svc = serviceWith({ previewErasure: (s) => erasure.previewErasure(s), executeErasure: async (p) => { calls += 1; if (calls === 1) throw new Error("kast_for_test"); return erasure.executeErasure(p); } });
    const plan = ok(await svc.plan(idOf(w), { kind: "memory_space", space: "project" }));
    const params = eraseParams(KEY("s4"), plan);
    await expect(svc.erase(idOf(w), { kind: "memory_space", space: "project" }, params)).rejects.toThrow("kast_for_test");
    expect(await svc.erase(idOf(w), { kind: "memory_space", space: "ikke-et-omrade" }, params)).toMatchObject({ ok: false, status: 400, error: "malformed_request" });
    expect(ok(await svc.erase(idOf(w), { kind: "memory_space", space: "project" }, params))).toMatchObject({ status: "completed" });
    expect(await advisoryLocks()).toBe(0);
  });

  it("med en pool på 2 tilkoblinger og to samtidige slettinger (ulike nøkler): den ene fullføres, den andre får 429 - ALDRI et tidsavbrudd i pool.connect() (hver sletting holder to tilkoblinger: låsen og selve transaksjonen)", async () => {
    const w = W.sem2;
    const opts = db.appPool.options as { host: string; port: number };
    const small = new pg.Pool({ host: opts.host, port: opts.port, database: "jarvis_test", user: "jarvis_h0", password: "pw2", max: 2, connectionTimeoutMillis: 3000 });
    small.on("error", () => undefined);
    try {
      const svc = new MemoryDataService({ pool: small, exporter: new MemoryJsonExporter(small), erasure: new ErasureService(small, policy, new LocalHashEmbedding()) });
      const plan = ok(await svc.plan(idOf(w), BUSINESS));
      const t0 = Date.now();
      const results = await Promise.allSettled([svc.erase(idOf(w), BUSINESS, eraseParams(KEY("p2a"), plan)), svc.erase(idOf(w), BUSINESS, eraseParams(KEY("p2b"), plan))]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const [a, b] = results.map((r) => (r as PromiseFulfilledResult<MemoryDataResult<MemoryDataErased>>).value);
      expect(a).toMatchObject({ ok: true, data: { status: "completed", idempotent_replay: false } });
      expect(b).toEqual({ ok: false, status: 429, error: "erase_in_progress" });
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(await countOf("memory_items", w.tenant, "AND space = 'business'")).toBe(0);
    } finally {
      await small.end().catch(() => undefined);
    }
  }, 60_000);

  it("feiler opplåsingen av advisory-låsen, kastes lås-tilkoblingen (`release(true)`): ellers ville låsen bli hengende i poolen og nøkkelen være sperret; slettingen er likevel fullført og låsen er borte", async () => {
    const w = W.unlock;
    const releases: Array<{ lock: boolean; arg: unknown }> = [];
    const poolProxy = new Proxy(db.appPool, {
      get(target, prop) {
        if (prop === "connect") {
          return async (...args: unknown[]) => {
            const client = (await (target.connect as (...a: unknown[]) => Promise<pg.PoolClient>)(...args)) as unknown as { query: (...q: unknown[]) => Promise<unknown>; release: (arg?: unknown) => void };
            const origQuery = client.query.bind(client);
            const origRelease = client.release.bind(client);
            let isLock = false;
            client.query = (...qa: unknown[]): Promise<unknown> => {
              const first = qa[0];
              const sql = typeof first === "string" ? first : ((first as { text?: string } | undefined)?.text ?? "");
              if (sql.includes("pg_try_advisory_lock")) isLock = true;
              if (sql.includes("pg_advisory_unlock")) return Promise.reject(new Error("opplasing_feilet_for_test"));
              return origQuery(...qa);
            };
            client.release = (arg?: unknown): void => { releases.push({ lock: isLock, arg }); origRelease(arg); };
            return client as unknown as pg.PoolClient;
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      }
    }) as unknown as pg.Pool;
    const svc = serviceWith(erasure, poolProxy);
    const plan = ok(await svc.plan(idOf(w), BUSINESS));
    const res = await svc.erase(idOf(w), BUSINESS, eraseParams(KEY("ul"), plan));
    expect(res).toMatchObject({ ok: true, data: { status: "completed" } });
    const lockReleases = releases.filter((r) => r.lock);
    expect(lockReleases).toHaveLength(1);
    expect(lockReleases[0]?.arg).toBe(true);
    // en tilkobling som kastes tar sesjonslåsen med seg: låsen er borte (kort polling mens serveren rydder)
    let locks = await advisoryLocks();
    for (let i = 0; i < 40 && locks > 0; i += 1) { await sleep(50); locks = await advisoryLocks(); }
    expect(locks).toBe(0);
    // alle ANDRE tilkoblinger (ikke lås-tilkoblingen) frigis uten `true` (de er friske)
    expect(releases.filter((r) => !r.lock).every((r) => r.arg === undefined || r.arg === false)).toBe(true);
  });
});
