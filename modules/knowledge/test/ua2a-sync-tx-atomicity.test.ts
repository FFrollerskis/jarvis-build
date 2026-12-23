import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import type { KnowledgeIncrementalResult, KnowledgeIncrementalState, KnowledgeListOptions, KnowledgeListResult, KnowledgeRecord, KnowledgeSource } from "../src/source.ts";
import { KnowledgeSyncService } from "../src/sync.ts";
import { PgKnowledgeSyncStateStore } from "../src/sync-state.ts";

/**
 * WP-UA2a (fiksrunde 1): «tilstanden committes i SAMME transaksjon som dokumentene» er pakkens kjerneinvariant: markøren og målepunktet flytter seg hvis og bare hvis postene er lagret.
 * Krasjtesten i `ua2a-sync-state.test.ts` lar lageret KASTE fra `commit()`, og beviser derfor ikke at tjenesten sender dokument-transaksjonens klient videre til hver av de tre tilstands-commitene.
 * Her lar vi i stedet selve dokument-transaksjonen feile på COMMIT (etter at ALLE setninger, tilstandens også, er kjørt) mens lageret bruker en vanlig, separat pool. En tilstands-commit uten transaksjonens klient
 * kjører på en annen tilkobling og står igjen som en egen, ferdig committet transaksjon: da finnes tilstandsraden etter feilen, og testene under feiler.
 * De tre kallene: målepunktet (`listing_watermark`), delta-markøren (`listing_cursor`) og sjekkpunktet (`ingest_checkpoint`). Hvert kall har sin egen test, så en regresjon peker på riktig kall.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

const T = "tenant-ua2a-atomic";
const identity: IdentityContext = { person_id: "person-ua2a-atomic", tenant_id: T, memory_space_id: "personal", session_id: "sess-ua2a-atomic", device_id: "dev-ua2a-atomic", channel: "api", auth_strength: "active" };
const embedding = new LocalHashEmbedding();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-atomic-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_atomic LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_atomic");
  await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','Atomic','person')`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_atomic", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** En kilde med to dokumenter og en versjonsmarkør (ingen delta). */
function plainSource(instance: string): KnowledgeSource {
  return {
    source_type: "filesystem",
    source_instance_id: instance,
    async list(_options: KnowledgeListOptions = {}): Promise<KnowledgeListResult> {
      const records: KnowledgeRecord[] = ["a", "b"].map((id) => ({
        source_type: "filesystem", source_instance_id: instance, external_id: id, canonical_uri: `test://${instance}/${id}`, title: id, content: `innhold ${id}`, content_type: "text/plain",
        content_hash: sha(`innhold ${id}`), modified_at: null, metadata: {}, source_version: "V1"
      }));
      return { records, skipped: [] };
    }
  };
}

/** Den samme kilden med inkrementell listing: svarer `full` med en startmarkør, så tjenesten også committer `listing_cursor`. */
function deltaSource(instance: string): KnowledgeSource {
  const base = plainSource(instance);
  return {
    ...base,
    async listIncremental(_state: KnowledgeIncrementalState): Promise<KnowledgeIncrementalResult> {
      const full = await base.list();
      return { ...full, mode: "full", next_cursor: "cursor-start-1" };
    }
  };
}

/**
 * En pool der dokument-transaksjonen (den som tok advisory-låsen) feiler på selve COMMIT. Lese-transaksjonen FØR listingen tar ikke låsen og er upåvirket. Setningen sendes aldri til databasen,
 * så `withMemoryTransaction` får en avvist COMMIT og ruller tilbake (akkurat som ved en nettverks- eller serverfeil midt i commit).
 * Klienten pakkes inn i en proxy (den ekte tilkoblingen endres aldri): poolen gjenbruker tilkoblinger, og en endret tilkobling ville fortsatt feilet COMMIT for en senere, vanlig kjøring.
 */
function failingCommitPool(base: pg.Pool): pg.Pool {
  const wrapClient = (client: pg.PoolClient): pg.PoolClient => {
    let tookLock = false;
    return new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return (...args: unknown[]): unknown => {
            const first = args[0];
            const text = typeof first === "string" ? first : (first as { text?: string } | undefined)?.text ?? "";
            if (text === "BEGIN") tookLock = false;
            if (text.includes("pg_try_advisory_xact_lock")) tookLock = true;
            if (text === "COMMIT" && tookLock) return Promise.reject(new Error("simulert COMMIT-feil"));
            return (target.query as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "connect") return async (): Promise<pg.PoolClient> => wrapClient(await target.connect());
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
}

async function footprint(instance: string): Promise<{ docs: number; state: string[] }> {
  const docs = await adminPool.query("SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2", [T, instance]);
  const state = await adminPool.query("SELECT state_kind FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2 ORDER BY state_kind", [T, instance]);
  return { docs: (docs.rows[0] as { n: number }).n, state: state.rows.map((row: { state_kind: string }) => row.state_kind) };
}

const checkpointState = () => ({ store: new PgKnowledgeSyncStateStore(appPool), checkpoint: { key: "email-ingest", cursor: "v1:abcdefghijklmnop:1" } });

describe("tilstanden committes i dokument-transaksjonen: feiler COMMIT, står ingen tilstandsrad igjen", () => {
  it("kontroll: uten feil lagres dokumentene og alle tre tilstandsradene (målepunkt, delta-markør, sjekkpunkt)", async () => {
    const instance = "atomic-control";
    const report = await new KnowledgeSyncService(appPool, embedding).sync(identity, "personal", deltaSource(instance), { sync_state: checkpointState() });
    expect(report.created).toBe(2);
    expect(await footprint(instance)).toEqual({ docs: 2, state: ["ingest_checkpoint", "listing_cursor", "listing_watermark"] });
  }, 120_000);

  it("målepunktet (`listing_watermark`) committes i dokument-transaksjonen: feilet COMMIT gir ingen dokumenter og ingen tilstandsrad", async () => {
    const instance = "atomic-watermark";
    const svc = new KnowledgeSyncService(failingCommitPool(appPool), embedding);
    await expect(svc.sync(identity, "personal", plainSource(instance), { sync_state: { store: new PgKnowledgeSyncStateStore(appPool) } })).rejects.toThrow("simulert COMMIT-feil");
    expect(await footprint(instance)).toEqual({ docs: 0, state: [] });
  }, 120_000);

  it("delta-markøren (`listing_cursor`) committes i dokument-transaksjonen: feilet COMMIT gir ingen dokumenter og ingen tilstandsrad", async () => {
    const instance = "atomic-cursor";
    const svc = new KnowledgeSyncService(failingCommitPool(appPool), embedding);
    await expect(svc.sync(identity, "personal", deltaSource(instance), { sync_state: { store: new PgKnowledgeSyncStateStore(appPool) } })).rejects.toThrow("simulert COMMIT-feil");
    expect(await footprint(instance)).toEqual({ docs: 0, state: [] });
  }, 120_000);

  it("sjekkpunktet (`ingest_checkpoint`) committes i dokument-transaksjonen: feilet COMMIT gir ingen dokumenter og ingen tilstandsrad", async () => {
    const instance = "atomic-checkpoint";
    const svc = new KnowledgeSyncService(failingCommitPool(appPool), embedding);
    await expect(svc.sync(identity, "personal", plainSource(instance), { sync_state: checkpointState() })).rejects.toThrow("simulert COMMIT-feil");
    expect(await footprint(instance)).toEqual({ docs: 0, state: [] });
  }, 120_000);

  it("etter en feilet COMMIT gir neste kjøring nøyaktig dokumentene én gang (ingen duplikater), og alle tre tilstandsradene står på generasjon 1 (ingenting lekket fra den feilede kjøringen)", async () => {
    const instance = "atomic-retry";
    const failing = new KnowledgeSyncService(failingCommitPool(appPool), embedding);
    await expect(failing.sync(identity, "personal", deltaSource(instance), { sync_state: checkpointState() })).rejects.toThrow("simulert COMMIT-feil");
    expect(await footprint(instance)).toEqual({ docs: 0, state: [] });

    const retry = await new KnowledgeSyncService(appPool, embedding).sync(identity, "personal", deltaSource(instance), { sync_state: checkpointState() });
    expect(retry).toMatchObject({ created: 2, failed: 0 });
    expect(retry.sync_state).toBeUndefined();
    expect(await footprint(instance)).toEqual({ docs: 2, state: ["ingest_checkpoint", "listing_cursor", "listing_watermark"] });
    const generations = await adminPool.query("SELECT state_kind, generation FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2 ORDER BY state_kind", [T, instance]);
    expect(generations.rows).toEqual([
      { state_kind: "ingest_checkpoint", generation: 1 },
      { state_kind: "listing_cursor", generation: 1 },
      { state_kind: "listing_watermark", generation: 1 }
    ]);
  }, 120_000);
});
