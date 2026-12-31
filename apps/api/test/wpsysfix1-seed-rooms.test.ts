import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdentityService } from "@jarvis/core";
import { seedOwner } from "../src/seed.ts";
import { INCIDENT_PRODUCER_MEMORY_SPACE } from "../src/incident-producers.ts";
import { startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SYSFIX1: standard-seeden lager også eierens virksomhetsrom (produsentene skriver hendelser dit), idempotent og uten å endre rader som finnes fra før.
 */
let db: H0Db;
const owner = { tenant_id: "tenant-sysfix-room", owner_person_id: "person-sysfix-room", owner_display_name: "Seed Owner" };
const manual = { tenant_id: "tenant-sysfix-manual", owner_person_id: "person-sysfix-manual", owner_display_name: "Seed Owner 2" };

const rooms = async (tenant: string): Promise<Array<{ memory_space_id: string; space: string }>> =>
  (await db.adminPool.query("SELECT memory_space_id, space FROM memory_spaces WHERE tenant_id = $1 ORDER BY space", [tenant])).rows;

beforeAll(async () => { db = await startH0Db("sysfixroom"); }, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);

describe("seedOwner: personlig rom og virksomhetsrom", () => {
  it("fersk database: begge rom finnes, virksomhetsrommet bærer tenant-id-en, og en ny kjøring endrer ingenting", async () => {
    await seedOwner(db.adminPool, owner);
    const expected = [{ memory_space_id: `ms-${owner.tenant_id}-business`, space: "business" }, { memory_space_id: "personal", space: "personal" }];
    expect(await rooms(owner.tenant_id)).toEqual(expected);
    await seedOwner(db.adminPool, owner);
    expect(await rooms(owner.tenant_id)).toEqual(expected);
  });

  it("eierens enhet får en identitet i rommet hendelsene skrives til", async () => {
    await seedOwner(db.adminPool, owner);
    const resolved = await new IdentityService(db.appPool).resolveIdentity({
      person_id: owner.owner_person_id, tenant_id: owner.tenant_id, device_id: "jarvis-core", memory_space: INCIDENT_PRODUCER_MEMORY_SPACE, session_id: "s-sysfix", channel: "web", auth_strength: "active"
    });
    expect(resolved.ok).toBe(true);
  });

  it("et virksomhetsrom drift har opprettet fra før (egen id) står urørt, uten feil og uten duplikat", async () => {
    await db.adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'x', 'person') ON CONFLICT DO NOTHING", [manual.tenant_id]);
    await db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('rom-fra-drift', $1, 'business')", [manual.tenant_id]);
    await seedOwner(db.adminPool, manual);
    expect(await rooms(manual.tenant_id)).toEqual([{ memory_space_id: "rom-fra-drift", space: "business" }]);
  });
});
