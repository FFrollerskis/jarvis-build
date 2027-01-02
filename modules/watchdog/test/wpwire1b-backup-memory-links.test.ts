import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BackupService } from "@jarvis/watchdog";
import { ConnectionsKit } from "../../core/test/support/connections-db.ts";

/** WP-WIRE1b: minnelenkene (`memory_links`) er med i Tier-1-backupen og kommer tilbake ved restore i en fersk database. Syntetiske data. */
const T = "tenant-a";
const P = "person-w1b-bk";
let src: ConnectionsKit;
let dst: ConnectionsKit;
let dir: string;

const linkRows = async (kit: ConnectionsKit): Promise<unknown[]> => (await kit.db.admin.query("SELECT tenant_id, space, from_item_id, to_item_id, kind, score, created_by, created_at FROM memory_links ORDER BY from_item_id, to_item_id, kind")).rows;

beforeAll(async () => {
  src = await ConnectionsKit.start("w1b-bk-src", [T]);
  dst = await ConnectionsKit.start("w1b-bk-dst", []);
  await src.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Person')", [P]);
  await src.db.admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-w1b-bk', $1, 'personal')", [T]);
  await src.db.admin.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-w1b-bk', $1, 'manual', 'notat', 'trusted')", [T]);
  await src.db.admin.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level) VALUES
       ('mi-w1b-a', $1, 'personal', $2, 'semantic', 'a', 'Syntetisk faktum A', 'src-w1b-bk', now(), now(), 'trusted'),
       ('mi-w1b-b', $1, 'personal', $2, 'semantic', 'b', 'Syntetisk faktum B', 'src-w1b-bk', now(), now(), 'trusted')`,
    [T, P]
  );
  await src.db.admin.query("INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by) VALUES ($1, 'personal', 'mi-w1b-a', 'mi-w1b-b', 'related', 1, 'memory-writer')", [T]);
  dir = await mkdtemp(join(tmpdir(), "w1b-bk-"));
  await new BackupService(src.db.admin).backup(dir);
}, 300_000);
afterAll(async () => {
  await Promise.all([src?.stop(), dst?.stop()]);
}, 180_000);

describe("Tier-1 restore: minnelenker", () => {
  it("lenkene skrives til sikkerhetskopien og er rad for rad like etter restore", async () => {
    expect((await readFile(join(dir, "memory_links.ndjson"), "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
    await new BackupService(src.db.admin).restore(dir, dst.db.admin, { erasureLedger: { kind: "none" } });
    const restored = await linkRows(dst);
    expect(restored).toHaveLength(1);
    expect(restored).toEqual(await linkRows(src));
  });
});
