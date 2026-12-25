import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ConfirmationStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { classifyContentSensitivity, type CompleteInput } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter, itemSensitivity, type MemoryExtractionCompleter } from "@jarvis/memory";
import {
  MemorySearchTransport, MeshToolExecutor, ToolGateway, buildToolManifest, createTurnContext, curatedReadOnlyMeshTools, memoryToolDefinitions
} from "@jarvis/tool-gateway";
import { screenToolResultForCloud } from "../src/cloud-tool-screen.ts";

/**
 * WP-SECFIX5b: episoden (eierens ordrette ytring) får minst samme følsomhetsnivå som faktumet den ga, og nivået senkes aldri. Ellers går ordene til en skymodell etter at faktumet er glemt, selv om faktumet var strengt.
 * Ekte verktøyvei (MeshToolExecutor, ToolGateway), ekte skrivelag og søk mot embedded Postgres; modellforslagene er et manus. Syntetiske data.
 */
const TENANT = "tenant-secfix5b-floor";
const OWNER = "person-eier";
const identityFor = (session: string): IdentityContext => ({ person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: session, device_id: "dev-floor", channel: "web", auth_strength: "active" });

class ScriptedCompleter implements MemoryExtractionCompleter {
  candidates: Array<Record<string, unknown>> = [];
  async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
    return { text: "", structured_output: { candidates: this.candidates } };
  }
}
const candidate = (subject: string, content: string): Record<string, unknown> => ({
  type: "semantic", subject, content, confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: []
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let writer: MemoryWriter;
let retriever: MemoryRetriever;
let confirmations: ConfirmationStore;
let policy: PolicyGateway;
const extraction = new ScriptedCompleter();
const surface = curatedReadOnlyMeshTools();
const sessions = new Set<string>();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-secfix5b-floor-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5b_floor LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix5b_floor;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SECFIX5b', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix5b_floor", password: "pw2" });
  const embeddings = new LocalHashEmbedding();
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  writer = new MemoryWriter(app, embeddings, new LlmExtractionAdapter(extraction), policy);
  retriever = new MemoryRetriever(app, embeddings);
  confirmations = new ConfirmationStore(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function sessionFor(name: string): Promise<IdentityContext> {
  const session = `s-floor-${name}`;
  if (!sessions.has(session)) {
    sessions.add(session);
    // `closed`: bare én aktiv økt per person er tillatt, og skrivelaget krever ikke en aktiv økt
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1, $2, $3, 'closed', 'web', 'dev-floor')", [session, TENANT, OWNER]);
  }
  return identityFor(session);
}

let calls = 0;
/** ÉN modelltur i en tainted tur: eierens melding og modellens forslag gjennom den ekte executoren. */
async function suggest(identity: IdentityContext, words: string, args: Record<string, unknown>): Promise<{ status?: string }> {
  const gateway = new ToolGateway(app, policy, { name: "test", async get(ref: string) { return `value-for-${ref}`; } });
  const defs = memoryToolDefinitions(new MemorySearchTransport(retriever, writer));
  for (const tool of defs) gateway.register(tool);
  const turn = createTurnContext("web_chat", words);
  turn.taint.mark("untrusted_output:email.read_inbox");
  const executor = new MeshToolExecutor(gateway, identity, 20_000, surface, turn, { manifest: buildToolManifest(defs), confirmations });
  calls += 1;
  const result = await executor.execute({ tool_call_id: `c-${calls}`, tool_name: "suggest_memory", arguments: args, provider: "scripted", model: "m" }, { tenant_id: TENANT, idempotency_key: `k-floor-${calls}` });
  expect(result.success, JSON.stringify(result.output)).toBe(true);
  return result.output as { status?: string };
}

/** Samtalens skrivevei (betrodd kilde): lagrer episoden og kjører uttrekket (manus). */
async function ingest(identity: IdentityContext, text: string, candidates: Array<Record<string, unknown>> = []): Promise<void> {
  extraction.candidates = candidates;
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await writer.ingestText(identity, { kind: "conversation", ref: identity.session_id, trust: "trusted" }, text);
  } finally {
    quiet.mockRestore();
    extraction.candidates = [];
  }
}

const episodeLevel = async (session: IdentityContext, words: string): Promise<string | undefined> =>
  (await admin.query("SELECT sensitivity FROM memory_episodes WHERE tenant_id = $1 AND session_id = $2 AND content = $3", [TENANT, session.session_id, words])).rows[0]?.sensitivity as string | undefined;

/** Det en skymodell kunne fått: kontekstblokken (med nivåene den oppgir) og et søk gjennom skyfilteret. */
async function cloudView(identity: IdentityContext, marker: string) {
  const context = await retriever.contextWithMeta(identity, marker);
  const hits = (await retriever.search(identity, { spaces: ["personal"], query: marker })).filter((h) => h.content.includes(marker));
  const screened = screenToolResultForCloud({ tool_call_id: "x", tool_name: "search_my_memory", source: "memory.search", success: true, output: hits, execution_id: "e", at: new Date().toISOString() }, "search_my_memory");
  const contextToCloud = context.text.includes(marker) && classifyContentSensitivity({ texts: [], memory_sensitivities: context.sensitivities }).sensitivity !== "SECRET_RESTRICTED";
  return { hits: hits.length, withheld: screened.withheld, contextToCloud, searchToCloud: JSON.stringify(screened.result.output).includes(marker) };
}

/** En pool der transaksjonen som har kjørt en spørring med `marker` venter ved COMMIT til porten åpnes (for å tvinge en bestemt rekkefølge mellom to skrivinger). */
function pausingPool(marker: string, reached: () => void, gate: Promise<void>): pg.Pool {
  const connect = async () => {
    const client = await app.connect();
    let marked = false;
    return {
      query: async (text: string, values?: unknown[]) => {
        if (text.includes(marker)) marked = true;
        if (text === "COMMIT" && marked) {
          reached();
          await gate;
        }
        return client.query(text, values);
      },
      release: () => client.release()
    };
  };
  return { connect, query: (text: string, values?: unknown[]) => app.query(text, values) } as unknown as pg.Pool;
}

const forget = async (identity: IdentityContext, needle: string): Promise<void> => {
  const rows = (await admin.query("SELECT memory_item_id FROM memory_items WHERE tenant_id = $1 AND status = 'active' AND position($2 in content) > 0", [TENANT, needle])).rows as Array<{ memory_item_id: string }>;
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) await writer.invalidate(identity, "personal", row.memory_item_id, "owner_negation");
};

describe("episoden får minst faktumets nivå", () => {
  it("vanlig rekkefølge (samtalen lagrer først, forslaget kommer etter): episoden heves, og etter «glem» går den ikke til skyen", async () => {
    const identity = await sessionFor("vanlig");
    const words = "husk at jeg tar Blåkapsel om morgenen";
    // teksten alene er ikke følsom: uten hevingen ville episoden gått til skyen
    expect(itemSensitivity("personal", { subject: "", content: words })).toBe("normal");
    await ingest(identity, words);
    expect(await episodeLevel(identity, words)).toBe("normal");
    expect((await suggest(identity, words, { subject: "helse.medisin", content: words })).status).toBe("approved");
    expect(await episodeLevel(identity, words)).toBe("special");
    await forget(identity, "Blåkapsel");
    const view = await cloudView(identity, "Blåkapsel");
    expect(view).toMatchObject({ contextToCloud: false, searchToCloud: false });
    expect(view.hits).toBeGreaterThan(0);
    expect(view.withheld).toBe(view.hits);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND session_id = $2 AND type = 'memory.episode_floor'", [TENANT, identity.session_id])).rows[0].n).toBe(1);
  });

  it("motsatt rekkefølge (forslaget før episoden er lagret): episoden får nivået når den lagres", async () => {
    const identity = await sessionFor("motsatt");
    const words = "husk at jeg tar Gulkapsel om kvelden";
    expect((await suggest(identity, words, { subject: "helse.medisin", content: words })).status).toBe("approved");
    expect(await episodeLevel(identity, words)).toBeUndefined();
    await ingest(identity, words);
    expect(await episodeLevel(identity, words)).toBe("special");
    await forget(identity, "Gulkapsel");
    expect(await cloudView(identity, "Gulkapsel")).toMatchObject({ contextToCloud: false, searchToCloud: false });
  });

  it("gjentakelse av faktumet (ingen ny rad): episoden heves likevel", async () => {
    const identity = await sessionFor("gjentakelse");
    const words = "husk at jeg tar Rødkapsel til lunsj";
    expect((await suggest(identity, words, { subject: "eieren.lunsj", content: words })).status).toBe("approved");
    await ingest(identity, words);
    expect(await episodeLevel(identity, words)).toBe("normal");
    await suggest(identity, words, { subject: "helse.medisin", content: words });
    expect(await episodeLevel(identity, words)).toBe("special");
  });

  it("et forslag som havner i karantene gir episoden samme nivå (eieren kan godkjenne det senere)", async () => {
    const identity = await sessionFor("karantene");
    const words = "jeg tar Grønnkapsel om morgenen";
    await ingest(identity, words);
    expect((await suggest(identity, words, { subject: "helse.medisin", content: words })).status).toBe("quarantined");
    expect(await episodeLevel(identity, words)).toBe("special");
  });

  it("uttrekket fra samtalen: et strengt faktum hever episoden det kom fra, også når kandidaten går til karantene", async () => {
    const identity = await sessionFor("uttrekk");
    const sporbar = "Jeg tar Hvitkapsel hver morgen";
    await ingest(identity, sporbar, [candidate("helse.medisin", sporbar)]);
    expect(await episodeLevel(identity, sporbar)).toBe("special");
    const usporbar = "Jeg tar Brunkapsel hver kveld";
    await ingest(identity, usporbar, [candidate("helse.diagnose", "Eieren har en kronisk sykdom og går til fastlegen")]);
    expect((await admin.query("SELECT status, sensitivity FROM memory_items WHERE tenant_id = $1 AND content = 'Eieren har en kronisk sykdom og går til fastlegen'", [TENANT])).rows[0])
      .toEqual({ status: "quarantined", sensitivity: "special" });
    expect(await episodeLevel(identity, usporbar)).toBe("special");
  });

  it("«glem»-ytringen: episoden får det glemte faktumets nivå og går ikke til skyen; et ufarlig faktum hever ingenting", async () => {
    const identity = await sessionFor("glem-ytring");
    const said = "jeg tar Rosakapsel hver morgen";
    await ingest(identity, said, [candidate("helse.medisin", said)]);
    const forgetting = "glem det med Rosakapsel, det gjelder ikke lenger";
    expect(itemSensitivity("personal", { subject: "", content: forgetting })).toBe("normal");
    await ingest(identity, forgetting, [{ ...candidate("helse.medisin", said), op: "INVALIDATE" }]);
    expect((await admin.query("SELECT status FROM memory_items WHERE tenant_id = $1 AND content = $2", [TENANT, said])).rows[0]).toEqual({ status: "invalidated" });
    expect(await episodeLevel(identity, forgetting)).toBe("special");
    const view = await cloudView(identity, "Rosakapsel");
    expect(view).toMatchObject({ contextToCloud: false, searchToCloud: false });
    expect(view.withheld).toBe(view.hits);

    const plain = "jeg liker Sitrongele til frokost";
    await ingest(identity, plain, [candidate("eieren.frokost", plain)]);
    await ingest(identity, "glem det med Sitrongele", [{ ...candidate("eieren.frokost", plain), op: "INVALIDATE" }]);
    expect((await admin.query("SELECT status FROM memory_items WHERE tenant_id = $1 AND content = $2", [TENANT, plain])).rows[0]).toEqual({ status: "invalidated" });
    expect(await episodeLevel(identity, "glem det med Sitrongele")).toBe("normal");
  });

  it("andre episoder i økten og i andre økter berøres ikke", async () => {
    const identity = await sessionFor("andre");
    const other = await sessionFor("andre-okt");
    const tea = "jeg liker grønn te om morgenen";
    const words = "husk at jeg tar Lillakapsel om natten";
    await ingest(identity, tea);
    await ingest(identity, words);
    await ingest(other, words);
    await suggest(identity, words, { subject: "helse.medisin", content: words });
    expect(await episodeLevel(identity, words)).toBe("special");
    expect(await episodeLevel(identity, tea)).toBe("normal");
    expect(await episodeLevel(other, words)).toBe("normal");
  });

  it("nivået senkes aldri: en episode som er strengere enn faktumet beholder nivået sitt", async () => {
    const identity = await sessionFor("senkes-ikke");
    const words = "husk at legen ga meg en diagnose og at jeg drikker kamillete";
    await ingest(identity, words);
    expect(await episodeLevel(identity, words)).toBe("special");
    await writer.propose(identity, { subject: "eieren.te", content: "Jeg drikker kamillete", owner_stated: true, sensitivity_floor: "sensitive" });
    expect(await episodeLevel(identity, words)).toBe("special");
  });

  // Samtidighet: uttrekket (episoden) og modellens forslag skrives parallelt. Uten en felles lås kan begge lese før den andre har skrevet ferdig, og ordene blir stående som «normal».
  it.each([
    ["faktumet holdes igjen etter at det har lett etter episoder", "ORDER BY observed_at DESC LIMIT 50", "Blåtablett", "propose"],
    ["episoden holdes igjen etter at den har lett etter fakta", "s.ref = ANY", "Gultablett", "ingest"]
  ])("samtidig: %s", async (_name, marker, medicine, first) => {
    const identity = await sessionFor(`samtidig-${first}`);
    const words = `husk at jeg tar ${medicine} om morgenen`;
    let reached = (): void => undefined;
    let release = (): void => undefined;
    const atCommit = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held = new MemoryWriter(pausingPool(marker, reached, gate), new LocalHashEmbedding(), new LlmExtractionAdapter(extraction), policy);
    const propose = (by: MemoryWriter) => by.propose(identity, { subject: "helse.medisin", content: words, owner_stated: true });
    const hear = (by: MemoryWriter) => by.ingestText(identity, { kind: "conversation", ref: identity.session_id, trust: "trusted" }, words);
    const one = first === "propose" ? propose(held) : hear(held);
    await atCommit;
    const two = first === "propose" ? hear(writer) : propose(writer);
    await new Promise((resolve) => setTimeout(resolve, 400));
    release();
    await Promise.all([one, two]);
    expect(await episodeLevel(identity, words)).toBe("special");
  });

  it("et sensitivt (ikke strengt) faktum hever en vanlig episode til sensitiv", async () => {
    const identity = await sessionFor("sensitiv");
    const words = "husk at kaffen min står på benken";
    await ingest(identity, words);
    await writer.propose(identity, { subject: "eieren.kaffe", content: "kaffen min står på benken", owner_stated: true, sensitivity_floor: "sensitive" });
    expect(await episodeLevel(identity, words)).toBe("sensitive");
  });
});
