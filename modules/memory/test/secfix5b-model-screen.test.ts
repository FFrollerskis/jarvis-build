import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import type { CompleteInput } from "@jarvis/model-gateway";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  LlmExtractionAdapter, LocalHashEmbedding, MemoryWriter, SummaryService, runMemoryRetentionSweepForAllTenants, upsertVector,
  type EmbeddingProvider, type MemoryExtractionCompleter, type SourceRef
} from "@jarvis/memory";

/**
 * WP-SECFIX5b: lagrede minner som er `special` - eller vurderes slik av teksten (gamle rader med for lavt nivå) - skal ikke med i en modellforespørsel som kan gå til en skymodell. Kun et kall som uansett er
 * `SECRET_RESTRICTED` (bare lokal modell) får dem. Mot ekte Postgres og de ekte skrive- og uttrekksadapterne; modellen er et manus. Alle data er syntetiske.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;

const TENANT = "t-screen";
const identityOf = (space: string): IdentityContext => ({ person_id: "p-1", tenant_id: TENANT, memory_space_id: space as MemorySpace, session_id: "s-screen", device_id: "d-1", channel: "web", auth_strength: "active" });
const CONVERSATION: SourceRef = { kind: "conversation", ref: "s-screen", trust: "trusted" };

interface Seed { subject: string; content: string; type?: "semantic" | "episodic"; space?: string; level?: "normal" | "sensitive" | "special"; keywords?: string[]; previous?: string; ageDays?: number }
let seq = 0;
/** Rader lagt rett inn, slik gamle rader står: nivået er det som er lagret, uansett hva teksten sier. */
async function seed(row: Seed): Promise<string> {
  const id = `mem-screen-${++seq}`;
  const space = row.space ?? "personal";
  await admin.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, sensitivity, trust_level, keywords, updated_at)
     VALUES ($1, $2, $3, 'p-1', $9, $4, $5, 'src-screen', now() - make_interval(days => $8), now() - make_interval(days => $8), $6, 'trusted', $7, now() - make_interval(days => $8))`,
    [id, TENANT, space, row.subject, row.content, row.level ?? "normal", row.keywords ?? [], row.ageDays ?? 0, row.type ?? "semantic"]
  );
  if (row.previous !== undefined) {
    await admin.query(
      `INSERT INTO memory_versions (memory_item_id, tenant_id, space, version, subject, content, valid_from, valid_to, change_kind) VALUES ($1, $2, $3, 1, $4, $5, now(), now(), 'superseded')`,
      [id, TENANT, space, row.subject, row.previous]
    );
  }
  return id;
}

/** Manusert uttrekksmodell som noterer hvert kall (det som ville gått til en modell, med nivået ruteren får). */
const recording = (candidates: Array<Record<string, unknown>> = []) => {
  const calls: CompleteInput[] = [];
  const completer: MemoryExtractionCompleter = { complete: async (input) => { calls.push(JSON.parse(JSON.stringify(input)) as CompleteInput); return { text: "", structured_output: { candidates } }; } };
  return { calls, completer };
};
const writer = (completer: MemoryExtractionCompleter, embeddings: EmbeddingProvider = new LocalHashEmbedding()): MemoryWriter =>
  new MemoryWriter(app, embeddings, new LlmExtractionAdapter(completer), new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() }));
const extractionFor = async (text: string, space = "personal", embeddings?: EmbeddingProvider): Promise<CompleteInput> => {
  const { calls, completer } = recording();
  await writer(completer, embeddings).ingestText(identityOf(space), CONVERSATION, text);
  expect(calls).toHaveLength(1);
  return calls[0]!;
};

const NORMAL = "Eieren liker å gå på ski";
const SENSITIVE = "Kundemøtet med Nordlys er flyttet til torsdag";
const SPECIAL = "Eieren går tur hver morgen";
const OLD_TEXT = "Lønnen til eieren er 850 000 kroner";
const OLD_KEYWORD = "Eieren skal til Berg på fredag";
const OLD_VERSION = "Eieren har det bedre nå";
const BENIGN = "Jeg har begynt å trene mer på ettermiddagen";
const FINANCE = "Lønnen min har økt i år, husk det";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix5b-screen-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5b_screen LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix5b_screen;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX5B','person');
    INSERT INTO people (person_id, display_name) VALUES ('p-1','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-1','${TENANT}');
    INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-screen','${TENANT}','p-1','active','web','d-1');
    INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-screen','${TENANT}','conversation','s-old','trusted');
    INSERT INTO memory_spaces VALUES ('ms-screen-personal','${TENANT}','personal');
  `);
  app = createPool({ ...base, user: "jarvis_secfix5b_screen", password: "pw2" });
  await seed({ subject: "eieren.hobby", content: NORMAL });
  await seed({ subject: "nordlys.møte", content: SENSITIVE, level: "sensitive" });
  await seed({ subject: "eieren.morgen", content: SPECIAL, level: "special" });
  await seed({ subject: "eieren.jobb", content: OLD_TEXT });
  await seed({ subject: "eieren.avtale", content: OLD_KEYWORD, keywords: ["kreft"] });
  await seed({ subject: "eieren.status", content: OLD_VERSION, previous: "Eieren har depresjon" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const dayOf = async (ageDays: number): Promise<string> => ((await admin.query("SELECT (now() - make_interval(days => $1))::date::text AS d", [ageDays])).rows[0] as { d: string }).d;
/** Manusert sammendragsmodell som noterer hvert kall. */
const summarizer = () => {
  const calls: CompleteInput[] = [];
  return { calls, completer: { complete: async (input: CompleteInput) => { calls.push(JSON.parse(JSON.stringify(input)) as CompleteInput); return { text: "Et kort sammendrag av dagens minner." }; } } };
};
const summaryRow = async (day: string): Promise<{ content: string; evidence_item_ids: string[] } | undefined> =>
  (await admin.query("SELECT content, evidence_item_ids FROM summaries WHERE tenant_id = $1 AND space = 'personal' AND scope = 'daily' AND scope_key = $2", [TENANT, day])).rows[0] as never;
const statusOf = async (id: string): Promise<string> => ((await admin.query("SELECT status FROM memory_items WHERE memory_item_id = $1", [id])).rows[0] as { status: string }).status;

describe("dagssammendraget", () => {
  it("special-rader, også gamle rader teksten avslører, er verken i modellkallet, sammendraget eller grunnlaget", async () => {
    const day = await dayOf(3);
    const normal = await seed({ subject: "dag3.tur", content: "Eieren var på tur i marka", ageDays: 3 });
    const sensitive = await seed({ subject: "dag3.møte", content: "Kundemøtet med Nordlys ble holdt", level: "sensitive", ageDays: 3 });
    await seed({ subject: "dag3.helse", content: "Eieren gikk en tur før jobb", level: "special", ageDays: 3 });
    await seed({ subject: "dag3.lønn", content: "Lønnen til eieren er 850 000 kroner", ageDays: 3 });
    await seed({ subject: "dag3.avtale", content: "Eieren skal til Berg neste uke", keywords: ["kreft"], ageDays: 3 });
    await seed({ subject: "dag3.status", content: "Eieren har det bedre i dag", previous: "Eieren har depresjon", ageDays: 3 });
    const { calls, completer } = summarizer();
    await new SummaryService(app, { completer }).generateDaily(identityOf("personal"), "personal", day);
    const sent = JSON.stringify(calls.map((c) => c.request));
    // Nivået på kallet følger teksten som sendes (kundemøtet er forretningsinnhold), ikke bare rommet.
    expect(calls[0]!.sensitivity).toBe("BUSINESS_CONFIDENTIAL");
    expect(sent).toContain("tur i marka");
    expect(sent).toContain("Kundemøtet");
    for (const withheld of ["før jobb", "850 000", "Berg", "bedre i dag"]) expect(sent, withheld).not.toContain(withheld);
    const row = (await summaryRow(day))!;
    expect([...row.evidence_item_ids].sort()).toEqual([normal, sensitive].sort());
    // Helse-rommet er alltid special, også for en rad som står lavere.
    await seed({ subject: "dag3.helserom", content: "Eieren gikk en lang tur", space: "health", ageDays: 3 });
    const health = summarizer();
    await new SummaryService(app, { completer: health.completer }).generateDaily(identityOf("health"), "health", day);
    expect(health.calls).toEqual([]);
  }, 60_000);

  it("et tidligere sammendrag som er større bare fordi det hadde slike rader, erstattes; ellers krymper det ikke", async () => {
    const day = await dayOf(4);
    const kept = await seed({ subject: "dag4.tur", content: "Eieren plukket sopp", ageDays: 4 });
    const flagged = await seed({ subject: "dag4.lønn", content: "Lønnen til eieren er 850 000 kroner", ageDays: 4 });
    await admin.query(
      "INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by) VALUES ('sum-dag4', $1, 'personal', 'daily', $2, $3, $4, 'template')",
      [TENANT, day, "Dagssammendrag: Eieren plukket sopp; Lønnen til eieren er 850 000 kroner", [kept, flagged]]
    );
    await new SummaryService(app, {}).generateDaily(identityOf("personal"), "personal", day);
    expect((await summaryRow(day))!.content).not.toContain("850 000");
    expect((await summaryRow(day))!.evidence_item_ids).toEqual([kept]);
    // Et grunnlag som er borte av andre grunner (originalen er ugyldiggjort) beskytter fortsatt sammendraget.
    const other = await dayOf(5);
    const left = await seed({ subject: "dag5.tur", content: "Eieren gikk til butikken", ageDays: 5 });
    await admin.query(
      "INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by) VALUES ('sum-dag5', $1, 'personal', 'daily', $2, 'Fullere sammendrag', $3, 'llm')",
      [TENANT, other, [left, "mem-borte"]]
    );
    await new SummaryService(app, {}).generateDaily(identityOf("personal"), "personal", other);
    expect((await summaryRow(other))!.content).toBe("Fullere sammendrag");
  }, 60_000);

  it("konsolideringen tar ikke bort en gammel rad som ikke kom med i sammendraget", async () => {
    const benign = await seed({ type: "episodic", subject: "gammel.tur", content: "Jeg dro til Bergen", ageDays: 90 });
    const flagged = await seed({ type: "episodic", subject: "gammel.lønn", content: "Jeg fikk 850 000 i lønn", ageDays: 90 });
    const { calls, completer } = summarizer();
    const writerNoModel = writer(recording().completer);
    const swept = await runMemoryRetentionSweepForAllTenants(app, writerNoModel, new SummaryService(app, { completer }), 60);
    expect(swept.failed).toEqual([]);
    expect(await statusOf(benign)).toBe("invalidated");
    expect(await statusOf(flagged)).toBe("active");
    expect(JSON.stringify(calls.map((c) => c.request))).not.toContain("850 000");
  }, 60_000);
});

describe("uttrekket: hint om lagrede minner", () => {
  it("et kall som kan gå til sky, får verken special-rader eller gamle rader teksten avslører som det", async () => {
    const call = await extractionFor(BENIGN);
    expect(call.sensitivity).not.toBe("SECRET_RESTRICTED");
    const prompt = call.request.system;
    expect(prompt).toContain(NORMAL);
    expect(prompt).toContain(SENSITIVE);
    for (const withheld of [SPECIAL, OLD_TEXT, "850 000", OLD_KEYWORD, OLD_VERSION, "eieren.morgen", "eieren.status"]) expect(prompt, withheld).not.toContain(withheld);
  }, 60_000);

  it("et kall som uansett bare går til lokal modell, får dem alle", async () => {
    const call = await extractionFor(FINANCE);
    expect(call.sensitivity).toBe("SECRET_RESTRICTED");
    for (const shown of [NORMAL, SENSITIVE, SPECIAL, OLD_TEXT, OLD_KEYWORD, OLD_VERSION]) expect(call.request.system, shown).toContain(shown);
  }, 60_000);

  it("uttrekket virker uten dem: et utsagn lik en utelatt rad går til samme emne, ikke til en ny rad", async () => {
    const { calls, completer } = recording([{ type: "semantic", subject: "eieren.morgentur", content: SPECIAL, confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: [] }]);
    const outcomes = await writer(completer).ingestText(identityOf("personal"), CONVERSATION, "Jeg går tur hver morgen, som vanlig");
    expect(calls[0]!.request.system).not.toContain(SPECIAL);
    expect(outcomes.map((o) => o.op)).toEqual(["NOOP"]);
    expect((await admin.query("SELECT count(*)::int AS n FROM memory_items WHERE tenant_id = $1 AND subject = 'eieren.morgentur'", [TENANT])).rows[0]).toEqual({ n: 0 });
  }, 60_000);

  it("også et semantisk treff utenfor de nyeste radene holdes tilbake", async () => {
    // Semantisk modell (samme vektorer som hash-modellen, annet navn) slår på naboleddet; raden er eldre enn de 200 nyeste i rommet.
    const inner = new LocalHashEmbedding();
    const semantic: EmbeddingProvider = { model: "test-semantic-v1", locality: "local", dim: inner.dim, minSimilarity: inner.minSimilarity, embed: (t) => inner.embed(t), embedBatch: (t) => inner.embedBatch(t) };
    const text = "Onsdagene er satt av til korøvelsen nå";
    const id = await seed({ subject: "eieren.onsdag", content: "Eieren holder av onsdager", space: "business", level: "special", ageDays: 30 });
    await admin.query(
      `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level)
       SELECT 'mem-fill-' || n, $1, 'business', 'p-1', 'semantic', 'fyll.' || n, 'Fyllfaktum nummer ' || n, 'src-screen', now(), now(), 'trusted' FROM generate_series(1, 201) AS n`,
      [TENANT]
    );
    const client = await admin.connect();
    try {
      await upsertVector(client, admin, { kind: "item", id, tenantId: TENANT, space: "business" }, semantic, await semantic.embed(text));
    } finally {
      client.release();
    }
    const cloud = await extractionFor(text, "business", semantic);
    expect(cloud.sensitivity).not.toBe("SECRET_RESTRICTED");
    expect(cloud.request.system).not.toContain("onsdager");
    const local = await extractionFor(`${text} - lønnen min går til kontingenten`, "business", semantic);
    expect(local.sensitivity).toBe("SECRET_RESTRICTED");
    expect(local.request.system).toContain("Eieren holder av onsdager");
  }, 90_000);
});
