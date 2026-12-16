import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { VisionService } from "../src/service.ts";
import { VisionSnapshotService, snapshotKeyBelongsToTenant } from "../src/snapshots.ts";
import { LocalFsStorageAdapter, type StorageAdapter } from "../src/storage.ts";
import { seedTenant, startVisionDb, type VisionDb } from "./support/harness.ts";

/**
 * WP-MC8b fiksrunde 1 (F8, reviewer B-M5): `reapTombstones` sletter KUN objekter i tenantens EGET nøkkelprefiks. Lagringsadapteren har én felles rot og kjenner ikke tenanter, så en gravstein
 * (rad) hvis `storage_key` peker inn i en ANNEN tenants prefiks (manipulert rad, feil gjenoppretting) ville ellers slettet den andres bildebytes. Sjekken `snapshotKeyBelongsToTenant` gjøres
 * FØR `storage.delete`; ved avvik hoppes det over, gravsteinen merkes som feilet (attempts + kode), og loggen har kun id-er (aldri nøkkelen).
 */
const A = "mc8b-reap-a";
const B = "mc8b-reap-b";
const BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

let db: VisionDb;
let root = "";
let storage: LocalFsStorageAdapter;
let snapshots: VisionSnapshotService;
const deleteCalls: string[] = [];

const tombstone = async (tenant: string, key: string): Promise<string> =>
  ((await db.admin.query(`INSERT INTO vision_snapshot_tombstones (tenant_id, memory_space_id, storage_backend, storage_key) VALUES ($1, 'home', 'local_fs', $2) RETURNING tombstone_id::text AS id`, [tenant, key])).rows[0] as { id: string }).id;
const rowOf = async (id: string): Promise<{ attempts: number; last_error: string | null } | undefined> =>
  (await db.admin.query(`SELECT attempts, last_error FROM vision_snapshot_tombstones WHERE tombstone_id = $1::bigint`, [id])).rows[0] as { attempts: number; last_error: string | null } | undefined;

beforeAll(async () => {
  db = await startVisionDb("mc8breap");
  root = await mkdtemp(join(tmpdir(), "jarvis-mc8b-reap-"));
  const inner = new LocalFsStorageAdapter(root);
  // en tynn adapter som husker hvilke nøkler som ble forsøkt slettet (beviset er at den fremmede nøkkelen ALDRI når adapteren)
  const spy: StorageAdapter = {
    backend: inner.backend,
    put: (key, bytes) => inner.put(key, bytes),
    get: (key, max) => inner.get(key, max),
    exists: (key) => inner.exists(key),
    delete: (key) => {
      deleteCalls.push(key);
      return inner.delete(key);
    }
  };
  storage = inner;
  snapshots = new VisionSnapshotService(db.app, spy, new VisionService(db.app));
  await seedTenant(db, A);
  await seedTenant(db, B);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("F8: reapTombstones sletter aldri en annen tenants objekt", () => {
  it("en gravstein i A som peker på B sin nøkkel: B sine bytes står urørt, adapteren får aldri nøkkelen, gravsteinen merkes som feilet, og A sin egen gravstein i samme batch slettes", async () => {
    const victimKey = VisionSnapshotService.storageKeyFor(B, "victim-1");
    await storage.put(victimKey, BYTES);
    const ownKey = VisionSnapshotService.storageKeyFor(A, "own-1");
    await storage.put(ownKey, BYTES);
    const foreign = await tombstone(A, victimKey); // manipulert rad: tenant A, nøkkel i B sitt prefiks
    const own = await tombstone(A, ownKey);
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
    try {
      const result = await snapshots.reapTombstones(A, "home");
      expect(result).toMatchObject({ deleted: 1, failed: 1 });
    } finally {
      vi.restoreAllMocks();
    }
    expect(deleteCalls).not.toContain(victimKey); // fanget ved kilden: aldri sendt til lagringen
    expect(await storage.get(victimKey)).toEqual(BYTES); // B sine bytes er der fortsatt
    expect(await storage.exists(ownKey)).toBe(false); // A sitt eget objekt ble slettet
    expect(await rowOf(own)).toBeUndefined();
    expect(await rowOf(foreign)).toEqual({ attempts: 1, last_error: "foreign_storage_key" }); // står igjen, merket
    const text = logged.join("\n");
    expect(text).toContain("vision_tombstone_delete_failed");
    expect(text).toContain(foreign); // kun id-er ...
    expect(text).not.toContain(victimKey); // ... aldri nøkkelen
    expect(text).not.toContain(B);
  });

  it("samme gravstein forsøkes på nytt ved neste kjøring og er fortsatt blokkert (attempts øker, objektet står)", async () => {
    const victimKey = VisionSnapshotService.storageKeyFor(B, "victim-2");
    await storage.put(victimKey, BYTES);
    const foreign = await tombstone(A, victimKey);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await snapshots.reapTombstones(A, "home");
      await snapshots.reapTombstones(A, "home");
    } finally {
      vi.restoreAllMocks();
    }
    expect(await rowOf(foreign)).toEqual({ attempts: 2, last_error: "foreign_storage_key" });
    expect(await storage.get(victimKey)).toEqual(BYTES);
    expect(deleteCalls).not.toContain(victimKey);
  });

  it("nøkler med feil form (tom id, undermappe, fremmed rot, annen tenants prefiks med samme lengde) slettes heller ikke", async () => {
    const hashPrefix = VisionSnapshotService.storageKeyFor(A, "").slice(0, -1);
    const bad = [`${hashPrefix}/sub/deep`, `${hashPrefix}/`, `snapshots/${"0".repeat(16)}/x`, `other/${hashPrefix.split("/")[1]}/x`];
    const ids: string[] = [];
    for (const key of bad) {
      try {
        ids.push(await tombstone(A, key));
      } catch {
        // CHECK-en på tabellen (migrasjon 134) avviser noen av formene allerede ved innsetting - da er raden aldri der
      }
    }
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await snapshots.reapTombstones(A, "home");
    } finally {
      vi.restoreAllMocks();
    }
    for (const key of bad) expect(deleteCalls, key).not.toContain(key);
    for (const id of ids) expect((await rowOf(id))?.last_error).toBe("foreign_storage_key");
  });

  it("kontroll: en gravstein med tenantens EGEN nøkkel slettes som før (ingen regresjon i den vanlige veien)", async () => {
    const key = VisionSnapshotService.storageKeyFor(B, "own-b-1");
    await storage.put(key, BYTES);
    const id = await tombstone(B, key);
    const result = await snapshots.reapTombstones(B, "home");
    expect(result).toMatchObject({ deleted: 1, failed: 0 });
    expect(await storage.exists(key)).toBe(false);
    expect(await rowOf(id)).toBeUndefined();
  });
});

/**
 * Fiksrunde 2 (F9, reviewer LOW-8): eierskapssjekken som funksjon, i denne filen (de samme påstandene står også i mc8b-vision-retrieval-isolation.test.ts, men en mutant av sjekken må kunne felles av reaper-testen alene).
 */
describe("F9 (fiksrunde 2): eierskapssjekken direkte (R03, R05)", () => {
  const own = VisionSnapshotService.storageKeyFor(A, "own-direct-1");

  it("tom tenant eier aldri noe, heller ikke nøkkelen som er bygget for den TOMME tenanten (R05)", () => {
    const emptyTenantKey = VisionSnapshotService.storageKeyFor("", "some-id");
    expect(emptyTenantKey).toMatch(/^snapshots\/[0-9a-f]{16}\/some-id$/); // kontroll: en ekte, velformet nøkkel (prefikset er hash av den tomme strengen)
    expect(snapshotKeyBelongsToTenant(emptyTenantKey, "")).toBe(false);
    expect(snapshotKeyBelongsToTenant(own, "")).toBe(false);
    expect(snapshotKeyBelongsToTenant(own, A)).toBe(true); // kontroll: sjekken er ikke bare «alltid nei»
  });

  it("et prefiks som ligger et annet sted enn først i nøkkelen gir aldri eierskap, uansett hva som står foran (R03; `includes` i stedet for `startsWith` er en ekvivalent mutant, se runbooken)", () => {
    for (const lead of ["x/", "x", "/", "snapshots/", "a/b/", `snapshots/${"0".repeat(16)}/`, `${own}/`]) {
      expect(snapshotKeyBelongsToTenant(`${lead}${own}`, A), lead).toBe(false);
    }
    expect(snapshotKeyBelongsToTenant(`${own}/${own}`, A)).toBe(false); // begynner riktig, men resten er ikke ett segment
    expect(snapshotKeyBelongsToTenant(own, A)).toBe(true);
  });
});
