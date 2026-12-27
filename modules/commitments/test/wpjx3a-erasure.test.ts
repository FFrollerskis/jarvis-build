import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { lockErasureFenceForErasure, PgApprovalStore } from "@jarvis/core";
import { LocalHashEmbedding } from "@jarvis/memory";
import { CommitmentService, SYSTEM_COMMITMENT_IDS } from "@jarvis/commitments";
import { ErasureService } from "../../erasure/src/erasure-service.ts";
import { buildErasurePlanView } from "../../erasure/src/memory-data-plan.ts";
// Relative imports of the neighbours' sources (same precedent as the erasure tests): no new package dependency only for a test.
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "../../policy/src/index.ts";
import { seedTenants, startCommitmentsDb, type CommitmentsDb } from "./support/db.ts";

/**
 * WP-JX3a: erasure of the four commitment tables through the REAL `ErasureService`. Space, person and tenant scope delete commitments (with their history, remembered keys and source links) children first,
 * with honest counts, and leave other persons, spaces and tenants alone. Commitments of the business and project spaces are company data and survive a person erasure, and the plan says so.
 */
const A = "jx3a-era-a";
const B = "jx3a-era-b";
/** A tenant with memory_spaces rows for `business` and `personal` only: the other spaces have none. */
const C = "jx3a-era-c";
const OWNER = "p-era-owner";
const OTHER = "p-era-other";
const TABLES = ["commitment_items", "commitment_events", "commitment_source_links", "commitment_command_keys"] as const;

let db: CommitmentsDb;
let erasure: ErasureService;
let service: CommitmentService;

beforeAll(async () => {
  db = await startCommitmentsDb("jx3a-era");
  await seedTenants(db.adminPool, [
    { tenant_id: A, person_id: OWNER },
    { tenant_id: B, person_id: OWNER },
    { tenant_id: A, person_id: OTHER },
    { tenant_id: C, person_id: OWNER },
    { tenant_id: C, person_id: OTHER }
  ]);
  for (const [tenant, space] of [[A, "business"], [A, "personal"], [A, "health"], [B, "business"], [C, "business"], [C, "personal"]] as const) {
    await db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
  }
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [A, B, C] }
  });
  erasure = new ErasureService(db.appPool, policy, new LocalHashEmbedding());
  service = new CommitmentService({ pool: db.appPool });
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 60_000);

/** One commitment with a second history event, the two remembered keys and one source link; returns its id. */
async function seed(tenant: string, space: MemorySpace, person: string, name: string): Promise<string> {
  const context = { tenant_id: tenant, memory_spaces: [space], actor_kind: "owner" as const, actor_person_id: person };
  const created = await service.create(context, { idempotency_key: `era-${name}`, channel: "web", memory_space_id: space, kind: "commitment", title: `Tittel ${name}` });
  if (!created.ok) throw new Error(created.code);
  const done = await service.complete(context, { idempotency_key: `era-${name}-done`, channel: "web", commitment_id: created.commitment_id });
  if (!done.ok) throw new Error(done.code);
  await db.adminPool.query(
    "INSERT INTO commitment_source_links (link_id, tenant_id, commitment_id, memory_space_id, source_kind, source_id, role) VALUES ($1, $2, $3, $4, 'memory_item', $5, 'provenance')",
    [SYSTEM_COMMITMENT_IDS.eventId().replace("cme_", "cml_"), tenant, created.commitment_id, space, `mem-${name}`]
  );
  return created.commitment_id;
}

const rowsOf = async (id: string): Promise<number[]> =>
  Promise.all(TABLES.map(async (table) => (await db.adminPool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE commitment_id = $1`, [id])).rows[0]!.n));
const FULL = [1, 2, 1, 2];
const GONE = [0, 0, 0, 0];
const identity = (tenant: string, person: string = OWNER): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: "personal", session_id: "sess-era", device_id: "jarvis-core", channel: "api", auth_strength: "active"
});
const erase = (tenant: string, scope: Parameters<ErasureService["executeErasure"]>[0]["scope"]) => erasure.executeErasure({ scope, requestId: `req-jx3a-${randomUUID()}`, identity: identity(tenant) });

describe("sletting av forpliktelser", () => {
  it("memory_space: rommets forpliktelser forsvinner (lenker, hendelser, forpliktelse) med tellinger lik forhåndsvisningen; andre rom og tenants består", async () => {
    const gone = [await seed(A, "business", OWNER, "s1"), await seed(A, "business", OTHER, "s2")];
    const kept = [await seed(A, "personal", OWNER, "s3"), await seed(B, "business", OWNER, "s4")];
    const scope = { type: "memory_space" as const, tenant_id: A, memory_space_id: "business" as const };
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected).toMatchObject({ commitment_items: 2, commitment_events: 4, commitment_source_links: 2, commitment_command_keys: 4 });
    const result = await erase(A, scope);
    expect(result).toMatchObject({ status: "completed", record_counts: { commitment_items: 2, commitment_events: 4, commitment_source_links: 2, commitment_command_keys: 4 } });
    for (const id of gone) expect(await rowsOf(id)).toEqual(GONE);
    for (const id of kept) expect(await rowsOf(id)).toEqual(FULL);
  });

  it("person: egne forpliktelser i private rom (også helse) slettes; virksomhetens, andres og andre tenanters består", async () => {
    const gone = [await seed(A, "personal", OWNER, "p1"), await seed(A, "health", OWNER, "p2")];
    const kept = [await seed(A, "business", OWNER, "p3"), await seed(A, "personal", OTHER, "p4"), await seed(B, "business", OWNER, "p5")];
    const result = await erase(A, { type: "person", tenant_id: A, person_id: OWNER });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");
    for (const id of gone) expect(await rowsOf(id), id).toEqual(GONE);
    for (const id of kept) expect(await rowsOf(id), id).toEqual(FULL);
  });

  it("personplanen sier at virksomhetens forpliktelser beholdes, med begrunnelse (aldri stille utelatt)", async () => {
    const id = await seed(A, "business", OWNER, "v1");
    const scope = { type: "person" as const, tenant_id: A, person_id: OWNER };
    const plan = buildErasurePlanView(scope, await erasure.previewErasure(scope));
    const entry = plan.retained.find((r) => r.id === "person_scope_business_governance");
    for (const table of TABLES) expect(entry?.tables, table).toContain(table);
    expect(entry?.reason_no).toMatch(/forpliktelse/);
    expect(await rowsOf(id)).toEqual(FULL);
  });

  it("person og tenant: også rom uten `memory_spaces`-rad tømmes (motoren har ingen fremmednøkkel dit, så «completed» må bety at radene er borte)", async () => {
    // C has rows for `business` and `personal` only; the engine takes any space its caller is granted (`project`, `home`, `health`, `guest` here have none). The listed `personal` room holds one
    // commitment too, so counting it twice (as listed AND unlisted) would be visible in the numbers.
    const gone = [await seed(C, "home", OWNER, "u1"), await seed(C, "health", OWNER, "u2"), await seed(C, "personal", OWNER, "u6")];
    const company = await seed(C, "project", OWNER, "u3");
    const others = await seed(C, "guest", OTHER, "u4");
    const otherTenant = await seed(B, "project", OWNER, "u5");
    const two = { commitment_items: 2, commitment_events: 4, commitment_source_links: 2, commitment_command_keys: 4 };
    const three = { commitment_items: 3, commitment_events: 6, commitment_source_links: 3, commitment_command_keys: 6 };
    const person = { type: "person" as const, tenant_id: C, person_id: OWNER };
    expect((await erasure.previewErasure(person)).affected).toMatchObject(three);
    expect(await erase(C, person)).toMatchObject({ status: "completed", record_counts: three });
    for (const id of gone) expect(await rowsOf(id), id).toEqual(GONE);
    for (const id of [company, others, otherTenant]) expect(await rowsOf(id), id).toEqual(FULL);

    const tenant = { type: "tenant" as const, tenant_id: C };
    expect((await erasure.previewErasure(tenant)).affected).toMatchObject(two);
    expect(await erase(C, tenant)).toMatchObject({ status: "completed", record_counts: two });
    for (const id of [company, others]) expect(await rowsOf(id), id).toEqual(GONE);
    expect(await rowsOf(otherTenant)).toEqual(FULL);
  });

  it("tenant: alt i tenanten forsvinner, den andre tenanten består", async () => {
    const gone = [await seed(A, "business", OWNER, "t1"), await seed(A, "personal", OTHER, "t2")];
    const kept = [await seed(B, "business", OWNER, "t3")];
    const result = await erase(A, { type: "tenant", tenant_id: A });
    expect(result.status).toBe("completed");
    for (const id of gone) expect(await rowsOf(id)).toEqual(GONE);
    for (const id of kept) expect(await rowsOf(id)).toEqual(FULL);
  });

  it("en kommando venter mens en sletting av tenanten pågår (samme skrivevern som de andre skriverne), så «completed» ikke kan etterlate en samtidig opprettelse", async () => {
    const blocker = await db.adminPool.connect();
    try {
      await blocker.query("BEGIN");
      await lockErasureFenceForErasure(blocker, B);
      let settled = false;
      const context = { tenant_id: B, memory_spaces: ["business" as const], actor_kind: "owner" as const, actor_person_id: OWNER };
      const pending = service.create(context, { idempotency_key: "era-fence", channel: "web", memory_space_id: "business", kind: "commitment", title: "Tittel fence" }).finally(() => { settled = true; });
      await vi.waitFor(async () => {
        const { rows } = await db.adminPool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        expect(rows[0]!.n).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 50 });
      expect(settled).toBe(false);
      // The fence is the FIRST statement: while waiting, the command holds no write lock on any engine table (a fence taken after the writes would).
      const writing = await db.adminPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks l WHERE l.locktype = 'relation' AND l.mode = 'RowExclusiveLock' AND l.relation = ANY($1::regclass[])
           AND l.pid IN (SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted)`,
        [[...TABLES]]
      );
      expect(writing.rows[0]!.n).toBe(0);
      await blocker.query("COMMIT");
      await expect(pending).resolves.toMatchObject({ ok: true });
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
    }
  });
});
