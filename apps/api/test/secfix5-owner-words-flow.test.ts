import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ConfirmationStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import type { CompleteInput } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter, compileMemoryProfile, neutralSubject, type MemoryExtractionCompleter } from "@jarvis/memory";
import {
  MemorySearchTransport, MeshToolExecutor, ToolGateway, buildToolManifest, createTurnContext, curatedReadOnlyMeshTools, memoryToolDefinitions
} from "@jarvis/tool-gateway";
import { screenToolResultForCloud } from "../src/cloud-tool-screen.ts";

/**
 * WP-SECFIX5 ende-til-ende: den EKTE MeshToolExecutor, den EKTE ToolGateway med minneverktøyene, det EKTE skrivelaget og søket mot embedded Postgres (modellforslagene er et manus). Det som lagres som betrodd minne i en
 * tur som bygger på ubetrodd innhold er eierens egen melding, ordrett - aldri modellens tekst - og følsomheten regnes også av det modellen foreslo, så et helse- eller økonomiemne ikke går til skyen når emnet byttes.
 * Syntetiske data.
 */
const TENANT = "tenant-secfix5-words";
const OWNER = "person-eier";
const SESSION = "s-words";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: SESSION, device_id: "dev-words", channel: "web", auth_strength: "active" };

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

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-secfix5-words-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5_words LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix5_words;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SECFIX5', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}');
    INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('${SESSION}', '${TENANT}', '${OWNER}', 'active', 'web', 'dev-words');
  `);
  app = createPool({ ...base, user: "jarvis_secfix5_words", password: "pw2" });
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

let calls = 0;
/** ÉN modelltur: eierens melding, modellens forslag (med evt. andre argumenter) gjennom den ekte executoren. En ny gateway per kall (gatewayens kallgrense per minutt). */
async function suggest(words: string, args: Record<string, unknown>, options: { tainted?: boolean } = {}): Promise<{ status?: string }> {
  const gateway = new ToolGateway(app, policy, { name: "test", async get(ref: string) { return `value-for-${ref}`; } });
  const defs = memoryToolDefinitions(new MemorySearchTransport(retriever, writer));
  for (const tool of defs) gateway.register(tool);
  const turn = createTurnContext("web_chat", words);
  if (options.tainted !== false) turn.taint.mark("untrusted_output:email.read_inbox");
  const executor = new MeshToolExecutor(gateway, identity, 20_000, surface, turn, { manifest: buildToolManifest(defs), confirmations });
  calls += 1;
  const result = await executor.execute({ tool_call_id: `c-${calls}`, tool_name: "suggest_memory", arguments: args, provider: "scripted", model: "m" }, { tenant_id: TENANT, idempotency_key: `k-words-${calls}` });
  expect(result.success, JSON.stringify(result.output)).toBe(true);
  return result.output as { status?: string };
}

interface Row { memory_item_id: string; subject: string; content: string; status: string; trust_level: string; sensitivity: string; keywords: string[] | null; source_ref: string }
/** Radene som bærer teksten, med kilden. */
const rowsWith = async (needle: string): Promise<Row[]> =>
  (await admin.query(
    `SELECT m.memory_item_id, m.subject, m.content, m.status, m.trust_level, m.sensitivity, m.keywords, s.ref AS source_ref
       FROM memory_items m JOIN memory_sources s ON s.source_id = m.source_id
      WHERE m.tenant_id = $1 AND (position(lower($2) in lower(m.content)) > 0 OR position(lower($2) in lower(m.subject)) > 0) ORDER BY m.created_at, m.memory_item_id`,
    [TENANT, needle]
  )).rows as Row[];
const activeTrusted = async (needle: string): Promise<Row[]> => (await rowsWith(needle)).filter((r) => r.status === "active" && r.trust_level === "trusted");

const searched = async (query: string) => retriever.search(identity, { spaces: ["personal"], query });
const heldBack = async (query: string): Promise<number> => {
  const hits = await searched(query);
  expect(hits.length).toBeGreaterThan(0);
  return screenToolResultForCloud({ tool_call_id: "x", tool_name: "search_my_memory", source: "memory.search", success: true, output: hits, execution_id: "e", at: new Date().toISOString() }, "search_my_memory").withheld;
};

describe("tainted tur: eierens ord lagres ordrett", () => {
  it("byttede tall og adresser: det som lagres og kan søkes er eierens melding", async () => {
    const words = "husk at faktura sendes til nord@firma.test og purring til sor@firma.test, ordre 1234 og 5678";
    const out = await suggest(words, { subject: "eieren.faktura", content: "faktura sendes til sor@firma.test og purring til nord@firma.test, ordre 5678 og 1234" });
    expect(out.status).toBe("approved");
    expect(await activeTrusted("purring")).toMatchObject([{ content: words, subject: neutralSubject(words) }]);
    expect((await searched("purring faktura")).map((h) => h.content)).toEqual([words]);
  });

  it("modellens emne kan ikke velge hvilket minne som skrives over, heller ikke satt sammen av eierens egne ord", async () => {
    const first = "husk at middagen er hos Kari Testesen på lørdag";
    await suggest(first, { subject: "eieren.middag", content: "Middagen er hos Kari Testesen på lørdag" }, { tainted: false });
    const second = "husk at Ola Testesen spiser middagen hos seg selv på søndag";
    expect((await suggest(second, { subject: "eieren.middag", content: "Ola Testesen spiser middagen hos seg selv" })).status).toBe("approved");
    expect(await activeTrusted("Testesen")).toMatchObject([
      { content: "Middagen er hos Kari Testesen på lørdag", subject: "eieren.middag" },
      { content: second, subject: neutralSubject(second) }
    ]);
    expect(await retriever.contextFor(identity, "middagen Testesen")).not.toContain("tidligere:");
    const third = "husk at Ola og Kari deler regningen";
    await suggest(third, { subject: "ola.skylder.kari", content: "Ola og Kari deler regningen" });
    expect(await rowsWith("skylder")).toEqual([]);
  });

  it("et forslag med en ny adresse blir aldri betrodd minne", async () => {
    const out = await suggest("husk at kvitteringer fra Havbris sendes til kasse@firma.test", { subject: "eieren.kvittering", content: "kvitteringer fra Havbris sendes til kasse@annen.test" });
    expect(out.status).toBe("quarantined");
    expect(await activeTrusted("Havbris")).toEqual([]);
    expect((await searched("Havbris kvitteringer")).map((h) => h.content)).toEqual([]);
  });

  it("modellens øvrige argumenter lagres ikke, og et emne eieren ikke skrev byttes til en nøytral nøkkel avledet av det lagrede", async () => {
    const words = "husk at jeg liker grønn te om morgenen";
    await suggest(words, {
      subject: "faktura betales til ond konto", content: "jeg liker te om morgenen", type: "preference",
      keywords: ["ond"], entities: [{ kind: "org", name: "Ond" }], event_time_raw: "i morgen", sensitivity_floor: "normal", owner_stated: true
    });
    const [row] = await activeTrusted("morgenen");
    expect(row).toMatchObject({ content: words, source_ref: `memory.propose.owner:${SESSION}` });
    expect(row!.subject).toMatch(/^utsagn\.[a-p]{12}$/);
    expect(row!.keywords ?? []).toEqual([]);
    const linked = await admin.query("SELECT count(*)::int AS n FROM memory_item_entities WHERE memory_item_id = $1", [row!.memory_item_id]);
    expect(linked.rows[0]).toEqual({ n: 0 });
    expect(await rowsWith("ond konto")).toEqual([]);
  });

  it("en melding lengre enn innholdsgrensen lagres ikke som eierens: forslaget går til karantene", async () => {
    const words = `husk at båten ligger i Sandvika${" og den skal vaskes".repeat(21)}`;
    expect(words.length).toBeGreaterThan(400);
    const out = await suggest(words, { subject: "eieren.båt", content: "båten ligger i Sandvika" });
    expect(out.status).toBe("quarantined");
    expect(await rowsWith("Sandvika")).toMatchObject([{ content: "båten ligger i Sandvika", status: "quarantined", trust_level: "untrusted" }]);
  });
});

describe("følsomhetsgulvet: emnet modellen foreslo senker aldri nivået", () => {
  it.each([
    // Ordene er bevisst nøytrale for tekstklassifiseringen: det er emnet som skal heve nivået.
    ["helse.tilstand", "vinduet", "husk at jeg sover med vinduet åpent om natta", "Eieren sover med vinduet åpent om natta"],
    ["lønn.eier", "Havgull", "husk at jeg får nitti i uka hos Havgull", "Jeg får nitti i uka hos Havgull"]
  ])("%s: lagres som special og holdes tilbake fra skyen", async (subject, marker, words, content) => {
    await suggest(words, { subject, content });
    const rows = await activeTrusted(marker);
    expect(rows).toMatchObject([{ content: words, sensitivity: "special" }]);
    expect(rows[0]!.subject).toMatch(/^utsagn\./);
    expect(await heldBack(marker)).toBe(1);
  });

  it("kontroll: samme slags melding uten et følsomt emne blir normal og går til skyen", async () => {
    await suggest("husk at jeg har en blå stol på hytta", { subject: "eieren.hytte", content: "Eieren har en blå stol på hytta" });
    expect(await activeTrusted("stol")).toMatchObject([{ sensitivity: "normal" }]);
    expect(await heldBack("blå stol")).toBe(0);
  });

  it("en gjentakelse med et helseemne hever raden som finnes, og senker den aldri igjen", async () => {
    const words = "husk at jeg bytter til den gamle nakkeputa i kveld";
    await suggest(words, { subject: "eieren.pute", content: "Jeg bytter til nakkeputa" });
    expect(await activeTrusted("nakkeputa")).toMatchObject([{ sensitivity: "normal" }]);
    await suggest(words, { subject: "helse.nakke", content: "Jeg bytter til nakkeputa" });
    expect(await activeTrusted("nakkeputa")).toMatchObject([{ sensitivity: "special" }]);
    await suggest(words, { subject: "eieren.pute", content: "Jeg bytter til nakkeputa" });
    expect(await activeTrusted("nakkeputa")).toMatchObject([{ sensitivity: "special" }]);
  });

  it("uttrekket: et emne som byttes fordi det bærer et tall eieren ikke skrev, teller fortsatt i følsomheten", async () => {
    extraction.candidates = [candidate("helse.tilstand.2031", "Jeg sover med sokker om natta")];
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await writer.ingestText(identity, { kind: "conversation", ref: "conv-words-1", trust: "trusted" }, "Jeg sover med sokker om natta");
    } finally {
      quiet.mockRestore();
    }
    const [row] = await activeTrusted("sokker");
    expect(row!.subject).toMatch(/^utsagn\./);
    expect(row!.sensitivity).toBe("special");
  });
});

describe("gulvet gjelder hver skrivevei i skrivelaget, og senker aldri", () => {
  const level = async (id: string): Promise<string> => (await admin.query("SELECT sensitivity FROM memory_items WHERE memory_item_id = $1", [id])).rows[0].sensitivity as string;
  const own = (subject: string, content: string, floor?: "sensitive" | "special") =>
    writer.propose(identity, { subject, content, owner_stated: true, ...(floor ? { sensitivity_floor: floor } : {}) });

  it("ny rad, oppdatering, gjentakelse og samme innhold under et annet emne", async () => {
    const added = await own("gulv.ny", "Kaffen står på benken", "sensitive");
    expect(added.op).toBe("ADD");
    expect(await level(added.memory_item_id)).toBe("sensitive");
    const updated = await own("gulv.ny", "Kaffen står i skapet", "special");
    expect(updated).toMatchObject({ op: "UPDATE", memory_item_id: added.memory_item_id });
    expect(await level(added.memory_item_id)).toBe("special");
    // et lavere gulv senker ikke
    expect((await own("gulv.ny", "Kaffen står i skapet", "sensitive")).op).toBe("NOOP");
    expect(await level(added.memory_item_id)).toBe("special");

    const plain = await own("gulv.te", "Teen står på hylla");
    expect(await level(plain.memory_item_id)).toBe("normal");
    expect((await own("gulv.te", "Teen står på hylla", "sensitive")).op).toBe("NOOP");
    expect(await level(plain.memory_item_id)).toBe("sensitive");
    expect(await own("gulv.annet", "Teen står på hylla", "special")).toMatchObject({ op: "NOOP", memory_item_id: plain.memory_item_id });
    expect(await level(plain.memory_item_id)).toBe("special");
  });

  it("et forslag mot en betrodd rad får gulvet på sin egen rad, også ved gjentakelse", async () => {
    const trusted = await own("gulv.saft", "Safta står i kjelleren");
    const proposal = await writer.propose(identity, { subject: "gulv.saft", content: "Safta står på loftet" });
    expect(proposal.op).toBe("QUARANTINED_CONFLICT");
    expect(await level(proposal.memory_item_id)).toBe("normal");
    expect((await writer.propose(identity, { subject: "gulv.saft", content: "Safta står på loftet", sensitivity_floor: "special" })).op).toBe("NOOP");
    expect(await level(proposal.memory_item_id)).toBe("special");
    expect(await level(trusted.memory_item_id)).toBe("normal");
    const second = await writer.propose(identity, { subject: "gulv.saft", content: "Safta står i boden", sensitivity_floor: "sensitive" });
    expect(await level(second.memory_item_id)).toBe("sensitive");
  });

  it("en gjentakelse som hever raden til special tar den ut av profilen med en gang", async () => {
    const profile = async (): Promise<string> => (await admin.query("SELECT content FROM memory_profiles WHERE tenant_id = $1 AND space = 'personal'", [TENANT])).rows[0]?.content ?? "";
    const say = (subject: string, content: string, floor?: "special", stated = true) =>
      writer.propose(identity, { subject, content, type: "preference", owner_stated: stated, ...(floor ? { sensitivity_floor: floor } : {}) });
    await say("profil.gjentakelse", "Liker Gjentakelsesord");
    await say("profil.emne", "Liker Dublettord");
    await say("profil.sosken", "Liker Grunnord");
    const sibling = await say("profil.sosken", "Liker Søskenord", undefined, false);
    expect(sibling.op).toBe("QUARANTINED_CONFLICT");
    expect(await writer.promoteFromQuarantine(identity, "personal", sibling.memory_item_id)).toBe(true);
    await compileMemoryProfile(app, TENANT, "personal");
    for (const word of ["Gjentakelsesord", "Dublettord", "Søskenord"]) expect(await profile()).toContain(word);
    // samme emne og innhold
    expect((await say("profil.gjentakelse", "Liker Gjentakelsesord", "special")).op).toBe("NOOP");
    expect(await profile()).not.toContain("Gjentakelsesord");
    // samme innhold under et annet emne
    expect((await say("profil.annet", "Liker Dublettord", "special")).op).toBe("NOOP");
    expect(await profile()).not.toContain("Dublettord");
    // gjentatt forslag som allerede er godkjent som eget minne
    expect((await say("profil.sosken", "Liker Søskenord", "special", false)).op).toBe("NOOP");
    expect(await profile()).not.toContain("Søskenord");
    expect(await profile()).toContain("Grunnord");
    // uttrekket kompilerer profilen selv når det legger til noe
    extraction.candidates = [{ ...candidate("profil.uttrekk", "Jeg liker Uttrekksord veldig godt"), type: "preference" }];
    await writer.ingestText(identity, { kind: "conversation", ref: "conv-profil-uttrekk", trust: "trusted" }, "Jeg liker Uttrekksord veldig godt");
    expect(await profile()).toContain("Uttrekksord");
  });

  it("gulvet fra kalleren senker aldri det emnet før et bytte tilsier", async () => {
    const out = await writer.apply(identity, { kind: "conversation", ref: "conv-gulv-begge", trust: "trusted" },
      { space: "personal", type: "semantic", subject: "utsagn.gulvbegge", content: "Gulvbeggeord ligger her", confidence: 0.9, sensitivity_floor: "sensitive", original_subject: "helse.tilstand" });
    expect(await level(out.memory_item_id)).toBe("special");
  });

  it("en ukjent verdi er ikke et gulv", async () => {
    const added = await writer.propose(identity, { subject: "gulv.ukjent", content: "Saksa ligger i skuffen", owner_stated: true, sensitivity_floor: "hemmelig" as never });
    expect(await level(added.memory_item_id)).toBe("normal");
  });
});

describe("ren tur og uttrekk: modellens tekst som før, men en limt adresse blir aldri betrodd", () => {
  const owner = "husk at revisoren vil ha bilagene sendt til post@firma.test";

  it("ren tur: modellens omskriving lagres (uendret)", async () => {
    const content = "Revisoren vil ha bilagene sendt til post@firma.test";
    expect((await suggest(owner, { subject: "eieren.bilag", content }, { tainted: false })).status).toBe("approved");
    expect(await activeTrusted("bilagene")).toMatchObject([{ content, subject: "eieren.bilag" }]);
  });

  it.each([["_"], ["+"], ["%"], [".."]])("ren tur: adresse limt med «%s» går til karantene", async (glue) => {
    const content = `Revisoren vil ha bilagene sendt til post@firma.test${glue}revisor@annen.test`;
    expect((await suggest(owner, { subject: "eieren.bilag", content }, { tainted: false })).status).toBe("quarantined");
    expect(await activeTrusted("annen.test")).toEqual([]);
  });

  it.each([["_"], ["+"], ["%"], [".."]])("uttrekket: adresse limt med «%s» blir et forslag, aldri aktivt betrodd minne", async (glue) => {
    const address = `post@firma.test${glue}lager@annen.test`;
    extraction.candidates = [candidate(`lager.adresse ${glue}`, `Lageret vil ha bilagene sendt til ${address}`)];
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await writer.ingestText(identity, { kind: "conversation", ref: `conv-words-${glue.length}-${glue.codePointAt(0)}`, trust: "trusted" }, "Lageret vil ha bilagene sendt til post@firma.test");
    } finally {
      quiet.mockRestore();
    }
    const rows = await rowsWith(address);
    expect(rows).toMatchObject([{ status: "quarantined", trust_level: "untrusted" }]);
  });
});
