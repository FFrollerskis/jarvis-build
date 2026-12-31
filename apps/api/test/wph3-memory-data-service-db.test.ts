import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ERASURE_RETAINED, ErasureService, type ErasureScope } from "@jarvis/erasure";
import { ControlCenterRegistry, type ControlCenterReport } from "@jarvis/executive";
import { LocalHashEmbedding, MemoryJsonExporter } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { createMemoryCenter } from "../src/control-center/memory.ts";
import { createPrivacyCenter } from "../src/control-center/privacy.ts";
import { registerControlCenters } from "../src/control-center/register.ts";
import { MEMORY_DATA_AUDIT_TYPES, MemoryDataService, memoryDataLedgerId, type MemoryDataErased, type MemoryDataResult } from "../src/memory-data.ts";
import { startH0Db, type H0Db } from "./support/h0-db.ts";
import { memoryWorld, seedMemoryWorld, type MemoryWorld } from "./support/wph3-memory-world.ts";

/**
 * WP-H3 (JARVIS-060): `MemoryDataService` (eksport, slettplan, bekreftet sletting) over EKTE Postgres som EKTE app-rolle, med EKTE `ErasureService` og EKTE `PolicyGateway` (suveren eier). Beviser:
 *  - slettplanen er en ren tørrkjøring (ingenting endres) og er stabil; bekreftelsen er TYPET (confirm + digest av en fersk plan): blind bekreftelse, feil/utdatert digest og manglende bekreftelse sletter ingenting;
 *  - klasse D håndheves av Policy Gateway: kill switch, ikke-eier og delegert nektes (403 policy_denied, ingenting slettes, feilen revideres);
 *  - idempotens: samme nøkkel gir den lagrede kvitteringen uten ny sletting; samme nøkkel med et annet omfang avvises; nøkkelen er tenant-skopet; en samtidig lik forespørsel avvises (advisory-lås) og låsen frigjøres;
 *  - revisjon: intensjon FØR sletting (fail-closed), utfall etter, eksport revidert FØR dataene returneres (fail-closed) - kun tellere og koder, aldri innhold;
 *  - Minne- og Personvern-senteret viser at ruten er koblet og MÅLER bruken fra revisjonssporet (aldri «OK» uten kilde), og er uendret uten ruten.
 */
let db: H0Db;
const OWNER = "person-ms-owner";
const OTHER = "person-ms-other";
const W1 = memoryWorld("tenant-ms-1", OWNER, OTHER);
const W2 = memoryWorld("tenant-ms-2", OWNER, OTHER);
const W3 = memoryWorld("tenant-ms-3", OWNER, OTHER);
const W4 = memoryWorld("tenant-ms-4", OWNER, OTHER);
const W5 = memoryWorld("tenant-ms-5", OWNER, OTHER);
const W6 = memoryWorld("tenant-ms-6", OWNER, OTHER);
const W7 = memoryWorld("tenant-ms-7", OWNER, OTHER);
const W8 = memoryWorld("tenant-ms-8", OWNER, OTHER);
const FOREIGN = memoryWorld("tenant-ms-x", "person-ms-foreign", "person-ms-foreign2");
const OWNER_TENANTS = [W1, W2, W3, W4, W5, W6, W7, W8].map((w) => w.tenant);
const NOW = new Date(Date.UTC(2026, 11, 16, 12, 0, 0));
const idOf = (w: MemoryWorld, person = OWNER, extra: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: person, tenant_id: w.tenant, memory_space_id: "personal", session_id: "s-ms", device_id: "d-ms", channel: "web", auth_strength: "signed", ...extra
});
const killSwitch = new KillSwitch();
let policy: PolicyGateway;
let erasure: ErasureService;
let service: MemoryDataService;

const KEY = (n: number | string): string => `erase-key-${n}-0123456789`;
const SCOPE_BUSINESS = { kind: "memory_space", space: "business" } as const;
const ok = <T>(r: MemoryDataResult<T>): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.status}:${r.error}`);
  return r.data;
};
const audits = async (tenant: string): Promise<Array<{ type: string; decision: string; tool_id: string; action: string; capability_class: string; payload: Record<string, unknown> }>> =>
  (await db.adminPool.query("SELECT type, decision, tool_id, action, capability_class, payload FROM audit_events WHERE tenant_id = $1 AND type LIKE 'memory_data.%' ORDER BY audit_id", [tenant])).rows;
const countOf = async (table: string, tenant: string, extra = ""): Promise<number> => Number((await db.adminPool.query(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1 ${extra}`, [tenant])).rows[0].n);
const advisoryLocks = async (): Promise<number> => Number((await db.adminPool.query("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory'")).rows[0].n);

/** En pool som avviser skriving av revisjonsrader (for å bevise fail-closed). */
function auditBlockingPool(pool: pg.Pool, block: { on: boolean }): pg.Pool {
  return {
    connect: async (): Promise<pg.PoolClient> => {
      const client = await pool.connect();
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      const release = client.release.bind(client) as (err?: boolean | Error) => void;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]): unknown => {
        const first = args[0];
        const text = typeof first === "string" ? first : (first as { text: string }).text;
        if (block.on && /INSERT INTO audit_events/i.test(text)) return Promise.reject(new Error("audit_blocked_for_test"));
        return original(...args);
      };
      (client as unknown as { release: (err?: boolean | Error) => void }).release = (err?: boolean | Error): void => {
        (client as unknown as { query: unknown }).query = original;
        (client as unknown as { release: unknown }).release = release;
        release(err);
      };
      return client;
    }
  } as unknown as pg.Pool;
}

beforeAll(async () => {
  db = await startH0Db("wph3s");
  const a = db.adminPool;
  for (const w of [W1, W2, W3, W4, W5, W6, W7, W8, FOREIGN]) await a.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [w.tenant]);
  for (const person of [OWNER, OTHER, FOREIGN.owner, FOREIGN.other]) await a.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  for (const w of [W1, W2, W3, W4, W5, W6, W7, W8]) for (const person of [OWNER, OTHER]) await a.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [person, w.tenant, person === OWNER ? "owner" : "member"]);
  for (const person of [FOREIGN.owner, FOREIGN.other]) await a.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [person, FOREIGN.tenant]);
  for (const w of [W1, W2, W3, W4, W5, W6, W7, W8, FOREIGN]) await seedMemoryWorld(a, w);
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, authority: { owner_person_id: OWNER, owner_tenants: OWNER_TENANTS } });
  erasure = new ErasureService(db.appPool, policy, new LocalHashEmbedding());
  service = new MemoryDataService({ pool: db.appPool, exporter: new MemoryJsonExporter(db.appPool, { now: () => NOW }), erasure });
}, 300_000);

afterAll(async () => { await db?.stop(); }, 120_000);

describe("slettplanen (tørrkjøring)", () => {
  it("person: teller eierens minner i ALLE områder med avledet data, skriver ingenting og har en stabil digest", async () => {
    const before = { items: await countOf("memory_items", W1.tenant), requests: await countOf("erasure_requests", W1.tenant), audits: await countOf("audit_events", W1.tenant) };
    const plan = ok(await service.plan(idOf(W1), { kind: "person" }));
    expect(plan.writes).toBe(false);
    expect(plan.scope).toEqual({ type: "person", tenant_id: W1.tenant, person_id: OWNER, memory_space: null });
    const count = (t: string): number | undefined => plan.deleted.find((d) => d.table === t)?.count;
    expect(count("memory_items")).toBe(5);
    expect(count("memory_versions")).toBe(1);
    expect([count("memory_item_entities"), count("sessions"), count("messages")]).toEqual([1, 1, 1]);
    // hele minnekjeden står i planen: episode, vektorer, sammendrag, profil, graf og sporbare beslutninger/forpliktelser - bare den andre personens entitet og fristen står igjen
    expect(["memory_episodes", "memory_vectors", "summaries", "memory_profiles", "entities", "relations", "decisions", "commitments"].map((t) => count(t))).toEqual([1, 2, 1, 1, 1, 1, 1, 1]);
    expect(count("deadlines")).toBeUndefined();
    expect(plan.retained.map((r) => r.id)).toEqual(expect.arrayContaining(["person_scope_unlinked", "person_scope_shared_data", "person_scope_tasks"]));
    expect(plan.deleted.find((d) => d.table === "memory_versions")?.class).toBe("derived");
    expect(plan.deleted.find((d) => d.table === "memory_items")?.class).toBe("content");
    expect(plan.retained.map((r) => r.id)).toContain("person_scope_knowledge");
    expect(ok(await service.plan(idOf(W1), { kind: "person" })).plan_digest).toBe(plan.plan_digest);
    expect({ items: await countOf("memory_items", W1.tenant), requests: await countOf("erasure_requests", W1.tenant), audits: await countOf("audit_events", W1.tenant) }).toEqual(before);
  });

  it("minneområde og tenant: områdeplanen dekker det området (også domenedata), tenantplanen hele tenanten - og aldri en annen tenant", async () => {
    const space = ok(await service.plan(idOf(W1), SCOPE_BUSINESS));
    expect(space.scope).toEqual({ type: "memory_space", tenant_id: W1.tenant, person_id: null, memory_space: "business" });
    const sc = (t: string): number | undefined => space.deleted.find((d) => d.table === t)?.count;
    expect([sc("memory_items"), sc("decisions"), sc("commitments"), sc("deadlines")]).toEqual([1, 1, 1, 1]);
    const tenant = ok(await service.plan(idOf(W1), { kind: "tenant" }));
    expect(tenant.deleted.find((d) => d.table === "memory_items")?.count).toBe(6);
    expect(tenant.retained.map((r) => r.id)).toContain("tenant_row");
    expect(tenant.plan_digest).not.toBe(space.plan_digest);
    expect(JSON.stringify(tenant)).not.toContain("tenant-ms-2");
  });

  it("et ugyldig område gir 400 uten å lese noe, og planen endrer digest når dataene endres", async () => {
    expect(await service.plan(idOf(W1), { kind: "memory_space", space: "ikke-et-omrade" })).toMatchObject({ ok: false, status: 400, error: "malformed_request", reason: "space" });
    expect(await service.plan(idOf(W1), { kind: "memory_space" })).toMatchObject({ ok: false, status: 400 });
    const before = ok(await service.plan(idOf(W2), SCOPE_BUSINESS)).plan_digest;
    await db.adminPool.query(
      `INSERT INTO deadlines (deadline_id, tenant_id, space, title, due_at) VALUES ('dl-ms2-extra', $1, 'business', 'Ny frist', now() + interval '1 day')`, [W2.tenant]
    );
    expect(ok(await service.plan(idOf(W2), SCOPE_BUSINESS)).plan_digest).not.toBe(before);
    await db.adminPool.query(`DELETE FROM deadlines WHERE deadline_id = 'dl-ms2-extra'`);
    expect(ok(await service.plan(idOf(W2), SCOPE_BUSINESS)).plan_digest).toBe(before);
  });
});

describe("bekreftet sletting: typet bekreftelse", () => {
  it("uten bekreftelse, med en blind `confirm: true` og med feil digest slettes ingenting - svaret er 409 med planen", async () => {
    const plan = ok(await service.plan(idOf(W1), SCOPE_BUSINESS));
    const items = await countOf("memory_items", W1.tenant);
    const noConfirm = await service.erase(idOf(W1), SCOPE_BUSINESS, { idempotencyKey: KEY(1), confirm: false, confirmPlanDigest: undefined });
    expect(noConfirm).toMatchObject({ ok: false, status: 409, error: "confirmation_required" });
    const blind = await service.erase(idOf(W1), SCOPE_BUSINESS, { idempotencyKey: KEY(1), confirm: true, confirmPlanDigest: undefined });
    expect(blind).toMatchObject({ ok: false, status: 409, error: "confirmation_required" });
    const digestOnly = await service.erase(idOf(W1), SCOPE_BUSINESS, { idempotencyKey: KEY(1), confirm: false, confirmPlanDigest: plan.plan_digest });
    expect(digestOnly).toMatchObject({ ok: false, status: 409, error: "confirmation_required" });
    const wrong = await service.erase(idOf(W1), SCOPE_BUSINESS, { idempotencyKey: KEY(1), confirm: true, confirmPlanDigest: "0".repeat(64) });
    expect(wrong).toMatchObject({ ok: false, status: 409, error: "plan_changed" });
    for (const r of [noConfirm, blind, digestOnly, wrong]) expect(!r.ok && r.plan?.plan_digest).toBe(plan.plan_digest);
    expect(await countOf("memory_items", W1.tenant)).toBe(items);
    expect(await countOf("erasure_requests", W1.tenant, "AND request_id LIKE 'memdata-%'")).toBe(0);
    expect((await audits(W1.tenant)).filter((a) => a.type.startsWith("memory_data.erase"))).toEqual([]);
  });

  it("en digest fra en utdatert plan avvises (`plan_changed`) når dataene har endret seg mellom plan og bekreftelse - og ingenting slettes", async () => {
    const stale = ok(await service.plan(idOf(W2), SCOPE_BUSINESS));
    await db.adminPool.query(`INSERT INTO deadlines (deadline_id, tenant_id, space, title, due_at) VALUES ('dl-ms2-late', $1, 'business', 'Sen frist', now() + interval '1 day')`, [W2.tenant]);
    const items = await countOf("memory_items", W2.tenant);
    const r = await service.erase(idOf(W2), SCOPE_BUSINESS, { idempotencyKey: KEY(2), confirm: true, confirmPlanDigest: stale.plan_digest });
    expect(r).toMatchObject({ ok: false, status: 409, error: "plan_changed" });
    expect(!r.ok && r.plan?.plan_digest).not.toBe(stale.plan_digest);
    expect(await countOf("memory_items", W2.tenant)).toBe(items);
    expect(await countOf("deadlines", W2.tenant)).toBe(2);
    await db.adminPool.query(`DELETE FROM deadlines WHERE deadline_id = 'dl-ms2-late'`);
  });

  it("riktig digest + confirm: området slettes (og KUN det), kvitteringen har tellere, og det andre er urørt", async () => {
    const plan = ok(await service.plan(idOf(W1), SCOPE_BUSINESS));
    const personalBefore = await countOf("memory_items", W1.tenant, "AND space = 'personal'");
    const done = ok(await service.erase(idOf(W1), SCOPE_BUSINESS, { idempotencyKey: KEY(1), confirm: true, confirmPlanDigest: plan.plan_digest }));
    expect(done).toMatchObject({ status: "completed", idempotency_key: KEY(1), idempotent_replay: false, plan_digest: plan.plan_digest, scope: { type: "memory_space", memory_space: "business" } });
    expect(done.record_counts["memory_items"]).toBe(1);
    expect(done.rows_deleted).toBeGreaterThanOrEqual(4);
    expect(done.note_no).toContain("Slettingen er utført");
    expect(await countOf("memory_items", W1.tenant, "AND space = 'business'")).toBe(0);
    expect(await countOf("decisions", W1.tenant)).toBe(0);
    expect(await countOf("commitments", W1.tenant)).toBe(0);
    expect(await countOf("memory_items", W1.tenant, "AND space = 'personal'")).toBe(personalBefore);
    expect(await countOf("memory_items", W2.tenant)).toBe(6);
    const ledger = (await db.adminPool.query("SELECT status, actor_person_id, scope_type, record_counts FROM erasure_requests WHERE request_id = $1", [memoryDataLedgerId(W1.tenant, KEY(1))])).rows;
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ status: "completed", actor_person_id: OWNER, scope_type: "memory_space" });
    expect(ok(await service.plan(idOf(W1), SCOPE_BUSINESS)).blockers).toEqual(["scope_matches_nothing"]);
  });

  it("revisjon: intensjon FØR og utfall ETTER, klasse D, kun tellere og koder (aldri innhold), og digesten i begge", async () => {
    const rows = (await audits(W1.tenant)).filter((a) => a.type.startsWith("memory_data.erase"));
    expect(rows.map((r) => r.type)).toEqual([MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseCompleted]);
    for (const r of rows) expect(r).toMatchObject({ decision: "ALLOW", tool_id: "memory_data", action: "erase", capability_class: "D" });
    expect(Object.keys(rows[0]?.payload ?? {}).sort()).toEqual(["content_rows", "derived_rows", "ledger_id", "memory_space", "plan_digest", "scope_type", "tables_with_rows"]);
    expect(Object.keys(rows[1]?.payload ?? {}).sort()).toEqual(["idempotent_replay", "ledger_id", "memory_space", "plan_digest", "rows_deleted", "scope_type", "tables"]);
    expect(rows[0]?.payload["plan_digest"]).toBe(rows[1]?.payload["plan_digest"]);
    const text = JSON.stringify(rows);
    for (const content of ["Prosjekt X", "Leveranse i mars", "Velg løsning A", "Send tilbud", "Skattefrist"]) expect(text).not.toContain(content);
  });
});

/** Tabellene (med tenant_id) i navnelisten som finnes i databasen, med antall rader i tenanten. Pseudo-navn som «Langfuse-spor» finnes ikke og hoppes over. */
async function tenantCounts(tables: readonly string[], tenant: string): Promise<Record<string, number>> {
  const present = (await db.adminPool.query("SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name = ANY($1)", [tables])).rows.map((r: { table_name: string }) => r.table_name);
  const out: Record<string, number> = {};
  for (const table of present) out[table] = await countOf(table, tenant);
  return out;
}
const RETAINED_TABLES = (scope: ErasureScope["type"]): string[] => [...new Set(ERASURE_RETAINED.filter((r) => r.scopes === undefined || r.scopes.includes(scope)).flatMap((r) => r.tables))];

describe("person- og tenant-omfang: planen sier sant om hva som slettes og hva som beholdes (mot en EKTE sletting)", () => {
  it("person: tabellene planen lover å slette mister nøyaktig det planen teller, alt katalogen sier beholdes finnes fortsatt, og den andre personens data er urørt", async () => {
    await db.adminPool.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ('task-ms6', $1, $2, 'Oppgave med innhold', 'completed', '{}'::jsonb)", [W6.tenant, OWNER]);
    const plan = ok(await service.plan(idOf(W6), { kind: "person" }));
    const planned = Object.fromEntries(plan.deleted.map((d) => [d.table, d.count]));
    // fiksrunde 1 (D10d, review A-I2): lenkene (`memory_links`) som henger på personens minner står i planen (de ble tidligere bare slettet av FK-kaskaden, uten å stå i plan eller kvittering)
    expect(Object.keys(planned).sort()).toEqual([
      "commitments", "decisions", "entities", "memory_episodes", "memory_item_entities", "memory_items", "memory_links", "memory_profiles", "memory_vectors", "memory_versions", "messages",
      "relations", "sessions", "summaries", "tasks_content"
    ]);
    expect(planned["tasks_content"]).toBe(1);
    expect(planned["memory_links"]).toBe(1);
    expect(plan.deleted.find((d) => d.table === "memory_links")).toMatchObject({ class: "derived", count: 1 });
    const retainedTables = RETAINED_TABLES("person");
    const before = await tenantCounts([...Object.keys(planned), ...retainedTables, "memory_links"], W6.tenant);

    const done = ok(await service.erase(idOf(W6), { kind: "person" }, { idempotencyKey: KEY(60), confirm: true, confirmPlanDigest: plan.plan_digest })) as MemoryDataErased;
    expect(done).toMatchObject({ status: "completed", scope: { type: "person", person_id: OWNER } });
    // kvitteringen bærer den samme listen over det som beholdes (med begrunnelse) som planen
    expect(done.retained).toEqual(plan.retained);

    const after = await tenantCounts([...Object.keys(planned), ...retainedTables, "memory_links"], W6.tenant);
    // `tasks_content` er innhold fjernet fra en rad som beholdes (ingen tabell): raden står, målet er tømt, og det telles ikke som en slettet rad
    for (const [table, n] of Object.entries(planned)) if (table !== "tasks_content") expect((before[table] as number) - (after[table] as number), `planlagt i ${table}`).toBe(n);
    expect((await db.adminPool.query("SELECT goal FROM tasks WHERE task_id = 'task-ms6'")).rows).toEqual([{ goal: "[slettet]" }]);
    expect(done.rows_deleted).toBe(Object.values(done.record_counts).reduce((a, n) => a + n, 0) - 1);
    for (const table of retainedTables) if (planned[table] === undefined && before[table] !== undefined) expect(after[table] as number, `${table} beholdes`).toBeGreaterThanOrEqual(before[table] as number);
    // den andre personens minne, episode, entitet, økt og melding er urørt - og fristen har ingen personkobling
    expect(await countOf("memory_items", W6.tenant, `AND owner_person_id = '${OTHER}'`)).toBe(1);
    expect(await countOf("memory_episodes", W6.tenant, `AND owner_person_id = '${OTHER}'`)).toBe(1);
    expect(await countOf("entities", W6.tenant)).toBe(1);
    expect(await countOf("deadlines", W6.tenant)).toBe(1);
    expect(await countOf("sessions", W6.tenant, `AND person_id = '${OTHER}'`)).toBe(1);
    expect(await countOf("sessions", W6.tenant, `AND person_id = '${OWNER}'`)).toBe(0);
    // lenken mellom minnene forsvinner med minnet og er TALT i planen og i kvitteringen (D10d); notatet sier ærlig at en lenke utenfor omfanget bare kan slettes av kaskaden
    expect(before["memory_links"]).toBe(1);
    expect(after["memory_links"]).toBe(0);
    expect(done.record_counts["memory_links"]).toBe(1);
    expect(plan.derived_note_no).toContain("kaskade");
    expect((await audits(W6.tenant)).map((a) => a.type)).toEqual([MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseCompleted]);
  });

  it("tenant: alt i minneområdene og samtalene er borte, og alt katalogen sier beholdes finnes fortsatt - tellerne har ikke gått ned", async () => {
    const plan = ok(await service.plan(idOf(W8), { kind: "tenant" }));
    const planned = Object.fromEntries(plan.deleted.map((d) => [d.table, d.count]));
    for (const table of ["memory_items", "memory_episodes", "memory_vectors", "summaries", "memory_profiles", "entities", "relations", "decisions", "commitments", "deadlines", "sessions", "messages"]) {
      expect(planned[table], `tenant-planen teller ${table}`).toBeGreaterThan(0);
    }
    expect(plan.retained.map((r) => r.id)).not.toContain("person_scope_unlinked");
    const retainedTables = RETAINED_TABLES("tenant");
    const before = await tenantCounts([...retainedTables, ...Object.keys(planned)], W8.tenant);
    // beholdt-listen er ikke tom av seg selv: disse har rader i verden
    for (const table of ["tenants", "person_tenants", "memory_spaces", "memory_sources", "erasure_requests", "erasure_fingerprints"]) expect(before[table], `${table} har rader før`).toBeGreaterThan(0);

    ok(await service.erase(idOf(W8), { kind: "tenant" }, { idempotencyKey: KEY(61), confirm: true, confirmPlanDigest: plan.plan_digest }));

    const after = await tenantCounts([...retainedTables, ...Object.keys(planned)], W8.tenant);
    for (const table of Object.keys(planned)) expect(after[table], `${table} er slettet av tenant-omfanget`).toBe(0);
    for (const table of retainedTables) if (before[table] !== undefined) expect(after[table] as number, `${table} beholdes`).toBeGreaterThanOrEqual(before[table] as number);
    expect(Number((await db.adminPool.query("SELECT count(*) AS n FROM people WHERE person_id = ANY($1)", [[OWNER, OTHER]])).rows[0].n)).toBe(2);
    expect(await countOf("memory_sources", W8.tenant)).toBe(3);
    expect((await audits(W8.tenant)).map((a) => a.type)).toEqual([MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseCompleted]);
  });
});

describe("idempotens", () => {
  it("samme nøkkel igjen: den LAGREDE kvitteringen uten ny sletting, uten ny bekreftelse og uten ny revisjonsrad for intensjon", async () => {
    const auditsBefore = (await audits(W1.tenant)).length;
    const replay = ok(await service.erase(idOf(W1), SCOPE_BUSINESS, { idempotencyKey: KEY(1), confirm: false, confirmPlanDigest: undefined }));
    expect(replay).toMatchObject({ status: "completed", idempotent_replay: true, plan_digest: null, scope: { type: "memory_space", memory_space: "business" } });
    expect(replay.record_counts["memory_items"]).toBe(1);
    expect(replay.note_no).toContain("allerede utført");
    // den gjentatte kvitteringen bærer samme «beholdes»-liste for omfanget som planen
    expect(replay.retained).toEqual(ok(await service.plan(idOf(W1), SCOPE_BUSINESS)).retained);
    expect((await audits(W1.tenant)).length).toBe(auditsBefore);
  });

  it("kvitteringen viser listen over det beholdte slik den ble lagret, og sier fra når den ikke ble lagret", async () => {
    const ledgerId = memoryDataLedgerId(W1.tenant, KEY(1));
    const params = { idempotencyKey: KEY(1), confirm: false, confirmPlanDigest: undefined };
    const current = ok(await service.plan(idOf(W1), SCOPE_BUSINESS)).retained;
    expect((await db.adminPool.query("SELECT retained FROM erasure_requests WHERE request_id = $1", [ledgerId])).rows).toEqual([{ retained: current }]);
    await db.adminPool.query(`UPDATE erasure_requests SET retained = '[{"id":"lagret_den_gangen","tables":[],"reason_no":"r"}]'::jsonb WHERE request_id = $1`, [ledgerId]);
    expect(ok(await service.erase(idOf(W1), SCOPE_BUSINESS, params)).retained.map((r) => r.id)).toEqual(["lagret_den_gangen"]);
    await db.adminPool.query("UPDATE erasure_requests SET retained = NULL WHERE request_id = $1", [ledgerId]);
    const old = ok(await service.erase(idOf(W1), SCOPE_BUSINESS, params));
    expect(old.retained).toEqual([]);
    expect(old.note_no).toContain("ikke lagret den gangen");
    await db.adminPool.query("UPDATE erasure_requests SET retained = $2 WHERE request_id = $1", [ledgerId, JSON.stringify(current)]);
  });

  it("samme nøkkel med et ANNET omfang avvises (`idempotency_key_scope_mismatch`) - kvitteringen for ett omfang kan aldri brukes som kvittering for et annet", async () => {
    const r = await service.erase(idOf(W1), { kind: "person" }, { idempotencyKey: KEY(1), confirm: true, confirmPlanDigest: ok(await service.plan(idOf(W1), { kind: "person" })).plan_digest });
    expect(r).toMatchObject({ ok: false, status: 409, error: "idempotency_key_scope_mismatch" });
    expect(await countOf("memory_items", W1.tenant, "AND space = 'personal'")).toBeGreaterThan(0);
  });

  it("nøkkelen er tenant-skopet: kvitterings-id-en avhenger av tenanten, og en annen tenants fullførte kvittering gir aldri en erstatning (replay) her", async () => {
    expect(memoryDataLedgerId(W1.tenant, KEY(1))).not.toBe(memoryDataLedgerId(W2.tenant, KEY(1)));
    expect(memoryDataLedgerId(W1.tenant, KEY(1))).toBe(memoryDataLedgerId(W1.tenant, KEY(1)));
    expect(memoryDataLedgerId(W1.tenant, KEY(1))).toMatch(/^memdata-[0-9a-f]{40}$/);
    // W2 har ingen kvittering for KEY(1): uten bekreftelse får den en plan (409), ikke en replay av W1 sin sletting
    const r = await service.erase(idOf(W2), SCOPE_BUSINESS, { idempotencyKey: KEY(1), confirm: false, confirmPlanDigest: undefined });
    expect(r).toMatchObject({ ok: false, status: 409, error: "confirmation_required" });
    expect(await countOf("memory_items", W2.tenant, "AND space = 'business'")).toBe(1);
  });

  it("en samtidig lik forespørsel avvises (`request_in_progress`) av advisory-låsen, den første fullføres, låsen frigjøres, og en senere er en replay", async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let entered: () => void = () => undefined;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const slow = {
      previewErasure: (s: ErasureScope) => erasure.previewErasure(s),
      executeErasure: async (p: Parameters<ErasureService["executeErasure"]>[0]) => { entered(); await hold; return erasure.executeErasure(p); }
    };
    const svc = new MemoryDataService({ pool: db.appPool, exporter: new MemoryJsonExporter(db.appPool), erasure: slow });
    // advisory-låsen er DELT mellom prosesser (og tjenesteinstanser): den andre kommer fra en ANNEN instans mot samme database. (En andre forespørsel til SAMME instans avvises av prosess-semaforen: 429 `erase_in_progress`, se wph3-memory-data-erase-protocol-db.)
    const other = new MemoryDataService({ pool: db.appPool, exporter: new MemoryJsonExporter(db.appPool), erasure });
    const plan = ok(await svc.plan(idOf(W3), SCOPE_BUSINESS));
    const params = { idempotencyKey: KEY(3), confirm: true, confirmPlanDigest: plan.plan_digest };
    const first = svc.erase(idOf(W3), SCOPE_BUSINESS, params);
    await enteredPromise;
    expect(await advisoryLocks()).toBe(1);
    const second = await other.erase(idOf(W3), SCOPE_BUSINESS, params);
    expect(second).toMatchObject({ ok: false, status: 409, error: "request_in_progress" });
    expect(await countOf("memory_items", W3.tenant, "AND space = 'business'")).toBe(1);
    release();
    expect(ok(await first)).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(await advisoryLocks()).toBe(0);
    expect(ok(await svc.erase(idOf(W3), SCOPE_BUSINESS, { idempotencyKey: KEY(3), confirm: false, confirmPlanDigest: undefined }))).toMatchObject({ idempotent_replay: true });
    expect(await countOf("erasure_requests", W3.tenant, `AND request_id = '${memoryDataLedgerId(W3.tenant, KEY(3))}'`)).toBe(1);
    expect(await countOf("memory_items", W3.tenant, "AND space = 'business'")).toBe(0);
  });

  it("en forespørsel som feiler midt i løpet frigjør låsen, og samme nøkkel kan prøves på nytt", async () => {
    let calls = 0;
    const flaky = {
      previewErasure: (s: ErasureScope) => erasure.previewErasure(s),
      executeErasure: async (p: Parameters<ErasureService["executeErasure"]>[0]) => { calls += 1; if (calls === 1) throw new Error("boom_for_test"); return erasure.executeErasure(p); }
    };
    const svc = new MemoryDataService({ pool: db.appPool, exporter: new MemoryJsonExporter(db.appPool), erasure: flaky });
    const plan = ok(await svc.plan(idOf(W3), { kind: "memory_space", space: "project" }));
    const params = { idempotencyKey: KEY(33), confirm: true, confirmPlanDigest: plan.plan_digest };
    await expect(svc.erase(idOf(W3), { kind: "memory_space", space: "project" }, params)).rejects.toThrow("boom_for_test");
    expect(await advisoryLocks()).toBe(0);
    expect(ok(await svc.erase(idOf(W3), { kind: "memory_space", space: "project" }, params))).toMatchObject({ status: "completed", idempotent_replay: false });
  });
});

describe("klasse D håndheves av Policy Gateway", () => {
  it("kill switch: 403 `policy_denied`, ingenting slettes, feilen revideres (kode, ikke innhold), og samme nøkkel virker når bryteren er av", async () => {
    const plan = ok(await service.plan(idOf(W4), SCOPE_BUSINESS));
    const params = { idempotencyKey: KEY(4), confirm: true, confirmPlanDigest: plan.plan_digest };
    killSwitch.activate("test");
    try {
      const denied = await service.erase(idOf(W4), SCOPE_BUSINESS, params);
      expect(denied).toMatchObject({ ok: false, status: 403, error: "policy_denied" });
    } finally {
      killSwitch.deactivate();
    }
    expect(await countOf("memory_items", W4.tenant, "AND space = 'business'")).toBe(1);
    const rows = (await audits(W4.tenant)).filter((a) => a.type.startsWith("memory_data.erase"));
    expect(rows.map((r) => r.type)).toEqual([MEMORY_DATA_AUDIT_TYPES.eraseRequested, MEMORY_DATA_AUDIT_TYPES.eraseFailed]);
    expect(rows[1]?.payload["error_code"]).toBe("policy_denied");
    expect(await advisoryLocks()).toBe(0);
    expect(ok(await service.erase(idOf(W4), SCOPE_BUSINESS, params))).toMatchObject({ status: "completed" });
    expect(await countOf("memory_items", W4.tenant, "AND space = 'business'")).toBe(0);
  });

  it("en annen person i eierens tenant, en delegert identitet og en identitet i en tenant som ikke er eierens nektes (class_d: krever godkjenning) - ingenting slettes", async () => {
    const cases: Array<[string, IdentityContext, MemoryWorld]> = [
      ["annen person i eierens tenant", idOf(W5, OTHER), W5],
      ["delegert identitet", idOf(W5, OWNER, { delegation_id: "deleg-1" } as Partial<IdentityContext>), W5],
      ["fremmed tenant", idOf(FOREIGN, FOREIGN.owner), FOREIGN]
    ];
    for (const [label, identity, world] of cases) {
      const plan = ok(await service.plan(identity, SCOPE_BUSINESS));
      const r = await service.erase(identity, SCOPE_BUSINESS, { idempotencyKey: KEY(5), confirm: true, confirmPlanDigest: plan.plan_digest });
      expect(r, label).toMatchObject({ ok: false, status: 403, error: "policy_denied" });
      expect(await countOf("memory_items", world.tenant, "AND space = 'business'"), label).toBe(1);
    }
  });

  it("omfanget kommer fra identiteten: en tenant-id i en annens navn kan ikke uttrykkes (tjenesten tar kun scope-art og område, aldri tenant eller person)", async () => {
    const plan = ok(await service.plan(idOf(W5), { kind: "person" }));
    expect(plan.scope).toMatchObject({ tenant_id: W5.tenant, person_id: OWNER });
    const text = JSON.stringify(plan);
    expect(text).not.toContain(W1.tenant);
    expect(text).not.toContain(FOREIGN.tenant);
  });
});

describe("revisjon er fail-closed", () => {
  it("kan intensjonen ikke revideres, slettes ingenting (503 `audit_unavailable`)", async () => {
    const block = { on: false };
    const svc = new MemoryDataService({ pool: auditBlockingPool(db.appPool, block), exporter: new MemoryJsonExporter(db.appPool), erasure });
    const plan = ok(await svc.plan(idOf(W5), SCOPE_BUSINESS));
    block.on = true;
    const r = await svc.erase(idOf(W5), SCOPE_BUSINESS, { idempotencyKey: KEY(6), confirm: true, confirmPlanDigest: plan.plan_digest });
    block.on = false;
    expect(r).toMatchObject({ ok: false, status: 503, error: "audit_unavailable" });
    expect(await countOf("memory_items", W5.tenant, "AND space = 'business'")).toBe(1);
    expect(await countOf("erasure_requests", W5.tenant, "AND request_id LIKE 'memdata-%'")).toBe(0);
    expect(await advisoryLocks()).toBe(0);
  });

  it("kan eksporten ikke revideres, returneres INGEN data (503 `audit_unavailable`)", async () => {
    const block = { on: true };
    const svc = new MemoryDataService({ pool: auditBlockingPool(db.appPool, block), exporter: new MemoryJsonExporter(db.appPool), erasure });
    const r = await svc.export(idOf(W5), { kind: "tenant" }, { includeHealth: false });
    expect(r).toEqual({ ok: false, status: 503, error: "audit_unavailable" });
    expect(JSON.stringify(r)).not.toContain("Kaffe");
    block.on = false;
    expect((await svc.export(idOf(W5), { kind: "tenant" }, { includeHealth: false })).ok).toBe(true);
  });

  it("kan utfallet ikke revideres ETTER en vellykket sletting, er slettingen likevel gyldig og kvitteringen returneres (kvitteringen i erasure_requests er beviset)", async () => {
    const block = { on: false };
    const svc = new MemoryDataService({ pool: auditBlockingPool(db.appPool, block), exporter: new MemoryJsonExporter(db.appPool), erasure: {
      previewErasure: (s: ErasureScope) => erasure.previewErasure(s),
      executeErasure: async (p: Parameters<ErasureService["executeErasure"]>[0]) => { const res = await erasure.executeErasure(p); block.on = true; return res; }
    } });
    const plan = ok(await svc.plan(idOf(W5), SCOPE_BUSINESS));
    const r = await svc.erase(idOf(W5), SCOPE_BUSINESS, { idempotencyKey: KEY(7), confirm: true, confirmPlanDigest: plan.plan_digest });
    block.on = false;
    expect(r).toMatchObject({ ok: true, data: { status: "completed" } });
    expect(await countOf("memory_items", W5.tenant, "AND space = 'business'")).toBe(0);
    expect((await audits(W5.tenant)).map((a) => a.type)).toContain(MEMORY_DATA_AUDIT_TYPES.eraseRequested);
    expect((await audits(W5.tenant)).map((a) => a.type)).not.toContain(MEMORY_DATA_AUDIT_TYPES.eraseCompleted);
  });
});

describe("eksport via tjenesten", () => {
  it("revideres FØR dataene returneres (kun tellere), og helse krever uttrykkelig valg", async () => {
    const before = (await audits(W2.tenant)).filter((a) => a.type === MEMORY_DATA_AUDIT_TYPES.exported).length;
    const e = ok(await service.export(idOf(W2), { kind: "tenant" }, { includeHealth: false }));
    expect(e.contract_version).toBe(1);
    const rows = (await audits(W2.tenant)).filter((a) => a.type === MEMORY_DATA_AUDIT_TYPES.exported);
    expect(rows).toHaveLength(before + 1);
    const last = rows.at(-1)!;
    expect(last).toMatchObject({ decision: "ALLOW", tool_id: "memory_data", action: "export", capability_class: "A" });
    expect(last.payload).toMatchObject({ scope_type: "tenant", memory_space: null, include_health: false, contract_version: 1, rows_total: e.totals.rows });
    expect((last.payload["section_counts"] as Record<string, number>)["memory_items"]).toBe(e.sections["memory_items"]?.count);
    expect(JSON.stringify(last.payload)).not.toContain("Kaffe");
    expect(JSON.stringify(last.payload)).not.toContain(W2.secrets.token);
    expect(await service.export(idOf(W2), { kind: "memory_space", space: "health" }, { includeHealth: false })).toMatchObject({ ok: false, status: 400, error: "malformed_request", reason: "include_health_required" });
    expect(ok(await service.export(idOf(W2), { kind: "memory_space", space: "health" }, { includeHealth: true })).sections["memory_items"]?.count).toBe(1);
    expect(await service.export(idOf(W2), { kind: "memory_space", space: "ikke-et-omrade" }, { includeHealth: false })).toMatchObject({ ok: false, status: 400, reason: "space" });
  });

  it("én eksport om gangen: en samtidig andre avvises (429 `export_in_progress`) i stedet for å multiplisere belastningen, og slippes igjen etterpå (også etter en feil)", async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let entered: () => void = () => undefined;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const real = new MemoryJsonExporter(db.appPool);
    let fail = false;
    const slow = { export: async (...args: Parameters<MemoryJsonExporter["export"]>) => { entered(); await hold; if (fail) throw new Error("export_boom_for_test"); return real.export(...args); } };
    const svc = new MemoryDataService({ pool: db.appPool, exporter: slow, erasure });
    const first = svc.export(idOf(W2), { kind: "tenant" }, { includeHealth: false });
    await enteredPromise;
    expect(await svc.export(idOf(W2), { kind: "tenant" }, { includeHealth: false })).toEqual({ ok: false, status: 429, error: "export_in_progress" });
    release();
    expect((await first).ok).toBe(true);
    fail = true;
    await expect(svc.export(idOf(W2), { kind: "tenant" }, { includeHealth: false })).rejects.toThrow("export_boom_for_test");
    fail = false;
    expect((await svc.export(idOf(W2), { kind: "tenant" }, { includeHealth: false })).ok).toBe(true);
  });
});

describe("kontrollsentrene: Minne og Personvern viser ruten og MÅLER bruken", () => {
  const idCenter = (w: MemoryWorld): IdentityContext => idOf(w);
  async function report(center: "memory" | "privacy", w: MemoryWorld, route: boolean, pool: pg.Pool = db.appPool): Promise<ControlCenterReport> {
    const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    reg.register(center === "memory"
      ? createMemoryCenter({ pool, env: {}, ...(route ? { memoryDataRoute: true as const } : {}) })
      : createPrivacyCenter({ pool, env: {}, ...(route ? { memoryDataRoute: true as const } : {}) }));
    return (await reg.report(center, idCenter(w))) as ControlCenterReport;
  }
  const item = (r: ControlCenterReport, section: string, id: string) => r.sections.find((s) => s.id === section)?.items.find((i) => i.id === id);

  it("uten ruten (flagget AV): Minne-seksjonen sier at inngangen ikke finnes og at eksport ikke er målt, og Personvern-elementet er det gamle (WARN, wired: false) - uten et eneste av de nye elementene", async () => {
    const mem = await report("memory", W1, false);
    const sec = mem.sections.find((s) => s.id === "erasure")!;
    expect(sec.summary_no).toContain("finnes ikke som app-rute ennå (DEFERRED, JARVIS-060)");
    expect(sec.summary_no).toContain("eksport er IKKE målt");
    expect(sec.source).toBe("erasure_requests + erasure_fingerprints (tenant-RLS; omfang og antall, aldri innhold)");
    for (const id of ["data_route", "export_activity", "erase_activity"]) expect(item(mem, "erasure", id), id).toBeUndefined();
    const priv = await report("privacy", W1, false);
    expect(item(priv, "deletion_evidence", "entry_point")).toMatchObject({ status: "WARN", facts: { wired: false } });
    expect(item(priv, "deletion_evidence", "entry_point")?.detail_no).toContain("ikke tilgjengelig som app-rute");
  });

  it("med ruten: inngangen er koblet (OK, men IKKE verifisert i drift), og bruken er MÅLT fra revisjonssporet - her ingen eksport/sletting ennå, så «ingen» er en måling, ikke en antakelse", async () => {
    const mem = await report("memory", W5, true);
    expect(item(mem, "erasure", "data_route")).toMatchObject({ status: "OK", facts: { wired: true, route: "/owner/memory-data", verified_in_operation: false } });
    expect(item(mem, "erasure", "data_route")?.detail_no).toContain("IKKE verifisert i drift");
    expect(mem.sections.find((s) => s.id === "erasure")!.summary_no).toContain("MÅLT fra revisjonssporet");
    expect(mem.sections.find((s) => s.id === "erasure")!.source).toContain("audit_events (memory_data.*)");
    const priv = await report("privacy", W5, true);
    expect(item(priv, "deletion_evidence", "entry_point")).toMatchObject({ status: "OK", facts: { wired: true, route: "/owner/memory-data", verified_in_operation: false } });
  });

  it("målingen teller eksport og sletting per tenant (kun tellere): W1 har én fullført sletting og én eksport; W4 har en kill-switch-feil og en fullført sletting; en forespørsel uten utfall er en advarsel", async () => {
    await service.export(idOf(W1), { kind: "tenant" }, { includeHealth: false });
    const m1 = await report("memory", W1, true);
    const exp1 = item(m1, "erasure", "export_activity")!;
    expect(exp1).toMatchObject({ status: "OK", facts: { measured: true, source: "audit_events", window_days: 30, exports: 1 } });
    expect(exp1.detail_no).toContain("1 eksporter via appen");
    expect(item(m1, "erasure", "erase_activity")).toMatchObject({ status: "OK", facts: { measured: true, requested: 1, completed: 1, failed: 0, without_outcome: 0 } });
    const m4 = await report("memory", W4, true);
    // W4: kill-switch-forsøket (requested + failed) og så den vellykkede (requested + completed) MED SAMME NØKKEL: det feilede forsøket er LØST av den senere fullføringen (A-I3), ikke lenger en åpen feil
    expect(item(m4, "erasure", "erase_activity")).toMatchObject({ status: "OK", facts: { requested: 2, completed: 1, failed: 0, failed_resolved: 1, without_outcome: 0 } });
    expect(item(m4, "erasure", "erase_activity")?.detail_no).toContain("1 feilet forsøk senere fullført med samme nøkkel");
    // en intensjon uten utfall (for eksempel et krasj mellom revisjon og sletting): advarsel, aldri «i orden»
    await db.adminPool.query(
      `INSERT INTO audit_events (tenant_id, person_id, type, decision, tool_id, action, capability_class, payload) VALUES ($1, $2, 'memory_data.erase_requested', 'ALLOW', 'memory_data', 'erase', 'D', '{}'::jsonb)`, [W2.tenant, OWNER]
    );
    const m2 = await report("memory", W2, true);
    expect(item(m2, "erasure", "erase_activity")).toMatchObject({ status: "WARN", facts: { requested: 1, completed: 0, failed: 0, without_outcome: 1 } });
    expect(item(m2, "erasure", "erase_activity")?.detail_no).toContain("IKKE bevist fullført");
  });

  it("et feilet forsøk er en ÅPEN feil (FEIL) til en senere sletting med SAMME nøkkel er fullført; en annen nøkkel, en fullføring FØR feilen og en feil uten nøkkel løser den aldri (A-I3)", async () => {
    const audit = async (type: string, ledger: string | null): Promise<void> => {
      await db.adminPool.query(
        `INSERT INTO audit_events (tenant_id, person_id, type, decision, tool_id, action, capability_class, payload) VALUES ($1, $2, $3, 'ALLOW', 'memory_data', 'erase', 'D', $4::jsonb)`,
        [W7.tenant, OWNER, type, JSON.stringify(ledger === null ? {} : { ledger_id: ledger })]
      );
    };
    const T = MEMORY_DATA_AUDIT_TYPES;
    const activity = async (): Promise<NonNullable<ReturnType<typeof item>>> => item(await report("memory", W7, true), "erasure", "erase_activity")!;
    // 1) kun et feilet forsøk (intensjon + feil): åpen feil
    await audit(T.eraseRequested, "memdata-l1"); await audit(T.eraseFailed, "memdata-l1");
    expect(await activity()).toMatchObject({ status: "FAIL", facts: { requested: 1, completed: 0, failed: 1, failed_resolved: 0, without_outcome: 0 } });
    // 2) nytt forsøk med SAMME nøkkel som lyktes: feilen er løst (historikk, ikke feil), og regnskapet går opp
    await audit(T.eraseRequested, "memdata-l1"); await audit(T.eraseCompleted, "memdata-l1");
    const resolved = await activity();
    expect(resolved).toMatchObject({ status: "OK", facts: { requested: 2, completed: 1, failed: 0, failed_resolved: 1, without_outcome: 0 } });
    expect(resolved.detail_no).toContain("0 feilet og ikke fullført");
    expect(resolved.detail_no).toContain("1 feilet forsøk senere fullført med samme nøkkel");
    // 3) et NYTT feilet forsøk med en annen nøkkel er en åpen feil, og en fullføring for en tredje nøkkel løser den ikke
    await audit(T.eraseRequested, "memdata-l2"); await audit(T.eraseFailed, "memdata-l2");
    await audit(T.eraseRequested, "memdata-l9"); await audit(T.eraseCompleted, "memdata-l9");
    expect(await activity()).toMatchObject({ status: "FAIL", facts: { requested: 4, completed: 2, failed: 1, failed_resolved: 1, without_outcome: 0 } });
    // 4) en fullføring som kom FØR feilen (lavere audit_id) løser den ikke, og en feil uten nøkkel kan aldri løses
    await audit(T.eraseCompleted, "memdata-l4"); await audit(T.eraseFailed, "memdata-l4");
    await audit(T.eraseFailed, null); await audit(T.eraseCompleted, "memdata-l5");
    expect(await activity()).toMatchObject({ status: "FAIL", facts: { completed: 4, failed: 3, failed_resolved: 1 } });
    // 5) løses l2 til slutt, er det bare de to siste (l4: fullføring før feil, og feilen uten nøkkel) som står åpne
    await audit(T.eraseCompleted, "memdata-l2");
    expect(await activity()).toMatchObject({ status: "FAIL", facts: { completed: 5, failed: 2, failed_resolved: 2 } });
  });

  it("eldre enn 30 døgn teller ikke, og en annen tenants bruk er usynlig (tenant-isolasjon)", async () => {
    // 45 døgn gammel målt mot SAMME injiserte klokke som rapporten (`NOW`), ikke databasens: ellers flytter raden seg inn i vinduet når kalenderen går forbi `NOW`.
    await db.adminPool.query(
      `INSERT INTO audit_events (at, tenant_id, person_id, type, decision, tool_id, action, capability_class, payload) VALUES ($3, $1, $2, 'memory_data.exported', 'ALLOW', 'memory_data', 'export', 'A', '{}'::jsonb)`, [W3.tenant, OWNER, new Date(NOW.getTime() - 45 * 86_400_000)]
    );
    const m3 = await report("memory", W3, true);
    expect(item(m3, "erasure", "export_activity")).toMatchObject({ facts: { exports: 0 } });
    const w5 = await report("memory", W5, true);
    expect(JSON.stringify(w5)).not.toContain(W1.tenant);
    expect(item(w5, "erasure", "export_activity")).toMatchObject({ facts: { exports: 1 } });
  });

  it("kan revisjonssporet ikke leses, står bruken som UKJENT (IKKE målt) - aldri «ingen» - og senteret kastes ikke", async () => {
    const broken = {
      connect: async () => { throw new Error("db_down_for_test"); }
    } as unknown as pg.Pool;
    const mem = await report("memory", W1, true, broken);
    // alle lesere feiler, så seksjonen står som ukjent; ruten er likevel ikke «i orden» på noe vis
    expect(mem.sections.find((s) => s.id === "erasure")?.status).toBe("UNKNOWN");
    expect(item(mem, "erasure", "export_activity")).toBeUndefined();
  });

  it("registerControlCenters dobbeltsjekker: ruten vises KUN når flagget er eksakt `on` OG ruten er koblet - ellers er senteret som uten", async () => {
    const wiring = (env: Record<string, string>, route: boolean) => ({ pool: db.appPool as never, env: { JARVIS_CONTROL_CENTER_MEMORY: "on", JARVIS_CONTROL_CENTER_PRIVACY: "on", ...env }, now: () => NOW, ...(route ? { memoryDataRoute: true as const } : {}) });
    const build = async (env: Record<string, string>, route: boolean): Promise<string> => {
      const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
      registerControlCenters(reg, wiring(env, route));
      return JSON.stringify([await reg.report("memory", idCenter(W5)), await reg.report("privacy", idCenter(W5))]);
    };
    const off = await build({}, false);
    expect(await build({ JARVIS_CONTROL_CENTER_MEMORY_ERASURE: "on" }, false)).toBe(off);
    expect(await build({ JARVIS_CONTROL_CENTER_MEMORY_ERASURE: "true" }, true)).toBe(off);
    expect(await build({ JARVIS_CONTROL_CENTER_MEMORY_ERASURE: "ON" }, true)).toBe(off);
    expect(await build({ JARVIS_CONTROL_CENTER_MEMORY_ERASURE: "1" }, true)).toBe(off);
    const on = await build({ JARVIS_CONTROL_CENTER_MEMORY_ERASURE: "on" }, true);
    expect(on).not.toBe(off);
    expect(on).toContain("export_activity");
    expect(off).not.toContain("export_activity");
  });
});

describe("kvitteringens form", () => {
  it("returnerer kun identifikatorer, tellere og fast tekst (aldri innhold)", async () => {
    const plan = ok(await service.plan(idOf(W2), { kind: "memory_space", space: "home" }));
    const r = ok(await service.erase(idOf(W2), { kind: "memory_space", space: "home" }, { idempotencyKey: KEY(8), confirm: true, confirmPlanDigest: plan.plan_digest })) as MemoryDataErased;
    expect(Object.keys(r).sort()).toEqual(["idempotency_key", "idempotent_replay", "note_no", "plan_digest", "record_counts", "retained", "rows_deleted", "scope", "status"]);
    expect(r.rows_deleted).toBe(Object.values(r.record_counts).reduce((a, n) => a + n, 0));
  });
});
