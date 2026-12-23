import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import {
  KnowledgeEntityIndexer,
  KnowledgeRetriever,
  KnowledgeSourceRegistry,
  KnowledgeSyncRunner,
  knowledgeSyncStateFromEnv,
  parseFilesystemRoots,
  parseKnowledgeSources,
  verifyFilesystemRoot,
  type SyncReport
} from "@jarvis/knowledge";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";

/**
 * WP-UA2a, flyt (BUILDER_COMMON §7): `JARVIS_KNOWLEDGE_SYNC_STATE=on` gjennom den EKTE komposisjonen workeren bruker for kunnskapskoblingen: samme parsere (`parseFilesystemRoots`, `parseKnowledgeSources`), samme register og `KnowledgeSyncRunner`
 * med samme `preflight` og entitetsindekserer, og samme fabrikk (`knowledgeSyncStateFromEnv`) som `worker-main.ts` kaller. `worker-main.ts` kan ikke importeres i en test (den starter workeren), så koblingen på selve filen er låst av tekstvaktene i `apps/api/test`.
 * Falsk er kun den ytre grensen (filsystemet er ekte, embedding-leverandøren er lokal). Kjeden går mot ekte embedded Postgres som runtime-rollen (NOSUPERUSER, NOBYPASSRLS, FORCE RLS), ekte filer med ekte mtime, ekte `KnowledgeRetriever` og ekte `ErasureService`:
 * full -> uendret -> endret -> avbrudd (krasj før commit) -> gjenopptak -> erasure av ett dokument -> erasure av hele kilden. Sletting skal fjerne tilstanden og neste synk skal ikke gjenopplive slettet innhold.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let base: string;
let root: string;
let erasure: ErasureService;
let retriever: KnowledgeRetriever;

const T = "tenant-ua2a-flow";
const OLD = 1_700_000_000;
const OWNER = "person-ua2a-owner";
const sysIdentity: IdentityContext = { person_id: OWNER, tenant_id: T, memory_space_id: "personal", session_id: "sess-ua2a-flow", device_id: "dev-ua2a-flow", channel: "api", auth_strength: "active" };

class CountingEmbedding extends LocalHashEmbedding {
  calls = 0;
  override async embed(text: string): Promise<number[]> {
    this.calls += 1;
    return super.embed(text);
  }
}
const embedding = new CountingEmbedding();

/** En pool der den N-te skrivende COMMIT feiler: krasj mellom skriving og commit. */
function failingCommitPool(real: pg.Pool, failOnWriteCommit: number): pg.Pool {
  let writeCommits = 0;
  const wrapClient = (client: pg.PoolClient): pg.PoolClient => {
    let wrote = false;
    return new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return (...args: unknown[]) => {
            const text = String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string }).text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
            if (text === "begin") wrote = false;
            if (text.startsWith("insert into knowledge_documents") || text.startsWith("update knowledge_documents")) wrote = true;
            if (text === "commit" && wrote) {
              writeCommits += 1;
              if (writeCommits === failOnWriteCommit) return Promise.reject(new Error("simulated_crash_before_commit"));
            }
            return (target.query as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
  };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "connect") return async () => wrapClient(await target.connect());
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
}

/** Workerens kunnskapskobling (se `apps/api/src/worker-main.ts`), bygget av samme deler fra de samme miljøvariablene. */
function compose(pool: pg.Pool, env: Record<string, string>): { runner: KnowledgeSyncRunner; logs: Array<Record<string, unknown>>; clock: { now: Date } } {
  const fsRoots = parseFilesystemRoots(env["JARVIS_KNOWLEDGE_FS_ROOTS"]);
  const sources = parseKnowledgeSources(env["JARVIS_KNOWLEDGE_SOURCES"], {
    tenant_id: T, fs_roots: fsRoots, google_account: "konto@example.org", github_repo: "eier/repo", github_unlocked: false, reserved: [{ memory_space: "personal", id: "email:inbox" }]
  });
  const registry = new KnowledgeSourceRegistry(sources.map((source) => source.config));
  const logs: Array<Record<string, unknown>> = [];
  const clock = { now: new Date() };
  // Nøyaktig som worker-main: lageret kommer fra fabrikken (`undefined` når flagget er AV) og gis til løperen kun når det finnes.
  const syncState = knowledgeSyncStateFromEnv(env, pool);
  const runner = new KnowledgeSyncRunner({
    pool, embeddings: embedding, sources,
    identityFor: (source) => ({ ...sysIdentity, memory_space_id: source.memory_space }),
    buildSource: (source, identity) => registry.build(source.config.tenant_id, source.memory_space, source.id, { identity }),
    preflight: async (source) => (source.config.source_type === "filesystem" ? verifyFilesystemRoot(source.config.root_path, fsRoots) : null),
    entityIndexer: new KnowledgeEntityIndexer(),
    ...(syncState !== undefined ? { syncState } : {}),
    now: () => clock.now, log: (entry) => logs.push(entry), tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0
  });
  return { runner, logs, clock };
}

/** Miljøet workeren ville fått: flagget er kun med når `on` er sant (AV = ingen nøkkel). */
const envFor = (id: string, dir: string, on: boolean): Record<string, string> => ({
  ...(on ? { JARVIS_KNOWLEDGE_SYNC_STATE: "on" } : {}),
  JARVIS_KNOWLEDGE_FS_ROOTS: base,
  JARVIS_KNOWLEDGE_SOURCES: JSON.stringify([{ id, kind: "filesystem", memory_space: "personal", path: dir, sync_interval_minutes: 240 }])
});

async function putFile(name: string, text: string, mtime: number = OLD, dir: string = root): Promise<void> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, text);
  await utimes(path, mtime, mtime);
}
async function report(outcome: Promise<Awaited<ReturnType<KnowledgeSyncRunner["runNow"]>>>): Promise<SyncReport> {
  const result = await outcome;
  if (result.status !== "synced") throw new Error(`forventet synced, fikk ${result.status}`);
  return result.report;
}
interface DocRow {
  external_id: string;
  deleted: boolean;
  content: string;
  source_version: string | null;
  knowledge_document_id: string;
}
async function docs(instance = "flyt"): Promise<DocRow[]> {
  const { rows } = await adminPool.query("SELECT external_id, deleted, content, source_version, knowledge_document_id FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2 ORDER BY external_id", [T, instance]);
  return rows as DocRow[];
}
const live = async (): Promise<string[]> => (await docs()).filter((d) => !d.deleted).map((d) => d.external_id);
async function stateRows(instance = "flyt"): Promise<string[]> {
  const { rows } = await adminPool.query("SELECT state_kind FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2 ORDER BY state_kind", [T, instance]);
  return rows.map((r: { state_kind: string }) => r.state_kind);
}
async function hits(query: string): Promise<string[]> {
  const found = await retriever.searchHits(sysIdentity, { query, spaces: ["personal"], limit: 10 });
  return found.map((h) => h.title).sort();
}
/** Alle utdragene søket gir, som én tekst. Lokal hash-embedding gir også omtrentlige naboer (ingen terskel som utelukker alt), så «innholdet finnes ikke» måles på utdragene, ikke på at treffslisten er tom. */
async function snippetText(query: string): Promise<string> {
  const found = await retriever.searchHits(sysIdentity, { query, spaces: ["personal"], limit: 10 });
  return found.map((h) => h.snippet).join("\n");
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "jarvis-ua2a-flow-"));
  root = join(base, "notater");
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-flow-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_flow LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_flow");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','F','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-flow-personal','${T}','personal');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_flow", password: "pw2" });
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T] }
  });
  erasure = new ErasureService(appPool, policy, embedding);
  retriever = new KnowledgeRetriever(appPool, embedding);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
  await rm(base, { recursive: true, force: true }).catch(() => undefined);
}, 120_000);

describe("flagg PÅ gjennom workerens kunnskapskobling: full -> uendret -> endret -> avbrudd -> gjenopptak -> erasure", () => {
  let composed: ReturnType<typeof compose>;

  it("1. full: alle tre filene lagres med versjonsmarkør og tilstandsrad, og er søkbare med kildehenvisning", async () => {
    await putFile("alfa.md", "alfa notat om kaffe og bønner");
    await putFile("bravo.md", "bravo notat om te og urter");
    await putFile("charlie.md", "charlie notat om melk og kakao");
    composed = compose(appPool, envFor("flyt", root, true));
    const first = await report(composed.runner.runNow("flyt"));
    expect(first).toMatchObject({ created: 3, failed: 0, full_read: true });
    expect(await stateRows()).toEqual(["listing_watermark"]);
    expect((await docs()).every((d) => d.source_version?.startsWith("fs-v1:") === true)).toBe(true);
    expect(await hits("kaffe")).toContain("alfa.md");
  }, 60_000);

  it("2. uendret: ingen innholdslesing og ingen embedding (versjonsgenvei), søket gir fortsatt treff", async () => {
    const embedsBefore = embedding.calls;
    const second = await report(composed.runner.runNow("flyt"));
    expect(second).toMatchObject({ created: 0, updated: 0, unchanged: 3, unchanged_by_version: 3, tombstoned: 0 });
    expect(second.full_read).toBeUndefined();
    expect(embedding.calls).toBe(embedsBefore);
    expect(await hits("kaffe")).toContain("alfa.md");
  }, 60_000);

  it("3. endret: kun den endrede filen leses og embeddes; nytt innhold er søkbart", async () => {
    await putFile("bravo.md", "bravo notat om te, urter og hvit sjokolade", OLD + 3_600);
    const embedsBefore = embedding.calls;
    const third = await report(composed.runner.runNow("flyt"));
    expect(third).toMatchObject({ updated: 1, unchanged: 2, unchanged_by_version: 2, created: 0, tombstoned: 0 });
    expect(embedding.calls - embedsBefore).toBe(1);
    expect(await hits("sjokolade")).toContain("bravo.md");
  }, 60_000);

  it("4. avbrudd: krasj før commit gir ingen delvis tilstand (hverken dokumenter eller markør flyttes)", async () => {
    await putFile("charlie.md", "charlie notat om melk, kakao og vanilje", OLD + 7_200);
    await putFile("delta.md", "delta notat om sukker", OLD);
    const before = await docs();
    const crashing = compose(failingCommitPool(appPool, 1), envFor("flyt", root, true));
    const crashed = await crashing.runner.runNow("flyt");
    expect(crashed.status).toBe("failed");
    const after = await docs();
    expect(after).toEqual(before);
    expect(after.find((d) => d.external_id === "charlie.md")?.content).toBe("charlie notat om melk og kakao");
    expect(await live()).toEqual(["alfa.md", "bravo.md", "charlie.md"]);
    // Det nye innholdet (som ble lest før krasjen) finnes ikke i søkeindeksen; det gamle er det fortsatt.
    expect(await snippetText("vanilje")).not.toContain("vanilje");
    expect(await snippetText("kakao")).toContain("melk og kakao");
  }, 60_000);

  it("5. gjenopptak: samme endringer kommer igjen uten duplikater, og sluttilstanden er lik en uavbrutt kjøring", async () => {
    const embedsBefore = embedding.calls;
    const resumed = await report(composed.runner.runNow("flyt"));
    expect(resumed).toMatchObject({ created: 1, updated: 1, unchanged: 2, unchanged_by_version: 2, failed: 0, tombstoned: 0 });
    expect(embedding.calls - embedsBefore).toBe(2);
    expect(await live()).toEqual(["alfa.md", "bravo.md", "charlie.md", "delta.md"]);
    expect((await docs()).find((d) => d.external_id === "charlie.md")?.content).toBe("charlie notat om melk, kakao og vanilje");
    expect(await hits("vanilje")).toContain("charlie.md");
    expect(await stateRows()).toEqual(["listing_watermark"]);
  }, 60_000);

  it("6. erasure av ETT dokument: innholdet er borte, og neste synk gjenoppliver det ikke selv om filen ligger på disken (sletteavtrykk)", async () => {
    const target = (await docs()).find((d) => d.external_id === "alfa.md");
    if (target === undefined) throw new Error("test setup");
    const result = await erasure.executeErasure({
      scope: { type: "knowledge_document", tenant_id: T, knowledge_document_id: target.knowledge_document_id }, requestId: `req-${randomUUID()}`, identity: sysIdentity
    });
    expect(result.status).toBe("completed");
    expect(await live()).toEqual(["bravo.md", "charlie.md", "delta.md"]);
    expect(await hits("kaffe")).not.toContain("alfa.md");
    expect(await snippetText("kaffe")).not.toContain("kaffe");
    const next = await report(composed.runner.runNow("flyt"));
    expect(next).toMatchObject({ suppressed: 1, created: 0, failed: 0 });
    expect(await live()).toEqual(["bravo.md", "charlie.md", "delta.md"]);
    expect(await hits("kaffe")).not.toContain("alfa.md");
    expect(await snippetText("kaffe")).not.toContain("kaffe");
  }, 60_000);

  it("7. erasure av HELE kilden: dokumentene OG tilstanden er borte; neste synk bygger tilstanden på nytt (full lesing) uten å gjenopplive noe", async () => {
    expect(await stateRows()).toEqual(["listing_watermark"]);
    const result = await erasure.executeErasure({
      scope: { type: "knowledge_source", tenant_id: T, source_type: "filesystem", source_instance_id: "flyt" }, requestId: `req-${randomUUID()}`, identity: sysIdentity
    });
    expect(result.status).toBe("completed");
    expect(result.record_counts["knowledge_sync_state"]).toBe(1);
    expect(await docs()).toEqual([]);
    expect(await stateRows()).toEqual([]);
    const next = await report(composed.runner.runNow("flyt"));
    expect(next).toMatchObject({ created: 0, suppressed: 4, failed: 0, full_read: true });
    expect(await docs()).toEqual([]);
    expect(await hits("kaffe")).toEqual([]);
    expect(await snippetText("kaffe")).toBe("");
    // Tilstanden er bygget opp på nytt (nytt målepunkt), men uten dokumenter å hoppe over.
    expect(await stateRows()).toEqual(["listing_watermark"]);
  }, 60_000);
});

describe("samme komposisjon med flagget AV (standard): ingen tilstand, ingen versjonsmarkør, ingen nye felt", () => {
  it("full og uendret kjøring gir den gamle rapporten og berører verken tabellen eller kolonnen", async () => {
    const dir = join(base, "notater-av");
    await putFile("a.md", "notat a om epler", OLD, dir);
    await putFile("b.md", "notat b om pærer", OLD, dir);
    const off = compose(appPool, envFor("flyt-av", dir, false));
    expect(await report(off.runner.runNow("flyt-av"))).toEqual({ scanned: 2, created: 2, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0 });
    expect(await report(off.runner.runNow("flyt-av"))).toEqual({ scanned: 2, created: 0, updated: 0, unchanged: 2, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0 });
    expect((await docs("flyt-av")).map((d) => d.source_version)).toEqual([null, null]);
    expect(await stateRows("flyt-av")).toEqual([]);
    expect(JSON.stringify(off.logs)).not.toMatch(/unchanged_by_version|full_read|sync_state|listing_mode/);
  }, 60_000);
});
