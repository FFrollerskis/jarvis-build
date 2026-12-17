import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { GoogleDriveKnowledgeSource, driveSourceVersion } from "../src/drive-source.ts";
import { EmailAttachmentKnowledgeSource, attachmentSourceVersion } from "../src/email-attachment-source.ts";
import { DEFAULT_RACY_WINDOW_MS, FilesystemKnowledgeSource, fsSourceVersion } from "../src/filesystem-source.ts";
import type { ImageInput, OcrProvider, VisionDescriptionProvider } from "../src/ocr-provider.ts";
import { ObsidianVaultKnowledgeSource } from "../src/obsidian-source.ts";
import { KnowledgeSyncService, type SyncReport } from "../src/sync.ts";
import { PgKnowledgeSyncStateStore, type KnowledgeSyncStateOptions } from "../src/sync-state.ts";
import type { KnowledgeSource, KnowledgeUnchangedRecord } from "../src/source.ts";

/**
 * WP-UA2a pkt 4 (kildesiden): hver kilde beregner en endringsmarkør (`source_version`) og besvarer «uendret» UTEN innholdslesing når synk-tjenesten gir den lagrede markøren (`known`).
 * Alt kjøres gjennom den EKTE `KnowledgeSyncService` med synk-tilstanden PÅ mot ekte embedded Postgres (runtime-rollen: NOSUPERUSER, NOBYPASSRLS); kun transporten/filsystemet er falskt og telles.
 * Akseptanse: andre synk av en uendret kilde gir 0 innholdslesinger (talt), en endret post nøyaktig én, en slettet post tombstones som før.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

const T = "tenant-ua2a-src";
const identity: IdentityContext = { person_id: "person-ua2a-src", tenant_id: T, memory_space_id: "personal", session_id: "sess-ua2a-src", device_id: "dev-ua2a-src", channel: "api", auth_strength: "active" };

class CountingEmbedding extends LocalHashEmbedding {
  calls = 0;
  override async embed(text: string): Promise<number[]> {
    this.calls += 1;
    return super.embed(text);
  }
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-src-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_src LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_src");
  await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','Src','person')`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_src", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

let counter = 0;
const uniq = (prefix: string): string => `${prefix}-${(counter += 1)}`;

const stateOn = (hours?: number): KnowledgeSyncStateOptions => ({ store: new PgKnowledgeSyncStateStore(appPool), ...(hours !== undefined ? { full_resync_hours: hours } : {}) });

async function run(source: KnowledgeSource, embedding: LocalHashEmbedding, options: { space?: MemorySpace; hours?: number; now?: Date } = {}): Promise<SyncReport> {
  const service = new KnowledgeSyncService(appPool, embedding);
  return service.sync({ ...identity, memory_space_id: options.space ?? "personal" }, options.space ?? "personal", source, { sync_state: stateOn(options.hours), ...(options.now !== undefined ? { now: options.now } : {}) });
}

interface DocRow {
  external_id: string;
  title: string;
  content: string;
  deleted: boolean;
  source_version: string | null;
  metadata: Record<string, JsonValue>;
  version: number;
}
async function docs(sourceType: string, instance: string, space: MemorySpace = "personal"): Promise<DocRow[]> {
  const result = await adminPool.query(
    "SELECT external_id, title, content, deleted, source_version, metadata, version FROM knowledge_documents WHERE source_type = $1 AND source_instance_id = $2 AND memory_space_id = $3 ORDER BY external_id",
    [sourceType, instance, space]
  );
  return result.rows as DocRow[];
}

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Google Drive                                                                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
const DOC = "application/vnd.google-apps.document";
const SHEET = "application/vnd.google-apps.spreadsheet";

interface FakeFile {
  id: string;
  name: string;
  mime: string;
  modified: string | null;
  size?: string | null;
  content: string;
}
interface DriveCounts {
  list_files: number;
  read_document: number;
  reads: string[];
}

/** En Drive-fake som gir fil-listing og innhold fra en foranderlig tabell, og teller hvert `list_files`- og `read_document`-kall. `failRead` lar en lesing feile med en gitt årsak. */
function driveFixture(files: FakeFile[], failRead: (id: string) => string | undefined = () => undefined): { gateway: ToolGateway; counts: DriveCounts } {
  const counts: DriveCounts = { list_files: 0, read_document: 0, reads: [] };
  const gateway = {
    execute: async (request: { tool_id: string; action: string; parameters: Record<string, JsonValue> }) => {
      if (request.tool_id !== "drive") return { ok: false as const, reason: "unexpected_tool" };
      if (request.action === "list_files") {
        counts.list_files += 1;
        return { ok: true as const, data: { files: files.map((f) => ({ id: f.id, name: f.name, mime_type: f.mime, modified_at: f.modified, size_bytes: f.size ?? null })), next_page_token: null } as JsonValue };
      }
      if (request.action === "read_document") {
        const id = String(request.parameters["document_id"]);
        counts.read_document += 1;
        counts.reads.push(id);
        const failure = failRead(id);
        if (failure !== undefined) return { ok: false as const, reason: failure };
        const file = files.find((f) => f.id === id);
        if (file === undefined) return { ok: false as const, reason: `tool_failed:drive_not_found_${id}` };
        return { ok: true as const, data: { content: file.content, content_type: String(request.parameters["mime_type"]) } as JsonValue };
      }
      return { ok: false as const, reason: "unexpected_action" };
    }
  } as unknown as ToolGateway;
  return { gateway, counts };
}

const whole = { kind: "whole_drive" } as const;
const driveSource = (gateway: ToolGateway, instance: string, options: ConstructorParameters<typeof GoogleDriveKnowledgeSource>[4] = {}): GoogleDriveKnowledgeSource =>
  new GoogleDriveKnowledgeSource(gateway, identity, whole, instance, options);

describe("Drive: versjonsgenvei (pkt 4)", () => {
  it("markøren er en versjonert JSON-tuppel av modifiedTime, størrelse, MIME og innstilling - og mangler uten modifiedTime", () => {
    expect(driveSourceVersion({ modified_at: "2026-12-01T10:00:00.000Z", size_bytes: "12", mime_type: "text/plain" })).toBe('drive-v1:["2026-12-01T10:00:00.000Z","12","text/plain",""]');
    expect(driveSourceVersion({ modified_at: "2026-12-01T10:00:00.000Z", size_bytes: null, mime_type: DOC })).toBe(`drive-v1:["2026-12-01T10:00:00.000Z",null,"${DOC}",""]`);
    expect(driveSourceVersion({ modified_at: "2026-12-01T10:00:00.000Z", size_bytes: null, mime_type: SHEET }, "sheet_first_rows:3")).toBe(`drive-v1:["2026-12-01T10:00:00.000Z",null,"${SHEET}","sheet_first_rows:3"]`);
    expect(driveSourceVersion({ modified_at: null, size_bytes: "12", mime_type: "text/plain" })).toBeUndefined();
    expect(driveSourceVersion({ modified_at: "", size_bytes: "12", mime_type: "text/plain" })).toBeUndefined();
    // Feltene kan ikke gli over i hverandre: to ulike (tid, størrelse)-par gir aldri samme markør.
    expect(driveSourceVersion({ modified_at: "a", size_bytes: "b|c", mime_type: "d" })).not.toBe(driveSourceVersion({ modified_at: "a|b", size_bytes: "c", mime_type: "d" }));
  });

  it("andre synk av en uendret mappe: 0 read_document og 0 embeddings (talt); endret fil = nøyaktig én lesing; slettet fil tombstones som før", async () => {
    const instance = uniq("drive-flow");
    const files: FakeFile[] = [
      { id: "a", name: "A.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "10", content: "innhold a" },
      { id: "b", name: "B", mime: DOC, modified: "2026-12-01T11:00:00.000Z", content: "innhold b" },
      { id: "c", name: "C.md", mime: "text/markdown", modified: "2026-12-01T12:00:00.000Z", size: "30", content: "innhold c" }
    ];
    const { gateway, counts } = driveFixture(files);
    const embedding = new CountingEmbedding();

    const first = await run(driveSource(gateway, instance), embedding);
    expect(first).toMatchObject({ scanned: 3, created: 3, unchanged: 0, tombstoned: 0, failed: 0, full_read: true });
    expect(counts.read_document).toBe(3);
    const embedsAfterFirst = embedding.calls;
    expect(embedsAfterFirst).toBeGreaterThan(0);
    const stored = await docs("google_drive", instance);
    expect(stored.map((d) => [d.external_id, d.source_version])).toEqual([
      ["a", 'drive-v1:["2026-12-01T10:00:00.000Z","10","text/plain",""]'],
      ["b", `drive-v1:["2026-12-01T11:00:00.000Z",null,"${DOC}",""]`],
      ["c", 'drive-v1:["2026-12-01T12:00:00.000Z","30","text/markdown",""]']
    ]);

    // Andre synk: ingenting er endret -> listingen gjøres (for å se nye/slettede), men ingen innholdslesing og ingen embedding.
    const listBefore = counts.list_files;
    const second = await run(driveSource(gateway, instance), embedding);
    expect(second).toMatchObject({ scanned: 3, created: 0, updated: 0, unchanged: 3, unchanged_by_version: 3, tombstoned: 0, failed: 0, skipped: 0 });
    expect(second.full_read).toBeUndefined();
    expect(second.version_mismatch).toBeUndefined();
    expect(counts.read_document).toBe(3); // uendret telling
    expect(counts.list_files).toBe(listBefore + 1);
    expect(embedding.calls).toBe(embedsAfterFirst);

    // Én fil endres (ny modifiedTime og innhold): nøyaktig én lesing, de to andre er fortsatt «uendret».
    const fileB = files[1];
    if (fileB === undefined) throw new Error("test setup");
    fileB.modified = "2026-12-02T09:00:00.000Z";
    fileB.content = "nytt innhold b";
    const third = await run(driveSource(gateway, instance), embedding);
    expect(third).toMatchObject({ scanned: 3, created: 0, updated: 1, unchanged: 2, unchanged_by_version: 2, tombstoned: 0, failed: 0 });
    expect(counts.reads).toEqual(["a", "b", "c", "b"]);
    expect(embedding.calls).toBeGreaterThan(embedsAfterFirst);
    const afterThird = await docs("google_drive", instance);
    expect(afterThird.find((d) => d.external_id === "b")).toMatchObject({ content: "nytt innhold b", deleted: false, source_version: `drive-v1:["2026-12-02T09:00:00.000Z",null,"${DOC}",""]` });
    expect(afterThird.find((d) => d.external_id === "a")).toMatchObject({ content: "innhold a", version: 1 });

    // En fil forsvinner fra listingen (slettet/papirkurv): tombstone som før, uten lesing av de andre.
    files.splice(2, 1);
    const readsBeforeFourth = counts.read_document;
    const fourth = await run(driveSource(gateway, instance), embedding);
    expect(fourth).toMatchObject({ scanned: 2, unchanged: 2, unchanged_by_version: 2, tombstoned: 1, failed: 0 });
    expect(counts.read_document).toBe(readsBeforeFourth);
    expect((await docs("google_drive", instance)).filter((d) => d.deleted).map((d) => d.external_id)).toEqual(["c"]);
  }, 60_000);

  it("endret størrelse (samme modifiedTime) og endret MIME gir ny lesing; en fil uten modifiedTime får ingen markør og leses hver gang", async () => {
    const instance = uniq("drive-markers");
    const files: FakeFile[] = [
      { id: "sz", name: "sz.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "10", content: "ti" },
      { id: "nomod", name: "nomod.txt", mime: "text/plain", modified: null, size: "5", content: "uten tid" },
      { id: "mime", name: "mime", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "7", content: "tekst" }
    ];
    const { gateway, counts } = driveFixture(files);
    const embedding = new CountingEmbedding();
    await run(driveSource(gateway, instance), embedding);
    expect((await docs("google_drive", instance)).map((d) => [d.external_id, d.source_version === null])).toEqual([["mime", false], ["nomod", true], ["sz", false]]);
    expect(counts.reads).toEqual(["sz", "nomod", "mime"]);

    // Ingen endring: kun den uten markør leses.
    counts.reads.length = 0;
    const second = await run(driveSource(gateway, instance), embedding);
    expect(counts.reads).toEqual(["nomod"]);
    expect(second).toMatchObject({ unchanged: 3, unchanged_by_version: 2, created: 0, updated: 0 });

    // Størrelsen endres, tidspunktet står (en tidsstempel-regresjon ville ellers skjule endringen).
    const sz = files[0];
    const mime = files[2];
    if (sz === undefined || mime === undefined) throw new Error("test setup");
    sz.size = "11";
    sz.content = "elleve";
    mime.mime = "text/markdown";
    mime.content = "# tekst";
    counts.reads.length = 0;
    const third = await run(driveSource(gateway, instance), embedding);
    expect(counts.reads.sort()).toEqual(["mime", "nomod", "sz"]);
    expect(third).toMatchObject({ updated: 2, unchanged: 1 });
    expect((await docs("google_drive", instance)).find((d) => d.external_id === "sz")?.content).toBe("elleve");
  }, 60_000);

  it("omdøpt fil med samme markør: tittelen oppdateres via «uendret»-svaret uten lesing, og versjonen (knowledge_documents.version) står", async () => {
    const instance = uniq("drive-rename");
    const files: FakeFile[] = [{ id: "r", name: "gammelt.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "3", content: "abc" }];
    const { gateway, counts } = driveFixture(files);
    const embedding = new CountingEmbedding();
    await run(driveSource(gateway, instance), embedding);
    const file = files[0];
    if (file === undefined) throw new Error("test setup");
    file.name = "nytt.txt";
    const report = await run(driveSource(gateway, instance), embedding);
    expect(report).toMatchObject({ unchanged: 1, unchanged_by_version: 1, updated: 0 });
    expect(counts.read_document).toBe(1);
    expect(await docs("google_drive", instance)).toMatchObject([{ title: "nytt.txt", content: "abc", version: 1 }]);
  }, 60_000);

  it("en endret fil som ikke kan leses (forbigående feil): hoppet over og beskyttet mot tombstone, den gamle markøren står, og neste runde leser nøyaktig den", async () => {
    const instance = uniq("drive-read-fail");
    const files: FakeFile[] = [
      { id: "ok", name: "ok.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "2", content: "ok" },
      { id: "flaky", name: "flaky.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "5", content: "gammel" }
    ];
    let failing = false;
    const { gateway, counts } = driveFixture(files, (id) => (failing && id === "flaky" ? "rate_limited" : undefined));
    const embedding = new CountingEmbedding();
    await run(driveSource(gateway, instance), embedding);
    const flaky = files[1];
    if (flaky === undefined) throw new Error("test setup");
    flaky.modified = "2026-12-02T10:00:00.000Z";
    flaky.size = "9";
    flaky.content = "ny versjon";
    failing = true;
    counts.reads.length = 0;
    const second = await run(driveSource(gateway, instance), embedding);
    expect(second).toMatchObject({ skipped: 1, tombstoned: 0, unchanged: 1, unchanged_by_version: 1, updated: 0, failed: 0 });
    expect(counts.reads).toEqual(["flaky"]);
    const afterFail = await docs("google_drive", instance);
    expect(afterFail.find((d) => d.external_id === "flaky")).toMatchObject({ deleted: false, content: "gammel", source_version: 'drive-v1:["2026-12-01T10:00:00.000Z","5","text/plain",""]' });

    failing = false;
    counts.reads.length = 0;
    const third = await run(driveSource(gateway, instance), embedding);
    expect(counts.reads).toEqual(["flaky"]);
    expect(third).toMatchObject({ updated: 1, unchanged: 1, unchanged_by_version: 1, skipped: 0 });
    expect((await docs("google_drive", instance)).find((d) => d.external_id === "flaky")).toMatchObject({ content: "ny versjon", source_version: 'drive-v1:["2026-12-02T10:00:00.000Z","9","text/plain",""]' });
  }, 60_000);

  it("AUTH-feil på en endret fil = total svikt: ingen tombstone, tilstanden står, og neste runde leser kun den endrede filen", async () => {
    const instance = uniq("drive-auth");
    const files: FakeFile[] = [
      { id: "one", name: "one.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "3", content: "one" },
      { id: "two", name: "two.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "3", content: "two" }
    ];
    let revoked = false;
    const { gateway, counts } = driveFixture(files, () => (revoked ? "tool_failed:drive_auth_error_401" : undefined));
    const embedding = new CountingEmbedding();
    await run(driveSource(gateway, instance), embedding);
    const two = files[1];
    if (two === undefined) throw new Error("test setup");
    two.modified = "2026-12-03T10:00:00.000Z";
    two.size = "4";
    two.content = "tvo!";
    revoked = true;
    const failed = await run(driveSource(gateway, instance), embedding);
    expect(failed).toMatchObject({ failed: 1, tombstoned: 0, error_class: "AUTH" });
    expect((await docs("google_drive", instance)).every((d) => !d.deleted)).toBe(true);
    revoked = false;
    counts.reads.length = 0;
    const recovered = await run(driveSource(gateway, instance), embedding);
    expect(counts.reads).toEqual(["two"]);
    expect(recovered).toMatchObject({ updated: 1, unchanged: 1, unchanged_by_version: 1, failed: 0 });
  }, 60_000);

  it("tvungen full lesing: etter fullsynk-intervallet leses alt innhold igjen (provider-markør er en snarvei, ikke sannhet)", async () => {
    const instance = uniq("drive-forced-full");
    const files: FakeFile[] = [
      { id: "x", name: "x.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "1", content: "x" },
      { id: "y", name: "y.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "1", content: "y" }
    ];
    const { gateway, counts } = driveFixture(files);
    const embedding = new CountingEmbedding();
    await run(driveSource(gateway, instance), embedding);
    expect(counts.read_document).toBe(2);
    await run(driveSource(gateway, instance), embedding);
    expect(counts.read_document).toBe(2); // innenfor intervallet: ingen lesing
    const later = await run(driveSource(gateway, instance), embedding, { now: new Date(Date.now() + 8 * 24 * 3600 * 1000) });
    expect(counts.read_document).toBe(4); // forfalt: alt leses
    expect(later).toMatchObject({ full_read: true, unchanged: 2, created: 0 });
    expect(later.unchanged_by_version).toBeUndefined();
  }, 60_000);

  it("regneark (første ark): radtaket er en del av markøren, og metadata utledet av innholdet (rows/truncated) beholdes når svaret er «uendret»", async () => {
    const instance = uniq("drive-sheet");
    const csv = "Post,Beløp\nLønn,100\nHusleie,9000\nStrøm,800\nMat,3000\n";
    const files: FakeFile[] = [{ id: "sh", name: "Budsjett", mime: SHEET, modified: "2026-12-01T10:00:00.000Z", content: csv }];
    const { gateway, counts } = driveFixture(files);
    const embedding = new CountingEmbedding();

    await run(driveSource(gateway, instance, { max_sheet_rows: 3 }), embedding);
    const first = (await docs("google_drive", instance))[0];
    expect(first?.source_version).toBe(`drive-v1:["2026-12-01T10:00:00.000Z",null,"${SHEET}","sheet_first_rows:3"]`);
    expect(first?.metadata).toMatchObject({ kind: "sheet", sheet_scope: "first_sheet", rows: 3, truncated: true });
    expect(first?.content).toBe("Post,Beløp\nLønn,100\nHusleie,9000");

    const second = await run(driveSource(gateway, instance, { max_sheet_rows: 3 }), embedding);
    expect(second).toMatchObject({ unchanged: 1, unchanged_by_version: 1 });
    expect(counts.read_document).toBe(1);
    const afterSecond = (await docs("google_drive", instance))[0];
    expect(afterSecond?.metadata).toMatchObject({ kind: "sheet", sheet_scope: "first_sheet", rows: 3, truncated: true, drive_file_id: "sh", mime_type: SHEET });
    expect(afterSecond?.content).toBe("Post,Beløp\nLønn,100\nHusleie,9000");

    // Endret radtak = annet lagret innhold: leses på nytt selv om filen er uendret.
    const third = await run(driveSource(gateway, instance, { max_sheet_rows: 4 }), embedding);
    expect(counts.read_document).toBe(2);
    expect(third).toMatchObject({ updated: 1, unchanged: 0 });
    expect((await docs("google_drive", instance))[0]).toMatchObject({ content: "Post,Beløp\nLønn,100\nHusleie,9000\nStrøm,800", metadata: { rows: 4, truncated: true } });
  }, 60_000);

  it("`sheets: all` (ett dokument per ark) har ingen versjonsgenvei i denne runden: arkene leses hver gang og lagres uten markør (DEFERRED)", async () => {
    const instance = uniq("drive-sheets-all");
    const calls: string[] = [];
    const gateway = {
      execute: async (request: { tool_id: string; action: string; parameters: Record<string, JsonValue> }) => {
        calls.push(`${request.tool_id}.${request.action}`);
        if (request.tool_id === "drive" && request.action === "list_files") {
          return { ok: true as const, data: { files: [{ id: "wb", name: "Arbeidsbok", mime_type: SHEET, modified_at: "2026-12-01T10:00:00.000Z", size_bytes: null }], next_page_token: null } as JsonValue };
        }
        if (request.tool_id === "google_sheets" && request.action === "list_sheets") return { ok: true as const, data: [{ title: "Ark1", sheet_id: 0 }] as JsonValue };
        if (request.tool_id === "google_sheets" && request.action === "read_range") return { ok: true as const, data: [["Navn", "Verdi"], ["a", 1]] as JsonValue };
        return { ok: false as const, reason: "unexpected" };
      }
    } as unknown as ToolGateway;
    const embedding = new CountingEmbedding();
    const options = { sheets: "all" as const };
    const first = await run(driveSource(gateway, instance, options), embedding);
    expect(first).toMatchObject({ created: 1 });
    const second = await run(driveSource(gateway, instance, options), embedding);
    expect(second).toMatchObject({ unchanged: 1, created: 0 });
    expect(second.unchanged_by_version).toBeUndefined();
    expect(calls.filter((c) => c === "google_sheets.read_range")).toHaveLength(2);
    const stored = await docs("google_drive", instance);
    expect(stored.map((d) => [d.external_id, d.source_version])).toEqual([["wb#0", null]]);
  }, 60_000);

  it("uten `known` (tilstanden av, eller full lesing) leser kilden alt og setter markøren på postene; ingen «uendret»-svar", async () => {
    const files: FakeFile[] = [{ id: "p", name: "p.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "1", content: "p" }];
    const { gateway, counts } = driveFixture(files);
    const source = driveSource(gateway, uniq("drive-no-known"));
    const withoutOptions = await source.list();
    const withEmptyKnown = await source.list({ known: new Map() });
    for (const result of [withoutOptions, withEmptyKnown]) {
      expect(result.unchanged).toBeUndefined();
      expect(result.records).toHaveLength(1);
      expect(result.records[0]?.source_version).toBe('drive-v1:["2026-12-01T10:00:00.000Z","1","text/plain",""]');
    }
    expect(counts.read_document).toBe(2);
    // En lagret markør som ikke er byte-lik gir lesing, ikke «uendret».
    const differing = await source.list({ known: new Map([["p", 'drive-v1:["2026-11-30T10:00:00.000Z","1","text/plain",""]']]) });
    expect(differing.unchanged).toBeUndefined();
    expect(counts.read_document).toBe(3);
  });
});

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Filsystem og Obsidian                                                                                                                                                      */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/** Sekunder siden epoch (nov. 2023): langt utenfor «racy»-vinduet, og gir et forutsigbart mtime i millisekunder. */
const OLD = 1_700_000_000;
const OLD_MS = OLD * 1000;
/** mtime i markøren er ISO-tekst (et 13-sifret tall ville vært et kortnummer-kandidat for hemmelighetsskanneren). */
const isoOf = (ms: number): string => new Date(ms).toISOString();
const OLD_ISO = isoOf(OLD_MS);

async function put(root: string, rel: string, text: string, mtimeSeconds: number = OLD): Promise<string> {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  await utimes(path, mtimeSeconds, mtimeSeconds);
  return path;
}

/** Pakker en kilde slik at hvert `list()`-kall logges: hvor mange poster som ble LEST (records) og hvor mange som ble besvart «uendret», og om kilden fikk `known`. */
function spied(source: KnowledgeSource): { source: KnowledgeSource; lists: Array<{ records: number; unchanged: number; known: number | undefined }> } {
  const lists: Array<{ records: number; unchanged: number; known: number | undefined }> = [];
  const wrapped: KnowledgeSource = {
    source_type: source.source_type,
    source_instance_id: source.source_instance_id,
    list: async (options) => {
      const result = await source.list(options);
      lists.push({ records: result.records.length, unchanged: result.unchanged?.length ?? 0, known: options?.known?.size });
      return result;
    }
  };
  return { source: wrapped, lists };
}

describe("fsSourceVersion: markøren og «racy»-regelen", () => {
  const fixed = new Date(OLD_MS);
  it("størrelse + mtime i millisekunder med versjonsprefiks; for ny, fremtidig eller ugyldig mtime gir ingen markør", () => {
    expect(fsSourceVersion({ size: 5, mtime: fixed }, OLD_MS + 60_000, 5_000)).toBe("fs-v1:5:2023-11-14T22:13:20.000Z");
    expect(fsSourceVersion({ size: 0, mtime: fixed }, OLD_MS + 60_000, 5_000)).toBe("fs-v1:0:2023-11-14T22:13:20.000Z");
    // Akkurat på vindusgrensen er filen gammel nok; ett millisekund inni vinduet er den ikke.
    expect(fsSourceVersion({ size: 5, mtime: fixed }, OLD_MS + 5_000, 5_000)).toBe(`fs-v1:5:${OLD_ISO}`);
    expect(fsSourceVersion({ size: 5, mtime: fixed }, OLD_MS + 4_999, 5_000)).toBeUndefined();
    // Vindu 0: kun en mtime i fremtiden nektes markør.
    expect(fsSourceVersion({ size: 5, mtime: fixed }, OLD_MS, 0)).toBe(`fs-v1:5:${OLD_ISO}`);
    // Millisekunder er med i markøren, og ingen markør inneholder en lang tallrekke (kortnummer-kandidat for hemmelighetsskanneren).
    expect(fsSourceVersion({ size: 5, mtime: new Date(OLD_MS + 7) }, OLD_MS + 60_000, 5_000)).toBe("fs-v1:5:2023-11-14T22:13:20.007Z");
    expect(fsSourceVersion({ size: 5, mtime: fixed }, OLD_MS - 1, 0)).toBeUndefined();
    expect(fsSourceVersion({ size: 5, mtime: new Date(Number.NaN) }, OLD_MS + 60_000, 5_000)).toBeUndefined();
    expect(fsSourceVersion({ size: Number.NaN, mtime: fixed }, OLD_MS + 60_000, 5_000)).toBeUndefined();
    expect(DEFAULT_RACY_WINDOW_MS).toBe(5_000);
  });
});

describe("Filsystem: versjonsgenvei (pkt 4)", () => {
  it("andre synk av en uendret katalog: ingen post leses, ingen embedding; en endret fil leses (kun den); en slettet fil tombstones som før", async () => {
    const root = await mkdtemp(join(tmpdir(), "jarvis-ua2a-fs-"));
    const instance = uniq("fs-flow");
    await put(root, "a.md", "alpha");
    await put(root, "sub/b.txt", "bravo");
    await put(root, "c.json", '{"c":1}');
    const embedding = new CountingEmbedding();
    const probe = spied(new FilesystemKnowledgeSource(root, instance));

    const first = await run(probe.source, embedding);
    expect(first).toMatchObject({ scanned: 3, created: 3, tombstoned: 0, failed: 0, full_read: true });
    expect(probe.lists).toEqual([{ records: 3, unchanged: 0, known: undefined }]);
    expect((await docs("filesystem", instance)).map((d) => [d.external_id, d.source_version])).toEqual([
      ["a.md", `fs-v1:5:${OLD_ISO}`],
      ["c.json", `fs-v1:7:${OLD_ISO}`],
      ["sub/b.txt", `fs-v1:5:${OLD_ISO}`]
    ]);
    const embedsAfterFirst = embedding.calls;

    const second = await run(probe.source, embedding);
    expect(second).toMatchObject({ scanned: 3, created: 0, updated: 0, unchanged: 3, unchanged_by_version: 3, tombstoned: 0, failed: 0 });
    expect(second.full_read).toBeUndefined();
    expect(probe.lists[1]).toEqual({ records: 0, unchanged: 3, known: 3 });
    expect(embedding.calls).toBe(embedsAfterFirst);

    // Én fil endres (nytt innhold, ny størrelse og ny mtime): kun den leses.
    await put(root, "sub/b.txt", "bravo er endret", OLD + 100);
    const third = await run(probe.source, embedding);
    expect(third).toMatchObject({ scanned: 3, updated: 1, unchanged: 2, unchanged_by_version: 2, created: 0, tombstoned: 0 });
    expect(probe.lists[2]).toEqual({ records: 1, unchanged: 2, known: 3 });
    const afterThird = await docs("filesystem", instance);
    expect(afterThird.find((d) => d.external_id === "sub/b.txt")).toMatchObject({ content: "bravo er endret", source_version: `fs-v1:15:${isoOf((OLD + 100) * 1000)}` });
    expect(afterThird.find((d) => d.external_id === "a.md")).toMatchObject({ content: "alpha", version: 1 });

    // En fil slettes: borte fra vandringen = tombstone som før, uten å lese de andre.
    await rm(join(root, "c.json"));
    const fourth = await run(probe.source, embedding);
    expect(fourth).toMatchObject({ scanned: 2, unchanged: 2, unchanged_by_version: 2, tombstoned: 1 });
    expect(probe.lists[3]).toEqual({ records: 0, unchanged: 2, known: 3 });
    expect((await docs("filesystem", instance)).filter((d) => d.deleted).map((d) => d.external_id)).toEqual(["c.json"]);
  }, 60_000);

  it("en «uendret» fil åpnes aldri (bevis: innhold byttet bak (størrelse, mtime) leses ikke), og den tvungne fulle lesingen fanger det senere", async () => {
    const root = await mkdtemp(join(tmpdir(), "jarvis-ua2a-fs-"));
    const instance = uniq("fs-proof");
    const path = await put(root, "n.md", "alpha");
    const embedding = new CountingEmbedding();
    const probe = spied(new FilesystemKnowledgeSource(root, instance));
    await run(probe.source, embedding);
    // Samme lengde og samme mtime: markøren er byte-lik, så filen skal ikke leses. (Kjent begrensning: et verktøy som setter mtime tilbake er usynlig for markøren.)
    await writeFile(path, "ALPHA");
    await utimes(path, OLD, OLD);
    const second = await run(probe.source, embedding);
    expect(second).toMatchObject({ unchanged: 1, unchanged_by_version: 1, updated: 0 });
    expect(probe.lists[1]?.records).toBe(0);
    expect((await docs("filesystem", instance))[0]?.content).toBe("alpha");
    // Etter fullsynk-intervallet leses alt igjen, og endringen kommer med.
    const later = await run(probe.source, embedding, { now: new Date(Date.now() + 8 * 24 * 3600 * 1000) });
    expect(later).toMatchObject({ full_read: true, updated: 1 });
    expect(probe.lists[2]).toEqual({ records: 1, unchanged: 0, known: undefined });
    expect((await docs("filesystem", instance))[0]?.content).toBe("ALPHA");
  }, 60_000);

  it("samme størrelse men ny mtime gir ny lesing, og en tom fil (størrelse 0) får en markør som en annen", async () => {
    const root = await mkdtemp(join(tmpdir(), "jarvis-ua2a-fs-"));
    const instance = uniq("fs-mtime");
    await put(root, "s.txt", "abc");
    await put(root, "tom.txt", "x");
    const embedding = new CountingEmbedding();
    const probe = spied(new FilesystemKnowledgeSource(root, instance));
    await run(probe.source, embedding);
    await put(root, "s.txt", "xyz", OLD + 5);
    const second = await run(probe.source, embedding);
    expect(second).toMatchObject({ updated: 1, unchanged: 1, unchanged_by_version: 1 });
    expect(probe.lists[1]).toEqual({ records: 1, unchanged: 1, known: 2 });
    expect((await docs("filesystem", instance)).find((d) => d.external_id === "s.txt")).toMatchObject({ content: "xyz", source_version: `fs-v1:3:${isoOf((OLD + 5) * 1000)}` });
  }, 60_000);

  it("«racy»: en fil endret for et øyeblikk siden får ingen markør og leses hver gang til den har vært uendret en stund; vindu 0 gir markør", async () => {
    const root = await mkdtemp(join(tmpdir(), "jarvis-ua2a-fs-"));
    const instance = uniq("fs-racy");
    const justNow = Math.floor(Date.now() / 1000) - 1; // ett sekund siden: innenfor standardvinduet på 5 sekunder
    await put(root, "ny.md", "fersk", justNow);
    const embedding = new CountingEmbedding();
    const probe = spied(new FilesystemKnowledgeSource(root, instance));
    await run(probe.source, embedding);
    expect((await docs("filesystem", instance))[0]?.source_version).toBeNull();
    const second = await run(probe.source, embedding);
    expect(second).toMatchObject({ unchanged: 1 });
    expect(second.unchanged_by_version).toBeUndefined();
    expect(probe.lists[1]).toEqual({ records: 1, unchanged: 0, known: undefined });

    const strict = spied(new FilesystemKnowledgeSource(root, uniq("fs-racy-0"), { racy_window_ms: 0 }));
    await run(strict.source, embedding);
    expect((await docs("filesystem", strict.source.source_instance_id))[0]?.source_version).toBe(`fs-v1:5:${isoOf(justNow * 1000)}`);
  }, 60_000);

  it("kilden gir «uendret»-svar uten identitet og med egen tittel/URI/metadata, kun for filer hvis markør er byte-lik; vandringens sikkerhetsregler gjelder som før", async () => {
    const root = await mkdtemp(join(tmpdir(), "jarvis-ua2a-fs-"));
    await put(root, "dok/a.md", "alpha");
    await put(root, "dok/b.md", "bravo!");
    const source = new FilesystemKnowledgeSource(root, "fs-shape");
    const answers = await source.list({ known: new Map([["dok/a.md", `fs-v1:5:${OLD_ISO}`], ["dok/b.md", `fs-v1:6:${isoOf(OLD_MS + 1)}`], ["finnes-ikke.md", "x"]]) });
    expect(answers.records.map((r) => r.external_id)).toEqual(["dok/b.md"]); // b har en annen mtime enn den lagrede
    expect(answers.unchanged).toEqual([
      { external_id: "dok/a.md", canonical_uri: join(await realpath(root), "dok", "a.md"), title: "dok/a.md", content_type: "text/markdown", modified_at: new Date(OLD_MS).toISOString(), metadata: { extension: ".md", size_bytes: 5 }, source_version: `fs-v1:5:${OLD_ISO}` }
    ]);
    expect(answers.records[0]?.source_version).toBe(`fs-v1:6:${OLD_ISO}`);
    // En liste uten `known` leser alt og har ingen svar.
    const plain = await source.list();
    expect(plain.unchanged).toBeUndefined();
    expect(plain.records.map((r) => r.external_id).sort()).toEqual(["dok/a.md", "dok/b.md"]);
  });
});

describe("Obsidian: versjonsgenvei og vault-regler (pkt 4)", () => {
  const NOTE = "---\ntags: [a, b]\nstatus: draft\n---\nSe [[Annet notat]] og [[Tredje]].";

  it("«uendret» fil beholder frontmatter og wiki-lenker (utledet av innholdet kilden ikke leste); endret innhold gir nye; kilde-typen er obsidian", async () => {
    const vault = await mkdtemp(join(tmpdir(), "jarvis-ua2a-obs-"));
    const instance = uniq("obsidian-flow");
    await put(vault, "Note.md", NOTE);
    await put(vault, "mappe/Annet.md", "Bare tekst.");
    const embedding = new CountingEmbedding();
    const probe = spied(new ObsidianVaultKnowledgeSource(vault, instance));
    const first = await run(probe.source, embedding);
    expect(first).toMatchObject({ created: 2, full_read: true });
    const stored = await docs("obsidian", instance);
    expect(stored.find((d) => d.external_id === "Note.md")?.metadata).toMatchObject({ extension: ".md", frontmatter: { tags: ["a", "b"], status: "draft" }, wiki_links: ["Annet notat", "Tredje"] });
    expect(stored.map((d) => [d.external_id, d.source_version])).toEqual([["Note.md", `fs-v1:${Buffer.byteLength(NOTE)}:${OLD_ISO}`], ["mappe/Annet.md", `fs-v1:11:${OLD_ISO}`]]);

    const second = await run(probe.source, embedding);
    expect(second).toMatchObject({ unchanged: 2, unchanged_by_version: 2, updated: 0 });
    expect(probe.lists[1]).toEqual({ records: 0, unchanged: 2, known: 2 });
    const afterSecond = await docs("obsidian", instance);
    expect(afterSecond.find((d) => d.external_id === "Note.md")?.metadata).toMatchObject({ extension: ".md", size_bytes: Buffer.byteLength(NOTE), frontmatter: { tags: ["a", "b"], status: "draft" }, wiki_links: ["Annet notat", "Tredje"] });

    const changed = "---\nstatus: ferdig\n---\nNå [[Fjerde]].";
    await put(vault, "Note.md", changed, OLD + 60);
    const third = await run(probe.source, embedding);
    expect(third).toMatchObject({ updated: 1, unchanged: 1, unchanged_by_version: 1 });
    expect((await docs("obsidian", instance)).find((d) => d.external_id === "Note.md")?.metadata).toMatchObject({ frontmatter: { status: "ferdig" }, wiki_links: ["Fjerde"] });
  }, 60_000);

  it("`.obsidian/` og skjulte filer indekseres aldri (heller ikke som «uendret»-svar), og en vault uten endringer leses ikke på nytt", async () => {
    const vault = await mkdtemp(join(tmpdir(), "jarvis-ua2a-obs-"));
    await put(vault, "Note.md", "tekst");
    await put(vault, ".obsidian/workspace.md", "intern konfig");
    const source = new ObsidianVaultKnowledgeSource(vault, "obsidian-hidden");
    const result = await source.list({ known: new Map([["Note.md", `fs-v1:5:${OLD_ISO}`], [".obsidian/workspace.md", `fs-v1:13:${OLD_ISO}`]]) });
    expect(result.records).toEqual([]);
    expect(result.unchanged?.map((a) => a.external_id)).toEqual(["Note.md"]);
  });

  it("vaulten filtrerer `.obsidian/`-svar også selv om den indre filkilden skulle gi dem (forsvar i flere lag, OB01); en fil som bare har et lignende navn beholdes", async () => {
    const vault = await mkdtemp(join(tmpdir(), "jarvis-ua2a-obs-inner-"));
    try {
      const source = new ObsidianVaultKnowledgeSource(vault, "obsidian-inner");
      const answerFor = (id: string): KnowledgeUnchangedRecord => ({ external_id: id, canonical_uri: `test://${id}`, title: id, content_type: "text/markdown", modified_at: null, metadata: {}, source_version: `fs-v1:1:${OLD_ISO}` });
      const inner: KnowledgeSource = {
        source_type: "filesystem", source_instance_id: "obsidian-inner",
        list: async () => ({ records: [], skipped: [], unchanged: [answerFor(".obsidian"), answerFor(".obsidian/app.json"), answerFor("Note.md"), answerFor(".obsidian-lignende.md")] })
      };
      (source as unknown as { inner: KnowledgeSource }).inner = inner;
      const result = await source.list();
      expect(result.unchanged?.map((a) => a.external_id)).toEqual(["Note.md", ".obsidian-lignende.md"]);
    } finally {
      await rm(vault, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* E-postvedlegg                                                                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
interface FakeAttachment {
  attachment_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  /** Base64 som `read_attachment` leverer. */
  base64: string;
}
interface FakeMessage {
  id: string;
  body_text: string;
  attachments: FakeAttachment[];
  at?: string;
}
interface EmailCounts {
  list_messages: number;
  read_attachment: number;
  reads: string[];
}

/** En e-postfake: `list_messages` fra en foranderlig liste, `read_attachment` fra vedleggstabellen (telles). `failRead` får en lesing til å feile. */
function emailFixture(messages: FakeMessage[], failRead: (messageId: string, attachmentId: string) => string | undefined = () => undefined): { gateway: ToolGateway; counts: EmailCounts } {
  const counts: EmailCounts = { list_messages: 0, read_attachment: 0, reads: [] };
  const gateway = {
    execute: async (request: { tool_id: string; action: string; parameters: Record<string, JsonValue> }) => {
      if (request.tool_id !== "email") return { ok: false as const, reason: "unexpected_tool" };
      if (request.action === "list_messages") {
        counts.list_messages += 1;
        return {
          ok: true as const,
          data: {
            messages: messages.map((m) => ({
              id: m.id, thread: `thr-${m.id}`, from: "avsender@example.org", subject: `Emne ${m.id}`, at: m.at ?? "2026-12-01T10:00:00Z", body_text: m.body_text, account: "test",
              attachments: m.attachments.map((a) => ({ attachment_id: a.attachment_id, filename: a.filename, mime_type: a.mime_type, size_bytes: a.size_bytes }))
            }))
          } as JsonValue
        };
      }
      if (request.action === "read_attachment") {
        const messageId = String(request.parameters["message_id"]);
        const attachmentId = String(request.parameters["attachment_id"]);
        counts.read_attachment += 1;
        counts.reads.push(`${messageId}:${attachmentId}`);
        const failure = failRead(messageId, attachmentId);
        if (failure !== undefined) return { ok: false as const, reason: failure };
        const found = messages.find((m) => m.id === messageId)?.attachments.find((a) => a.attachment_id === attachmentId);
        if (found === undefined) return { ok: false as const, reason: "tool_failed:gmail_not_found" };
        return { ok: true as const, data: { content_base64: found.base64, size_bytes: found.size_bytes } as JsonValue };
      }
      return { ok: false as const, reason: "unexpected_action" };
    }
  } as unknown as ToolGateway;
  return { gateway, counts };
}

class FakeOcr implements OcrProvider, VisionDescriptionProvider {
  transcribeCalls = 0;
  describeCalls = 0;
  constructor(
    private readonly transcribe: (image: ImageInput) => string = () => "",
    private readonly describe: (image: ImageInput) => string = () => ""
  ) {}
  async transcribeText(image: ImageInput): Promise<string> {
    this.transcribeCalls += 1;
    return this.transcribe(image);
  }
  async describeImage(image: ImageInput): Promise<string> {
    this.describeCalls += 1;
    return this.describe(image);
  }
}

/** En minimal, gyldig PDF: en streng per side = innhold med native tekst (minst 40 tegn for å regnes som native), `null` = tom side (skannet). */
function pdfBase64(pages: Array<string | null>): string {
  const fontNumber = 3 + pages.length * 2;
  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
    `2 0 obj\n<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>\nendobj`
  ];
  pages.forEach((text, i) => {
    const pageNumber = 3 + i * 2;
    const stream = text === null ? "" : `BT /F1 14 Tf 10 50 Td (${text}) Tj ET`;
    objects.push(`${pageNumber} 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 ${fontNumber} 0 R >> >> /MediaBox [0 0 300 100] /Contents ${pageNumber + 1} 0 R >>\nendobj`);
    objects.push(`${pageNumber + 1} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj`);
  });
  objects.push(`${fontNumber} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj`);
  return Buffer.from(`%PDF-1.4\n${objects.join("\n")}\nxref\n0 ${fontNumber + 1}\n0000000000 65535 f\ntrailer\n<< /Size ${fontNumber + 1} /Root 1 0 R >>\nstartxref\n0\n%%EOF`).toString("base64");
}
const PAGE_ONE = "Side en har nok native tekst til aa passere terskelen";
const PAGE_TWO = "Side to har ogsaa nok native tekst til aa passere terskelen";
const b64 = (text: string): string => Buffer.from(text).toString("base64");

const emailSource = (gateway: ToolGateway, ocr: FakeOcr, instance: string): EmailAttachmentKnowledgeSource => new EmailAttachmentKnowledgeSource(gateway, identity, ocr, instance);

describe("attachmentSourceVersion: markøren for et helt vedlegg", () => {
  it("versjonert JSON-tuppel av vedleggs-id, størrelse og antall dokumenter; id-en kan ikke gli over i andre felt", () => {
    expect(attachmentSourceVersion({ attachment_id: "a1", size_bytes: 20 }, 1)).toBe('att-v1:["a1",20,1]');
    expect(attachmentSourceVersion({ attachment_id: "a1", size_bytes: 20 }, 3)).toBe('att-v1:["a1",20,3]');
    expect(attachmentSourceVersion({ attachment_id: 'a1",20,"', size_bytes: 20 }, 1)).not.toBe(attachmentSourceVersion({ attachment_id: "a1", size_bytes: 20 }, 1));
  });
});

describe("E-postvedlegg: versjonsgenvei (pkt 4)", () => {
  it("andre synk: 0 nedlastinger og 0 OCR-kall (talt) for vedlegg som allerede er lagret; meldingsteksten leses alltid; en slettet melding-vedlegg tombstones", async () => {
    const instance = uniq("email-flow");
    const messages: FakeMessage[] = [
      {
        id: "m1", body_text: "Hei, se vedlagt.",
        attachments: [
          { attachment_id: "t1", filename: "notat.txt", mime_type: "text/plain", size_bytes: 19, base64: b64("innholdet i notatet") },
          { attachment_id: "i1", filename: "skjerm.png", mime_type: "image/png", size_bytes: 500, base64: b64("fake-bilde") },
          { attachment_id: "p1", filename: "faktura.pdf", mime_type: "application/pdf", size_bytes: 900, base64: pdfBase64([PAGE_ONE]) }
        ]
      }
    ];
    const { gateway, counts } = emailFixture(messages);
    const ocr = new FakeOcr(() => "Fakturanummer 123");
    const embedding = new CountingEmbedding();

    const first = await run(emailSource(gateway, ocr, instance), embedding);
    expect(first).toMatchObject({ scanned: 4, created: 4, tombstoned: 0, failed: 0, full_read: true });
    expect(counts.read_attachment).toBe(3);
    expect(ocr.transcribeCalls).toBe(1);
    const stored = await docs("email_attachment", instance);
    expect(stored.map((d) => [d.external_id, d.source_version])).toEqual([
      ["att:m1:i1", 'att-v1:["i1",500,1]'],
      ["att:m1:p1:page:1", 'att-v1:["p1",900,1]'],
      ["att:m1:t1", 'att-v1:["t1",19,1]'],
      ["msg:m1", null]
    ]);
    const embedsAfterFirst = embedding.calls;

    const second = await run(emailSource(gateway, ocr, instance), embedding);
    expect(second).toMatchObject({ scanned: 4, created: 0, updated: 0, unchanged: 4, unchanged_by_version: 3, tombstoned: 0, failed: 0 });
    expect(counts.read_attachment).toBe(3); // ingen ny nedlasting
    expect(ocr.transcribeCalls).toBe(1); // ingen ny OCR
    expect(embedding.calls).toBe(embedsAfterFirst);
    expect(counts.list_messages).toBe(2);
    // Det som er utledet av innholdet (extraction_method) beholdes fra det lagrede dokumentet.
    const afterSecond = await docs("email_attachment", instance);
    expect(afterSecond.find((d) => d.external_id === "att:m1:i1")?.metadata).toMatchObject({ kind: "email_attachment", extraction_method: "ocr", filename: "skjerm.png", message_id: "m1" });
    expect(afterSecond.find((d) => d.external_id === "att:m1:p1:page:1")?.metadata).toMatchObject({ kind: "email_attachment_page", extraction_method: "native", page: 1 });
    expect(afterSecond.find((d) => d.external_id === "att:m1:t1")?.metadata).toMatchObject({ extraction_method: "native" });
    expect(afterSecond.find((d) => d.external_id === "att:m1:p1:page:1")).toMatchObject({ title: "faktura.pdf (side 1)" });

    // Meldingsteksten endres: kun den leses på nytt (den ligger i listingen), vedleggene er fortsatt «uendret».
    const message = messages[0];
    if (message === undefined) throw new Error("test setup");
    message.body_text = "Hei, se vedlagt (rettet).";
    const third = await run(emailSource(gateway, ocr, instance), embedding);
    expect(third).toMatchObject({ updated: 1, unchanged: 3, unchanged_by_version: 3 });
    expect(counts.read_attachment).toBe(3);

    // Ett vedlegg fjernes fra meldingen: tombstone (meldingen er listet), de andre vedleggene uberørt og fortsatt uten nedlasting.
    message.attachments.splice(0, 1);
    const fourth = await run(emailSource(gateway, ocr, instance), embedding);
    expect(fourth).toMatchObject({ tombstoned: 1, unchanged_by_version: 2 });
    expect(counts.read_attachment).toBe(3);
    expect((await docs("email_attachment", instance)).filter((d) => d.deleted).map((d) => d.external_id)).toEqual(["att:m1:t1"]);
  }, 90_000);

  it("HELE sidesettet må finnes: mangler én side (tombstonet) utvinnes hele vedlegget på nytt og siden gjenopprettes; en slettet rad gjenskapes", async () => {
    const instance = uniq("email-whole-set");
    const messages: FakeMessage[] = [
      { id: "m2", body_text: "", attachments: [{ attachment_id: "pp", filename: "to-sider.pdf", mime_type: "application/pdf", size_bytes: 1200, base64: pdfBase64([PAGE_ONE, PAGE_TWO]) }] }
    ];
    const { gateway, counts } = emailFixture(messages);
    const ocr = new FakeOcr();
    const embedding = new CountingEmbedding();
    const first = await run(emailSource(gateway, ocr, instance), embedding);
    expect(first).toMatchObject({ created: 2 });
    expect((await docs("email_attachment", instance)).map((d) => [d.external_id, d.source_version])).toEqual([
      ["att:m2:pp:page:1", 'att-v1:["pp",1200,2]'],
      ["att:m2:pp:page:2", 'att-v1:["pp",1200,2]']
    ]);
    const second = await run(emailSource(gateway, ocr, instance), embedding);
    expect(second).toMatchObject({ unchanged: 2, unchanged_by_version: 2 });
    expect(counts.read_attachment).toBe(1);

    // Side 2 tombstones utenfra (f.eks. en tidligere synk, eller en manuell tombstone): `known` har kun side 1, og mengden stemmer ikke med markørens antall.
    await adminPool.query("UPDATE knowledge_documents SET deleted = true, deleted_at = now() WHERE source_type = 'email_attachment' AND source_instance_id = $1 AND external_id = 'att:m2:pp:page:2'", [instance]);
    const third = await run(emailSource(gateway, ocr, instance), embedding);
    expect(counts.read_attachment).toBe(2); // hele vedlegget utvunnet på nytt
    expect(third).toMatchObject({ reactivated: 1, unchanged: 1 });
    expect(third.unchanged_by_version).toBeUndefined();
    expect((await docs("email_attachment", instance)).every((d) => !d.deleted)).toBe(true);

    // Raden for side 1 er borte (erasure-lignende hard sletting): igjen er settet ufullstendig.
    await adminPool.query(
      "DELETE FROM knowledge_embeddings WHERE knowledge_document_id IN (SELECT knowledge_document_id FROM knowledge_documents WHERE source_type = 'email_attachment' AND source_instance_id = $1 AND external_id = 'att:m2:pp:page:1')",
      [instance]
    );
    await adminPool.query("DELETE FROM knowledge_documents WHERE source_type = 'email_attachment' AND source_instance_id = $1 AND external_id = 'att:m2:pp:page:1'", [instance]);
    const fourth = await run(emailSource(gateway, ocr, instance), embedding);
    expect(counts.read_attachment).toBe(3);
    expect(fourth).toMatchObject({ created: 1, unchanged: 1 });
    const fifth = await run(emailSource(gateway, ocr, instance), embedding);
    expect(counts.read_attachment).toBe(3);
    expect(fifth).toMatchObject({ unchanged: 2, unchanged_by_version: 2 });
  }, 90_000);

  it("en deterministisk tom side (OCR og vision finner ingenting) regnes som ren utvinning: siden OCR-es ikke på nytt, resten er «uendret»", async () => {
    const instance = uniq("email-blank");
    const messages: FakeMessage[] = [
      { id: "m3", body_text: "", attachments: [{ attachment_id: "bp", filename: "halvtom.pdf", mime_type: "application/pdf", size_bytes: 1000, base64: pdfBase64([PAGE_ONE, null]) }] }
    ];
    const { gateway, counts } = emailFixture(messages);
    const ocr = new FakeOcr(() => "", () => "");
    const embedding = new CountingEmbedding();
    const first = await run(emailSource(gateway, ocr, instance), embedding);
    expect(first).toMatchObject({ created: 1, skipped: 1, failed: 0 });
    expect(ocr.transcribeCalls).toBe(1);
    expect((await docs("email_attachment", instance)).map((d) => [d.external_id, d.source_version])).toEqual([["att:m3:bp:page:1", 'att-v1:["bp",1000,1]']]);
    const second = await run(emailSource(gateway, ocr, instance), embedding);
    expect(second).toMatchObject({ unchanged: 1, unchanged_by_version: 1, skipped: 0 });
    expect(counts.read_attachment).toBe(1);
    expect(ocr.transcribeCalls).toBe(1); // den tomme siden ble ikke OCR-et igjen
  }, 90_000);

  it("en side som FEILET (OCR-feil) gir ingen markør: vedlegget utvinnes på nytt neste runde, og ender med full markør når feilen er borte", async () => {
    const instance = uniq("email-failed-page");
    const messages: FakeMessage[] = [
      { id: "m4", body_text: "", attachments: [{ attachment_id: "fp", filename: "skannet.pdf", mime_type: "application/pdf", size_bytes: 1100, base64: pdfBase64([PAGE_ONE, null]) }] }
    ];
    const { gateway, counts } = emailFixture(messages);
    let broken = true;
    const ocr = new FakeOcr(() => {
      if (broken) throw new Error("ocr_midlertidig_feil");
      return "Transkribert side to";
    });
    const embedding = new CountingEmbedding();
    const first = await run(emailSource(gateway, ocr, instance), embedding);
    expect(first).toMatchObject({ created: 1, skipped: 1 });
    expect((await docs("email_attachment", instance))[0]?.source_version).toBeNull(); // siden som feilet gjør utvinningen uren: ingen markør
    const second = await run(emailSource(gateway, ocr, instance), embedding);
    expect(counts.read_attachment).toBe(2);
    expect(second.unchanged_by_version).toBeUndefined();

    broken = false;
    const third = await run(emailSource(gateway, ocr, instance), embedding);
    expect(counts.read_attachment).toBe(3);
    expect(third).toMatchObject({ created: 1, unchanged: 1 });
    expect((await docs("email_attachment", instance)).map((d) => [d.external_id, d.source_version])).toEqual([
      ["att:m4:fp:page:1", 'att-v1:["fp",1100,2]'],
      ["att:m4:fp:page:2", 'att-v1:["fp",1100,2]']
    ]);
    const fourth = await run(emailSource(gateway, ocr, instance), embedding);
    expect(counts.read_attachment).toBe(3);
    expect(fourth).toMatchObject({ unchanged: 2, unchanged_by_version: 2 });
  }, 90_000);

  it("endret størrelse (ny markør) gir ny utvinning; en lesefeil på et ikke-lagret vedlegg skipper kun det vedlegget", async () => {
    const instance = uniq("email-size");
    const messages: FakeMessage[] = [
      {
        id: "m5", body_text: "",
        attachments: [
          { attachment_id: "s1", filename: "a.txt", mime_type: "text/plain", size_bytes: 3, base64: b64("abc") },
          { attachment_id: "s2", filename: "b.txt", mime_type: "text/plain", size_bytes: 3, base64: b64("def") }
        ]
      }
    ];
    let failing = false;
    const { gateway, counts } = emailFixture(messages, (_m, attachmentId) => (failing && attachmentId === "s2" ? "rate_limited" : undefined));
    const ocr = new FakeOcr();
    const embedding = new CountingEmbedding();
    await run(emailSource(gateway, ocr, instance), embedding);
    const first = messages[0]?.attachments[0];
    if (first === undefined) throw new Error("test setup");
    first.size_bytes = 4;
    first.base64 = b64("abcd");
    failing = true;
    counts.reads.length = 0;
    const second = await run(emailSource(gateway, ocr, instance), embedding);
    expect(counts.reads).toEqual(["m5:s1"]); // s1 har ny markør og leses; s2 er uendret og leses ikke
    expect(second).toMatchObject({ updated: 1, unchanged: 1, unchanged_by_version: 1 });
    expect((await docs("email_attachment", instance)).find((d) => d.external_id === "att:m5:s1")).toMatchObject({ content: "abcd", source_version: 'att-v1:["s1",4,1]' });
  }, 90_000);

  it("kilden gir riktige «uendret»-svar: tittel/URI/innholdstype/metadata fra listingen, markøren fra lagringen; en uforenlig lagret form gir full utvinning", async () => {
    const messages: FakeMessage[] = [
      {
        id: "m6", body_text: "", at: "2026-12-02T08:00:00Z",
        attachments: [
          { attachment_id: "x1", filename: "../../etc/rapport.txt", mime_type: "text/csv", size_bytes: 7, base64: b64("a,b\n1,2") },
          { attachment_id: "x2", filename: "skann.pdf", mime_type: "application/pdf", size_bytes: 50, base64: pdfBase64([PAGE_ONE, PAGE_TWO]) }
        ]
      }
    ];
    const { gateway, counts } = emailFixture(messages);
    const source = emailSource(gateway, new FakeOcr(), "email-shape");
    const known = new Map([
      ["att:m6:x1", 'att-v1:["x1",7,1]'],
      ["att:m6:x2:page:1", 'att-v1:["x2",50,2]'],
      ["att:m6:x2:page:2", 'att-v1:["x2",50,2]'],
      ["msg:m6", "ignorert-fordi-det-ikke-er-et-vedlegg"]
    ]);
    const result = await source.list({ known });
    expect(counts.read_attachment).toBe(0);
    expect(result.records).toEqual([]);
    const sanitized = result.unchanged?.find((a) => a.external_id === "att:m6:x1");
    expect(sanitized).toMatchObject({
      canonical_uri: "https://mail.google.com/mail/u/0/#all/m6", content_type: "text/csv", modified_at: "2026-12-02T08:00:00Z", source_version: 'att-v1:["x1",7,1]',
      metadata: { kind: "email_attachment", message_id: "m6", thread_id: "thr-m6", from: "avsender@example.org", mime_type: "text/csv" }
    });
    expect(sanitized?.title).not.toContain("/");
    const page2 = result.unchanged?.find((a) => a.external_id === "att:m6:x2:page:2");
    expect(page2).toMatchObject({ title: "skann.pdf (side 2)", content_type: "text/plain", metadata: { kind: "email_attachment_page", page: 2, mime_type: "application/pdf" }, source_version: 'att-v1:["x2",50,2]' });
    expect(result.unchanged).toHaveLength(3);

    // Uforenlige lagrede former: antall stemmer ikke, en annen markør, et sidetall på et tekstvedlegg, ingen sidetall på en PDF -> alt utvinnes på nytt.
    for (const bad of [
      new Map([["att:m6:x2:page:1", 'att-v1:["x2",50,2]']]), // kun side 1 av 2
      new Map([["att:m6:x2:page:1", 'att-v1:["x2",50,2]'], ["att:m6:x2:page:2", 'att-v1:["x2",51,2]']]), // en annen størrelse
      new Map([["att:m6:x1:page:1", 'att-v1:["x1",7,1]']]), // sidedokument for et tekstvedlegg
      new Map([["att:m6:x2", 'att-v1:["x2",50,1]']]), // ett dokument uten sidetall for en PDF
      new Map([["att:m6:x1", 'att-v1:["x1",8,1]']]) // annen størrelse enn listingen sier
    ]) {
      const attempt = await source.list({ known: bad });
      const touched = bad.keys().next().value as string;
      expect(attempt.unchanged?.some((a) => a.external_id === touched) ?? false).toBe(false);
    }
    expect(counts.read_attachment).toBeGreaterThan(0);
  }, 60_000);

  it("uten `known` leses alt og vedleggene får markør; `known` uten vedleggsnøkler (f.eks. kun msg:) gir ingen svar", async () => {
    const messages: FakeMessage[] = [{ id: "m7", body_text: "tekst", attachments: [{ attachment_id: "y1", filename: "a.txt", mime_type: "text/plain", size_bytes: 1, base64: b64("a") }] }];
    const { gateway, counts } = emailFixture(messages);
    const source = emailSource(gateway, new FakeOcr(), "email-nokey");
    const plain = await source.list();
    expect(plain.unchanged).toBeUndefined();
    expect(plain.records.map((r) => [r.external_id, r.source_version])).toEqual([["msg:m7", undefined], ["att:m7:y1", 'att-v1:["y1",1,1]']]);
    const onlyMessages = await source.list({ known: new Map([["msg:m7", "x"]]) });
    expect(onlyMessages.unchanged).toBeUndefined();
    expect(counts.read_attachment).toBe(2);
  });

  it("et vedlegg med en ustøttet filtype svares aldri «uendret», selv om lagrede dokumenter bærer riktig markør (filtypen kan ha endret seg, EA05)", async () => {
    const messages: FakeMessage[] = [{ id: "m8", body_text: "tekst", attachments: [{ attachment_id: "z1", filename: "arkiv.zip", mime_type: "application/zip", size_bytes: 40, base64: b64("pakket") }] }];
    const { gateway } = emailFixture(messages);
    const source = emailSource(gateway, new FakeOcr(), "email-unsupported");
    const result = await source.list({ known: new Map([["att:m8:z1", 'att-v1:["z1",40,1]']]) });
    expect(result.unchanged).toBeUndefined();
    expect(result.records.map((r) => r.external_id)).toEqual(["msg:m8"]);
    expect(result.skipped.some((s) => s.reason === "UNSUPPORTED_CONTENT")).toBe(true);
  });
});
