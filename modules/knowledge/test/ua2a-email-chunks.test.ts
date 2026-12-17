import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JsonValue, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import { CapabilityRegistry, MemoryTraceSink, ModelGateway, PROFILES_WITH_LOCAL_VISION, type CompleteInput } from "@jarvis/model-gateway";
import type { ModelProviderAdapter, ModelRequest, ModelResult } from "@jarvis/provider-adapters";
import type { ClaimedTask, JobContext } from "@jarvis/tasks";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { EmailAttachmentKnowledgeSource } from "../src/email-attachment-source.ts";
import { emailIngestHandler, type EmailIngestHandlerOptions } from "../src/email-ingest-handler.ts";
import type { VisionCompleter } from "../src/ocr-provider.ts";
import { KnowledgeSourceRegistry, type KnowledgeSourceConfig } from "../src/registry.ts";
import { PgKnowledgeSyncStateStore, findState, type KnowledgeSyncStateOptions } from "../src/sync-state.ts";

/**
 * WP-UA2a pkt 6: e-postinntak i deler med sjekkpunkt i samme transaksjon som dokumentene, og OCR-sensitivitet etter det faktiske rommet.
 * Alt kjøres gjennom den ekte `emailIngestHandler` + `KnowledgeSyncService` mot embedded Postgres (runtime-rollen: NOSUPERUSER, NOBYPASSRLS); kun postkassen (verktøy-gatewayen) og modellen er falske, og kallene telles.
 * Akseptanse: avbrudd i del 3 av 5 => del 1-2 behandles ikke på nytt (talt: nedlastinger, OCR-kall, embeddings), og sluttilstanden er lik et uavbrutt løp.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

const T = "tenant-ua2a-chunk";
const OWNER = "person-ua2a-chunk";

class CountingEmbedding extends LocalHashEmbedding {
  calls = 0;
  /** Satt: en tekst som inneholder strengen feiler (en feil per dokument, ikke per del), for å prøve feilhåndteringen mellom delene. */
  failOn: string | null = null;
  override async embed(text: string): Promise<number[]> {
    this.calls += 1;
    if (this.failOn !== null && text.includes(this.failOn)) throw new Error("embedding_down");
    return super.embed(text);
  }
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-chunk-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_chunk LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_chunk");
  await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','Chunk','person')`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_chunk", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

let counter = 0;
const uniq = (prefix: string): string => `${prefix}-${(counter += 1)}`;

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Falsk postkasse og falsk modell                                                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
interface Mail {
  id: string;
  body: string;
  /** Et bilde-vedlegg per melding (krever OCR). `size` er størrelsen postkassen oppgir (standard 100). */
  image: { attachment_id: string; bytes: string; size?: number } | null;
}
interface MailCounts {
  list_messages: number;
  read_attachment: number;
  reads: string[];
}

function mailbox(mails: Mail[]): { gateway: ToolGateway; counts: MailCounts; fail: { list: string | undefined } } {
  const counts: MailCounts = { list_messages: 0, read_attachment: 0, reads: [] };
  const fail = { list: undefined as string | undefined };
  const gateway = {
    execute: async (request: { tool_id: string; action: string; parameters: Record<string, JsonValue> }) => {
      if (request.tool_id !== "email") return { ok: false as const, reason: "unexpected_tool" };
      if (request.action === "list_messages") {
        counts.list_messages += 1;
        if (fail.list !== undefined) return { ok: false as const, reason: fail.list };
        // Bevisst IKKE i id-rekkefølge: kilden skal sortere deterministisk selv.
        const shuffled = [...mails].reverse();
        return {
          ok: true as const,
          data: {
            messages: shuffled.map((m) => ({
              id: m.id, thread: `thr-${m.id}`, from: "avsender@example.org", subject: `Emne ${m.id}`, at: "2026-12-01T10:00:00Z", body_text: m.body, account: "test",
              attachments: m.image === null ? [] : [{ attachment_id: m.image.attachment_id, filename: `bilde-${m.id}.png`, mime_type: "image/png", size_bytes: m.image.size ?? 100 }]
            }))
          } as JsonValue
        };
      }
      if (request.action === "read_attachment") {
        const messageId = String(request.parameters["message_id"]);
        counts.read_attachment += 1;
        counts.reads.push(messageId);
        const mail = mails.find((m) => m.id === messageId);
        if (mail?.image == null) return { ok: false as const, reason: "tool_failed:gmail_not_found" };
        return { ok: true as const, data: { content_base64: Buffer.from(mail.image.bytes).toString("base64"), size_bytes: 100 } as JsonValue };
      }
      return { ok: false as const, reason: "unexpected_action" };
    }
  } as unknown as ToolGateway;
  return { gateway, counts, fail };
}

const id2 = (n: number): string => `m${String(n).padStart(2, "0")}`;
const makeMails = (count: number): Mail[] => Array.from({ length: count }, (_, i) => ({ id: id2(i + 1), body: `Meldingstekst nummer ${i + 1}`, image: { attachment_id: `i${i + 1}`, bytes: `bilde-${i + 1}` } }));

/** En modell som teller bildekall og husker hvilken sensitivitet de ble sendt med. */
class FakeVision implements VisionCompleter {
  calls = 0;
  sensitivities: string[] = [];
  async complete(input: CompleteInput): Promise<{ text: string }> {
    this.calls += 1;
    this.sensitivities.push(String(input.sensitivity));
    return { text: "Tekst i bildet" };
  }
}

function ctxOf(interruptAtCheck?: number): JobContext & { checks: number } {
  const ctx = {
    attempts: 1, checkpoint: null, checks: 0,
    saveCheckpoint: async () => undefined,
    assertNotCancelled: async () => {
      ctx.checks += 1;
      if (interruptAtCheck !== undefined && ctx.checks === interruptAtCheck) throw new Error("job_interrupted");
    }
  };
  return ctx;
}

const taskOf = (instance: string, space: MemorySpace = "personal"): ClaimedTask =>
  ({ task_id: uniq("task"), tenant_id: T, attempts: 1, checkpoint: null, contract: { owner_person_id: OWNER, input: { data: { source_instance_id: instance, memory_space_id: space } } } }) as unknown as ClaimedTask;

const configOf = (instance: string, space: MemorySpace = "personal"): KnowledgeSourceConfig => ({ source_type: "email_attachment", tenant_id: T, memory_space_id: space, source_instance_id: instance, account: "konto@example.org" });

interface Harness {
  handler: ReturnType<typeof emailIngestHandler>;
  vision: FakeVision;
  embedding: CountingEmbedding;
  counts: MailCounts;
  mails: Mail[];
  fail: { list: string | undefined };
}

function harness(instance: string, mails: Mail[], over: Partial<EmailIngestHandlerOptions> = {}, space: MemorySpace = "personal"): Harness {
  const { gateway, counts, fail } = mailbox(mails);
  const vision = new FakeVision();
  const embedding = new CountingEmbedding();
  const handler = emailIngestHandler({
    pool: appPool, toolGateway: gateway, embeddings: embedding, visionGateway: vision,
    registry: new KnowledgeSourceRegistry([configOf(instance, space)]), ...over
  });
  return { handler, vision, embedding, counts, mails, fail };
}

const stateOn = (hours?: number): KnowledgeSyncStateOptions => ({ store: new PgKnowledgeSyncStateStore(appPool), ...(hours !== undefined ? { full_resync_hours: hours } : {}) });

interface Row { external_id: string; title: string; content: string; deleted: boolean; source_version: string | null }
async function docs(instance: string, space: MemorySpace = "personal"): Promise<Row[]> {
  const result = await adminPool.query("SELECT external_id, title, content, deleted, source_version FROM knowledge_documents WHERE source_type = 'email_attachment' AND source_instance_id = $1 AND memory_space_id = $2 ORDER BY external_id", [instance, space]);
  return result.rows as Row[];
}
/** Innholdet uten versjonsmarkøren (en uavbrutt kjøring uten tilstand har ingen markør; sluttilstanden skal ellers være lik). */
const content = (rows: Row[]): Array<[string, string, string, boolean]> => rows.map((r) => [r.external_id, r.title, r.content, r.deleted]);

async function stateRow(instance: string, kind: string, key = ""): Promise<{ cursor_value: string | null; full_listing_at: Date | null; generation: number } | undefined> {
  const result = await adminPool.query("SELECT cursor_value, full_listing_at, generation FROM knowledge_sync_state WHERE tenant_id = $1 AND source_type = 'email_attachment' AND source_instance_id = $2 AND state_kind = $3 AND state_key = $4", [T, instance, kind, key]);
  return result.rows[0] as { cursor_value: string | null; full_listing_at: Date | null; generation: number } | undefined;
}

/** En pool som feiler selve COMMIT-en til den n-te skrivetransaksjonen mot dokumenter (en krasj rett før commit): transaksjonen rulles tilbake, dokumenter OG sjekkpunkt sammen. */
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

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Inntak i deler                                                                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
describe("e-postinntak i deler (pkt 6)", () => {
  it("uavbrutt løp i fem deler gir samme sluttilstand som én vanlig synk over hele vinduet, og samme antall OCR-kall og embeddings", async () => {
    const baselineInstance = uniq("chunk-base");
    const base = harness(baselineInstance, makeMails(10));
    const baseline = await base.handler(taskOf(baselineInstance), ctxOf());
    expect(baseline).toMatchObject({ scanned: 20, created: 20, failed: 0 });
    expect(baseline).not.toHaveProperty("chunks_total");

    const instance = uniq("chunk-full");
    const h = harness(instance, makeMails(10), { syncState: stateOn(), chunkMessages: 2 });
    const result = await h.handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ scanned: 20, created: 20, failed: 0, listing: "partial", chunks_total: 5, chunks_resumed_from: 0, chunks_run: 5, full_read: true });
    expect(h.counts.list_messages).toBe(1); // vinduet hentes ÉN gang, ikke per del
    expect(h.vision.calls).toBe(base.vision.calls);
    expect(h.vision.calls).toBe(10);
    expect(h.embedding.calls).toBe(base.embedding.calls);
    expect(content(await docs(instance))).toEqual(content(await docs(baselineInstance)));
    // Sjekkpunktet er lukket (null) når løpet er ferdig, og målepunktet for full lesing er flyttet av den siste delen.
    expect((await stateRow(instance, "ingest_checkpoint", "email-ingest"))?.cursor_value).toBeNull();
    expect((await stateRow(instance, "listing_watermark"))?.full_listing_at).not.toBeNull();
  }, 120_000);

  it("AVBRUDD i del 3 av 5 (krasj rett før commit): del 3 rulles tilbake sammen med sjekkpunktet, neste forsøk fortsetter på del 3, del 1-2 behandles IKKE på nytt, og sluttilstanden er lik et uavbrutt løp", async () => {
    const baselineInstance = uniq("chunk-base");
    await harness(baselineInstance, makeMails(10)).handler(taskOf(baselineInstance), ctxOf());

    const instance = uniq("chunk-crash");
    const mails = makeMails(10);
    // Forsøk 1: den 3. skrivetransaksjonen feiler ved commit (del 3).
    const first = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2, pool: failingCommitPool(appPool, 3) });
    await expect(first.handler(taskOf(instance), ctxOf())).rejects.toThrow("simulated_crash_before_commit");
    expect(first.vision.calls).toBe(6); // del 1-3 (3 deler x 2 bilder): del 3 ble behandlet, men aldri committet
    expect((await docs(instance)).length).toBe(8); // kun del 1-2 (4 meldinger x 2 dokumenter); del 3 er rullet tilbake
    const checkpoint = await stateRow(instance, "ingest_checkpoint", "email-ingest");
    expect(checkpoint?.cursor_value).toMatch(/^v1:[a-p]{16}:2$/);
    expect((await stateRow(instance, "listing_watermark"))?.full_listing_at).toBeNull(); // målepunktet for full lesing flyttes først når HELE løpet er ferdig

    // Forsøk 2: ny jobb for samme vindu fortsetter på del 3.
    const second = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    const result = await second.handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_total: 5, chunks_resumed_from: 2, chunks_run: 3, created: 12, failed: 0, full_read: true });
    expect(second.vision.calls).toBe(6); // del 3-5 (6 bilder): del 1-2 gir INGEN OCR-kall (4 bilder spart)
    expect(second.embedding.calls).toBe(12); // 6 meldinger x 2 dokumenter; del 1-2 gir ingen embeddings
    expect(second.counts.reads.sort()).toEqual(["m05", "m06", "m07", "m08", "m09", "m10"]); // ingen nedlasting for m01-m04
    expect(content(await docs(instance))).toEqual(content(await docs(baselineInstance)));
    expect((await stateRow(instance, "ingest_checkpoint", "email-ingest"))?.cursor_value).toBeNull();
    expect((await stateRow(instance, "listing_watermark"))?.full_listing_at).not.toBeNull();
  }, 120_000);

  it("avbrudd mellom delene (jobben avbrytes etter del 2): neste forsøk fortsetter på del 3", async () => {
    const instance = uniq("chunk-cancel");
    const mails = makeMails(10);
    const first = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    // Sjekkene: 1 inngang, 2 før synken, så én før hver del: den 5. sjekken er før del 3.
    await expect(first.handler(taskOf(instance), ctxOf(5))).rejects.toThrow("job_interrupted");
    expect((await docs(instance)).length).toBe(8);
    const second = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    const result = await second.handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_resumed_from: 2, chunks_run: 3, created: 12 });
    expect(second.vision.calls).toBe(6);
  }, 120_000);

  it("er vinduet endret mellom forsøkene (ny melding), starter løpet på nytt fra del 0 - og ingen markør fra et annet vindu stoles på (feil fingeravtrykk, ødelagt verdi, del utenfor området, ugyldiggjort)", async () => {
    const instance = uniq("chunk-changed");
    const mails = makeMails(6);
    const first = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    await expect(first.handler(taskOf(instance), ctxOf(5))).rejects.toThrow("job_interrupted"); // del 1-2 ferdige
    mails.push({ id: id2(7), body: "Ny melding", image: { attachment_id: "i7", bytes: "bilde-7" } });
    const second = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    const result = await second.handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_total: 4, chunks_resumed_from: 0, chunks_run: 4, failed: 0 });
    expect((await docs(instance)).length).toBe(14);

    // Hardning: skriv en ugyldig markør og se at løpet starter på del 0 hver gang.
    const store = new PgKnowledgeSyncStateStore(appPool);
    const scope = { tenant_id: T, memory_space_id: "personal" as const, source_type: "email_attachment", source_instance_id: instance };
    expect((await stateRow(instance, "ingest_checkpoint", "email-ingest"))?.cursor_value).toBeNull(); // løpet er ferdig: sjekkpunktet er lukket
    for (const cursor of ["v1:aaaaaaaaaaaaaaaa:2", "ikke-en-markor", "v1:aaaaaaaaaaaaaaaa:abc", "v2:aaaaaaaaaaaaaaaa:2"]) {
      const snapshot = await store.read(scope);
      const current = findState(snapshot, "ingest_checkpoint", "email-ingest");
      await store.commit(scope, { kind: "ingest_checkpoint", key: "email-ingest", expected_generation: current?.generation ?? 0, cursor, watermark_at: null, full_listing_at: null });
      const again = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
      expect(again, cursor).toMatchObject({ chunks_resumed_from: 0, chunks_run: 4 });
    }
    // Et ekte åpent sjekkpunkt (løpet avbrutt før den fjerde delen) som så blir ugyldiggjort: også da starter løpet fra del 0.
    const real = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    await expect(real.handler(taskOf(instance), ctxOf(6))).rejects.toThrow("job_interrupted"); // sjekk 6 = før den fjerde delen (indeks 3)
    const open = await stateRow(instance, "ingest_checkpoint", "email-ingest");
    expect(open?.cursor_value).toMatch(/^v1:[a-p]{16}:3$/);
    await store.invalidate(scope, "ingest_checkpoint", "test_invalidated", "email-ingest");
    const afterInvalid = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    expect(afterInvalid).toMatchObject({ chunks_resumed_from: 0, chunks_run: 4 });
  }, 180_000);

  it("«forfalt full lesing» avgjøres ÉN gang per løp: forfalt = ALLE deler leses i sin helhet (ikke bare del 1), og målepunktet flyttes først av siste del; ikke forfalt = alle deler bruker versjonsgenveien", async () => {
    const instance = uniq("chunk-due");
    const mails = makeMails(10);
    // Løp A (første noensinne = forfalt): leser alt.
    const a = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    await a.handler(taskOf(instance), ctxOf());
    expect(a.vision.calls).toBe(10);
    const afterA = (await stateRow(instance, "listing_watermark"))?.full_listing_at;
    expect(afterA).toBeInstanceOf(Date);

    // Løp B (ikke forfalt): alle fem deler bruker genveien - ingen nedlasting, ingen OCR, ingen embedding av vedleggene.
    const b = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    const bResult = await b.handler(taskOf(instance), ctxOf());
    expect(bResult).toMatchObject({ chunks_run: 5, unchanged_by_version: 10, failed: 0 });
    expect(bResult).not.toHaveProperty("full_read");
    expect(b.vision.calls).toBe(0);
    expect(b.counts.read_attachment).toBe(0);
    expect((await stateRow(instance, "listing_watermark"))?.full_listing_at?.getTime()).toBe(afterA?.getTime());

    // Løp C (klokken er to timer frem, grensen er én time = forfalt): ALLE ti bilder leses på nytt (ikke bare delens to), og målepunktet flyttes.
    const c = harness(instance, mails, { syncState: stateOn(1), chunkMessages: 2, now: () => new Date(Date.now() + 2 * 3_600_000) });
    const cResult = await c.handler(taskOf(instance), ctxOf());
    expect(cResult).toMatchObject({ chunks_run: 5, full_read: true, failed: 0 });
    expect(cResult).not.toHaveProperty("unchanged_by_version");
    expect(c.vision.calls).toBe(10);
    expect(c.counts.read_attachment).toBe(10);
    const afterC = (await stateRow(instance, "listing_watermark"))?.full_listing_at;
    expect(afterC?.getTime()).toBeGreaterThan(afterA?.getTime() ?? 0);
  }, 180_000);

  it("et avbrutt løp der full lesing er forfalt flytter IKKE målepunktet, og gjenopptakelsen leser fortsatt resten i sin helhet; først når siste del er ferdig flyttes det", async () => {
    const instance = uniq("chunk-due-crash");
    const mails = makeMails(6);
    const first = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    await expect(first.handler(taskOf(instance), ctxOf(5))).rejects.toThrow("job_interrupted");
    expect((await stateRow(instance, "listing_watermark"))?.full_listing_at).toBeNull();
    const second = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    const result = await second.handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_resumed_from: 2, chunks_run: 1, full_read: true });
    expect(second.vision.calls).toBe(2);
    expect((await stateRow(instance, "listing_watermark"))?.full_listing_at).not.toBeNull();
  }, 120_000);

  it("tilstanden AV: jobben er ÉN vanlig synk (som før pakken): ingen delfelt i resultatet, ingen tilstandsrader, `source_version` NULL", async () => {
    const instance = uniq("chunk-off");
    const h = harness(instance, makeMails(4));
    const direct = await h.handler(taskOf(instance), ctxOf());
    expect(direct).toEqual({ scanned: 8, created: 8, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0, listing: "partial" });
    expect(h.counts.list_messages).toBe(1);
    expect((await docs(instance)).every((r) => r.source_version === null)).toBe(true);
    expect((await adminPool.query("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2", [T, instance])).rows[0]).toEqual({ n: 0 });
  }, 60_000);

  it("postkassen kan ikke listes: samme utfall som en vanlig synk (failed = 1 med feilklasse, ingenting tombstones), også med tilstanden på", async () => {
    const instance = uniq("chunk-listfail");
    const mails = makeMails(4);
    await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    const before = content(await docs(instance));
    const h = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    h.fail.list = "tool_failed:gmail_auth_401";
    const result = await h.handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ failed: 1, tombstoned: 0, created: 0 });
    expect(result).not.toHaveProperty("chunks_total");
    expect(content(await docs(instance))).toEqual(before);
  }, 120_000);

  it("en annen synk av samme instans pågår (ekte transaksjonslås): jobben feiler med en fast kode og skriver ingenting; etter at låsen er sluppet fullfører neste forsøk", async () => {
    const instance = uniq("chunk-busy");
    const mails = makeMails(4);
    const holder = await adminPool.connect();
    const key = `knowledge-sync|${T}|personal|email_attachment|${instance}`;
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 8300310))", [key]);
      const h = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
      await expect(h.handler(taskOf(instance), ctxOf())).rejects.toThrow("email_ingest_sync_state_busy");
      expect(await docs(instance)).toEqual([]);
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 8300310))", [key]);
    } finally {
      holder.release();
    }
    const done = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    expect(done).toMatchObject({ chunks_run: 2, created: 8 });
  }, 120_000);

  it("tom postkasse: ÉN tom del (tilstanden committes, et gammelt åpent sjekkpunkt lukkes) og ingenting tombstones", async () => {
    const instance = uniq("chunk-empty");
    const mails = makeMails(2);
    await harness(instance, mails, { syncState: stateOn(), chunkMessages: 1 }).handler(taskOf(instance), ctxOf(4)).catch(() => undefined); // avbrutt etter del 1
    expect((await stateRow(instance, "ingest_checkpoint", "email-ingest"))?.cursor_value).not.toBeNull();
    mails.length = 0;
    const result = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 1 }).handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_total: 1, chunks_run: 1, scanned: 0, tombstoned: 0 });
    expect((await stateRow(instance, "ingest_checkpoint", "email-ingest"))?.cursor_value).toBeNull();
    expect((await docs(instance)).filter((r) => r.deleted).length).toBe(0);
  }, 120_000);

  it("en slettet melding-vedlegg tombstones kun innenfor delen som ble behandlet, aldri for meldinger i andre deler", async () => {
    const instance = uniq("chunk-tomb");
    const mails = makeMails(4);
    await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    const first = mails[0];
    if (first === undefined) throw new Error("test setup");
    first.image = null; // vedlegget til m01 er borte
    const result = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ tombstoned: 1, failed: 0 });
    const gone = (await docs(instance)).filter((r) => r.deleted).map((r) => r.external_id);
    expect(gone).toEqual(["att:m01:i1"]);
  }, 120_000);
});

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Sikkerhetsfiks: OCR-sensitivitet etter det faktiske rommet                                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
describe("OCR-sensitivitet følger rommet (pkt 6, sikkerhetsfiks)", () => {
  it("helse-rommet sender bildene som SECRET_RESTRICTED (kun lokal modell); personlig og forretning er PRIVATE; en kilde med special-gulv/-tak er SECRET_RESTRICTED også utenfor helse", async () => {
    const cases: Array<{ space: MemorySpace; policy?: { default_sensitivity?: "special"; max_sensitivity?: "special" }; expected: string }> = [
      { space: "health", expected: "SECRET_RESTRICTED" },
      { space: "personal", expected: "PRIVATE" },
      { space: "business", expected: "PRIVATE" },
      { space: "personal", policy: { default_sensitivity: "special" }, expected: "SECRET_RESTRICTED" },
      { space: "business", policy: { max_sensitivity: "special" }, expected: "SECRET_RESTRICTED" }
    ];
    for (const c of cases) {
      const instance = uniq(`ocr-${c.space}`);
      const h = harness(instance, makeMails(2), c.policy === undefined ? {} : { policyFor: () => c.policy }, c.space);
      await h.handler(taskOf(instance, c.space), ctxOf());
      expect(h.vision.calls, `${c.space} ${JSON.stringify(c.policy ?? {})}`).toBe(2);
      expect(new Set(h.vision.sensitivities), `${c.space} ${JSON.stringify(c.policy ?? {})}`).toEqual(new Set([c.expected]));
    }
  }, 120_000);

  it("gjennom den EKTE ModelGateway: et helse-bilde når aldri en skyleverandør (uten lokal visjonsmodell feiler bildet lukket), mens personlig bruker skyen som før", async () => {
    interface Fake extends ModelProviderAdapter { calls: ModelRequest[] }
    const fake = (name: string): Fake => {
      const calls: ModelRequest[] = [];
      return {
        name, model: "m", calls, available: () => true,
        async complete(request: ModelRequest): Promise<ModelResult> {
          calls.push(request);
          return { text: "Tekst i bildet", usage: { input_tokens: 1, output_tokens: 1 }, provider: name, model: "m", latency_ms: 1 };
        }
      };
    };
    const fakePool = {
      connect: async () => ({ query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined })
    } as unknown as pg.Pool;
    const gatewayOf = (providers: ModelProviderAdapter[]): ModelGateway => new ModelGateway({ pool: fakePool, trace: new MemoryTraceSink(), providers, registry: new CapabilityRegistry(PROFILES_WITH_LOCAL_VISION) });
    const run = async (space: MemorySpace, providers: ModelProviderAdapter[]): Promise<string> => {
      const instance = uniq(`gw-${space}`);
      const h = harness(instance, makeMails(2), { visionGateway: gatewayOf(providers) as unknown as VisionCompleter }, space);
      await h.handler(taskOf(instance, space), ctxOf());
      return instance;
    };

    // Helse uten lokal modell: skyen kalles ALDRI, og ingenting indekseres fra bildene (fail-closed): kun meldingsteksten er lagret.
    const cloudOnly = fake("anthropic");
    const healthInstance = await run("health", [cloudOnly]);
    expect(cloudOnly.calls).toHaveLength(0);
    const healthDocs = await docs(healthInstance, "health");
    expect(healthDocs.filter((r) => r.external_id.startsWith("att:"))).toEqual([]);
    expect(healthDocs.filter((r) => r.external_id.startsWith("msg:")).length).toBe(2);

    // Helse med lokal visjonsmodell: kun den lokale kalles.
    const cloud = fake("anthropic");
    const local = fake("local_vision");
    await run("health", [cloud, local]);
    expect(cloud.calls).toHaveLength(0);
    expect(local.calls.length).toBeGreaterThan(0);

    // Personlig rom: skyleverandøren brukes som før (PRIVATE).
    const personalCloud = fake("anthropic");
    await run("personal", [personalCloud]);
    expect(personalCloud.calls.length).toBeGreaterThan(0);
  }, 120_000);

  it("registeret binder en instans til ÉTT rom: en jobb kan ikke be om helse-rommet for en personlig instans (og dermed heller ikke omgå rutingen)", async () => {
    const instance = uniq("ocr-bound");
    const h = harness(instance, makeMails(1));
    await expect(h.handler(taskOf(instance, "health"), ctxOf())).rejects.toThrow(/unknown_source_instance/);
    expect(h.vision.calls).toBe(0);
  }, 60_000);
});

describe("`policyFor` når selve synken, ikke bare OCR-valget (policyen sendes til `sync.sync`)", () => {
  const marks = async (instance: string): Promise<Array<{ sensitivity: string; trust_level: string }>> =>
    (await adminPool.query("SELECT DISTINCT sensitivity, trust_level FROM knowledge_documents WHERE source_type = 'email_attachment' AND source_instance_id = $1 AND memory_space_id = 'personal'", [instance])).rows as Array<{ sensitivity: string; trust_level: string }>;

  it("uten policy lagres standardmerkene; med policy (gulv special, tillit internal) bærer ALLE dokumenter policyens merker: både i enkeltsynken (tilstanden AV) og i deler med tilstand (PÅ)", async () => {
    const policy = { default_sensitivity: "special" as const, trust: "internal" as const };
    const none = uniq("policy-none");
    await harness(none, makeMails(3)).handler(taskOf(none), ctxOf());
    expect(await marks(none), "uten policy").toEqual([{ sensitivity: "sensitive", trust_level: "untrusted" }]);

    const off = uniq("policy-off");
    await harness(off, makeMails(3), { policyFor: () => policy }).handler(taskOf(off), ctxOf());
    expect(await marks(off), "tilstanden AV: enkeltsynk").toEqual([{ sensitivity: "special", trust_level: "internal" }]);

    const on = uniq("policy-on");
    const result = await harness(on, makeMails(3), { policyFor: () => policy, syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(on), ctxOf());
    expect(result).toMatchObject({ chunks_total: 2, failed: 0 });
    expect(await marks(on), "tilstanden PÅ: i deler").toEqual([{ sensitivity: "special", trust_level: "internal" }]);
  }, 120_000);
});

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Kilden alene                                                                                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
describe("kilden i deler (fetchWindow/forMessages)", () => {
  it("vinduet er sortert på meldings-id uansett rekkefølgen postkassen svarer i, og en del behandler kun sine meldinger med tombstone-omfang for akkurat dem", async () => {
    const { gateway } = mailbox(makeMails(5));
    const identity = { person_id: OWNER, tenant_id: T, memory_space_id: "personal" as const, session_id: "s", device_id: "d", channel: "api" as const, auth_strength: "active" as const };
    const source = new EmailAttachmentKnowledgeSource(gateway, identity, { transcribeText: async () => "tekst", describeImage: async () => "" }, uniq("window"));
    const window = await source.fetchWindow();
    expect(window.map((m) => m.id)).toEqual(["m01", "m02", "m03", "m04", "m05"]);
    const part = await source.forMessages(window.slice(1, 3)).list();
    expect(part.listing).toBe("partial");
    expect(part.tombstone_scope).toEqual({ metadata_key: "message_id", values: ["m02", "m03"] });
    expect(part.records.map((r) => r.external_id).sort()).toEqual(["att:m02:i2", "att:m03:i3", "msg:m02", "msg:m03"]);
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Grenser og feilveier                                                                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
describe("delene: grenser og feilveier (hullprøver mot mutantene EH02, EH04, EH05, EH06, EH08, EH10, EH14, EH20)", () => {
  /** Avbryter løpet før del 3 (sjekk 5): del 1 og 2 er ferdige og sjekkpunktet står på `:2`. Returnerer markøren. */
  async function interruptedAfterTwo(instance: string, mails: Mail[], chunkMessages = 2): Promise<string> {
    const run = harness(instance, mails, { syncState: stateOn(), chunkMessages });
    await expect(run.handler(taskOf(instance), ctxOf(5))).rejects.toThrow("job_interrupted");
    const cursor = (await stateRow(instance, "ingest_checkpoint", "email-ingest"))?.cursor_value;
    expect(cursor).toMatch(/^v1:[a-p]{16}:2$/);
    return cursor ?? "";
  }
  const rewriteCheckpoint = (instance: string, cursor: string): Promise<unknown> =>
    adminPool.query("UPDATE knowledge_sync_state SET cursor_value = $3 WHERE tenant_id = $1 AND source_instance_id = $2 AND state_kind = 'ingest_checkpoint'", [T, instance, cursor]);

  it("delstørrelsen har et tak på 50 meldinger per del (EH02); ikke-endelige og for små verdier faller tilbake til standard og 1", async () => {
    const instance = uniq("chunk-cap");
    const mails: Mail[] = Array.from({ length: 51 }, (_, i) => ({ id: id2(i + 1), body: `Tekst nummer ${i + 1}`, image: null }));
    const capped = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 500 }).handler(taskOf(instance), ctxOf());
    expect(capped).toMatchObject({ chunks_total: 2, chunks_run: 2, created: 51, failed: 0 });
    expect((await docs(instance)).length).toBe(51);

    const few = makeMails(6);
    for (const [requested, expectedChunks] of [[Number.NaN, 2], [Number.POSITIVE_INFINITY, 2], [0, 6], [-3, 6], [2.9, 3]] as const) {
      const other = uniq("chunk-cap-small");
      const result = await harness(other, few, { syncState: stateOn(), chunkMessages: requested }).handler(taskOf(other), ctxOf());
      expect(result, String(requested)).toMatchObject({ chunks_total: expectedChunks, failed: 0 });
    }
  }, 240_000);

  it("en ANNEN delstørrelse enn før avbruddet er en annen oppdeling: løpet starter på del 0 (EH04), og alle meldinger blir behandlet", async () => {
    const instance = uniq("chunk-size");
    const mails = makeMails(8);
    await interruptedAfterTwo(instance, mails, 2);
    const result = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 3 }).handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_total: 3, chunks_resumed_from: 0, chunks_run: 3, failed: 0 });
    expect((await docs(instance)).length).toBe(16);
  }, 180_000);

  it("endres størrelsen på et vedlegg (samme id-er) mellom forsøkene, er vinduet et annet: løpet starter på del 0 (EH05)", async () => {
    const instance = uniq("chunk-attsize");
    const mails = makeMails(6);
    await interruptedAfterTwo(instance, mails);
    const target = mails[4];
    if (target?.image == null) throw new Error("test setup");
    target.image.size = 250;
    const result = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_total: 3, chunks_resumed_from: 0, chunks_run: 3, failed: 0 });
    expect((await docs(instance)).length).toBe(12);
  }, 180_000);

  it("et sjekkpunkt som er markert ugyldig stoles aldri på, selv om markøren fortsatt står der (EH06)", async () => {
    const instance = uniq("chunk-invalid-kept");
    const mails = makeMails(6);
    await interruptedAfterTwo(instance, mails);
    await adminPool.query("UPDATE knowledge_sync_state SET invalidated_at = now(), invalid_reason = 'manual_test' WHERE tenant_id = $1 AND source_instance_id = $2 AND state_kind = 'ingest_checkpoint'", [T, instance]);
    const result = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_total: 3, chunks_resumed_from: 0, chunks_run: 3, failed: 0 });
    expect((await docs(instance)).length).toBe(12);
  }, 180_000);

  it("en markør med riktig fingeravtrykk men en del utenfor området (lik antallet deler, eller langt over) brukes aldri: løpet starter på del 0 og behandler alt (EH08)", async () => {
    const instance = uniq("chunk-range");
    const mails = makeMails(6);
    const cursor = await interruptedAfterTwo(instance, mails);
    for (const next of ["3", "4", "99", "999999"]) {
      await rewriteCheckpoint(instance, cursor.replace(/:[0-9]+$/, `:${next}`));
      const result = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
      expect(result, `del ${next}`).toMatchObject({ chunks_total: 3, chunks_resumed_from: 0, chunks_run: 3, failed: 0 });
    }
    expect((await docs(instance)).length).toBe(12);
    // Kontroll: den samme markøren med en del INNENFOR området gjenopptas (del 2 av 0..2).
    await rewriteCheckpoint(instance, cursor);
    const resumed = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    expect(resumed).toMatchObject({ chunks_resumed_from: 2, chunks_run: 1 });
  }, 240_000);

  it("en feil i en tidligere del hindrer at «siste fulle lesing» flyttes når den siste delen er ferdig (EH10, EH14); en feilfri full lesing etterpå flytter den", async () => {
    const instance = uniq("chunk-fail");
    const mails = makeMails(6);
    const first = mails[0];
    if (first === undefined) throw new Error("test setup");
    first.body = "FEILMARKOR i denne meldingen";
    const broken = harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 });
    broken.embedding.failOn = "FEILMARKOR";
    const result = await broken.handler(taskOf(instance), ctxOf());
    expect(result).toMatchObject({ chunks_total: 3, chunks_run: 3, failed: 1, full_read: true });
    expect((await stateRow(instance, "ingest_checkpoint", "email-ingest"))?.cursor_value).toBeNull(); // løpet er ferdig: sjekkpunktet er lukket
    const afterBroken = await stateRow(instance, "listing_watermark");
    expect(afterBroken).toBeDefined();
    expect(afterBroken?.full_listing_at).toBeNull(); // ...men en full lesing med en feil er ikke en fullført full lesing

    const healed = await harness(instance, mails, { syncState: stateOn(), chunkMessages: 2 }).handler(taskOf(instance), ctxOf());
    expect(healed).toMatchObject({ failed: 0, full_read: true });
    expect((await stateRow(instance, "listing_watermark"))?.full_listing_at).toBeInstanceOf(Date);
    expect((await docs(instance)).length).toBe(12);
  }, 180_000);

  it("en annen kildetype enn e-postvedlegg bak instans-id-en deles ikke i meldingsdeler: ÉN synk med tilstanden, uten sjekkpunkt (EH20)", async () => {
    const instance = uniq("chunk-other-type");
    const root = await mkdtemp(join(tmpdir(), "jarvis-ua2a-chunk-fs-"));
    try {
      const file = join(root, "a.md");
      await writeFile(file, "et notat");
      await utimes(file, 1_700_000_000, 1_700_000_000);
      const handler = emailIngestHandler({
        pool: appPool, toolGateway: mailbox([]).gateway, embeddings: new CountingEmbedding(), visionGateway: new FakeVision(),
        registry: new KnowledgeSourceRegistry([{ source_type: "filesystem", tenant_id: T, memory_space_id: "personal", source_instance_id: instance, root_path: root }]),
        syncState: stateOn()
      });
      const result = await handler(taskOf(instance), ctxOf());
      expect(result).toMatchObject({ created: 1, failed: 0, full_read: true });
      expect(result).not.toHaveProperty("chunks_total");
      const stored = await adminPool.query("SELECT external_id, source_version FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2", [T, instance]);
      expect(stored.rows).toHaveLength(1);
      expect((stored.rows[0] as { source_version: string }).source_version).toMatch(/^fs-v1:/);
      expect(await stateRow(instance, "ingest_checkpoint", "email-ingest")).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
