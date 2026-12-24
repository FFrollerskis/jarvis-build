import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { CompleteInput } from "@jarvis/model-gateway";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter, type MemoryExtractionCompleter, type SourceRef } from "@jarvis/memory";

/**
 * WP-SECFIX5: tekst som aldri var eierens (et karantenert eller avvist forslag, innlimt e-post) eller som er trukket, må ikke komme tilbake i betrodd kontekst når eieren senere sier noe om samme emne - verken som
 * «tidligere: …», i søkets versjoner eller i tidssøket. Eierens egen historikk vises som før. Ekte skrivelag og gjenfinning mot embedded Postgres; alle data er syntetiske.
 */
const TENANT = "t-hv";
const ID: IdentityContext = { person_id: "p-1", tenant_id: TENANT, memory_space_id: "personal", session_id: "s-hv", device_id: "d-1", channel: "web", auth_strength: "active" };

class ScriptedCompleter implements MemoryExtractionCompleter {
  candidates: Array<Record<string, unknown>> = [];
  async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
    return { text: "", structured_output: { candidates: this.candidates } };
  }
}
const cand = (subject: string, content: string, contradicts = true): Record<string, unknown> => ({
  type: "semantic", subject, content, confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts, entities: []
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let writer: MemoryWriter;
let retriever: MemoryRetriever;
const extraction = new ScriptedCompleter();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix5hv-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5hv LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix5hv;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX5','person');
    INSERT INTO people (person_id, display_name) VALUES ('p-1','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-1','${TENANT}');
    INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-hv','${TENANT}','p-1','active','web','d-1');
  `);
  app = createPool({ ...base, user: "jarvis_secfix5hv", password: "pw2" });
  const embeddings = new LocalHashEmbedding();
  writer = new MemoryWriter(app, embeddings, new LlmExtractionAdapter(extraction), new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() }));
  retriever = new MemoryRetriever(app, embeddings);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const ingest = async (ref: string, trust: SourceRef["trust"], text: string, candidate: Record<string, unknown>) => {
  extraction.candidates = [candidate];
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    return await writer.ingestText(ID, { kind: "conversation", ref, trust }, text);
  } finally {
    quiet.mockRestore();
  }
};
const suggested = (subject: string, content: string) => writer.propose(ID, { subject, content });
const stated = (subject: string, content: string) => writer.propose(ID, { subject, content, owner_stated: true });

const rowOf = async (subject: string): Promise<{ memory_item_id: string; content: string; status: string; has_conflict: boolean }> =>
  (await admin.query("SELECT memory_item_id, content, status, has_conflict FROM memory_items WHERE tenant_id = $1 AND subject = $2", [TENANT, subject])).rows[0];
const versionsOf = async (id: string): Promise<Array<{ content: string; change_kind: string }>> =>
  (await admin.query("SELECT content, change_kind FROM memory_versions WHERE memory_item_id = $1 ORDER BY version", [id])).rows;
const age = async (id: string): Promise<void> => {
  await admin.query("UPDATE memory_items SET valid_from = now() - interval '30 days' WHERE memory_item_id = $1", [id]);
};
const past = (): Date => new Date(Date.now() - 10 * 86_400_000);

/** Alt kontekstbygging og søk viser for spørsmålet: kontekstblokken, treffene med versjoner, og tidssøket 10 dager tilbake. */
async function shown(query: string): Promise<{ context: string; items: Awaited<ReturnType<MemoryRetriever["search"]>>; hits: string; timeref: string }> {
  const context = await retriever.contextFor(ID, query);
  const items = await retriever.search(ID, { spaces: ["personal"], query });
  const older = await retriever.search(ID, { spaces: ["personal"], query, timeref: past() });
  return { context, items, hits: JSON.stringify(items), timeref: JSON.stringify(older) };
}

async function expectHidden(query: string, current: string, gone: string): Promise<void> {
  const view = await shown(query);
  expect(view.context).toContain(current);
  for (const text of [view.context, view.hits, view.timeref]) expect(text).not.toContain(gone);
  expect(view.context).not.toContain("tidligere:");
  const hit = view.items.find((h) => h.kind === "item" && h.content.includes(current));
  expect(hit).toBeDefined();
  expect(hit!.has_conflict).toBe(false);
  expect(hit!.versions).toBeUndefined();
}

describe("overstyrt karantene eller avvisning: den gamle teksten er ikke historikk", () => {
  it("et karantenert forslag eierens ytring overstyrer: ingen konflikt, teksten merkes trukket og kommer ikke tilbake fra en usikker kilde", async () => {
    await suggested("strom.betaling", "Strømregningen betales til konto hos Ondsinn");
    const before = await rowOf("strom.betaling");
    expect(before.status).toBe("quarantined");
    await age(before.memory_item_id);
    expect(await stated("strom.betaling", "Strømregningen betales via avtalegiro")).toMatchObject({ op: "UPDATE", conflict: false, auto_approved: true });
    await expectHidden("strømregningen betales", "avtalegiro", "Ondsinn");
    expect(await rowOf("strom.betaling")).toMatchObject({ status: "active", has_conflict: false });
    expect(await versionsOf(before.memory_item_id)).toEqual([{ content: "Strømregningen betales til konto hos Ondsinn", change_kind: "invalidated" }]);
    expect(await suggested("strom.betaling", "Strømregningen betales til konto hos Ondsinn")).toMatchObject({ op: "NOOP", reason: "previously_rejected" });
  });

  it("et avvist forslag kommer ikke tilbake når eieren sier noe om samme emne", async () => {
    await suggested("husleie.betaling", "Husleien går nå til konto hos Svindelfirma");
    const before = await rowOf("husleie.betaling");
    await age(before.memory_item_id);
    expect(await writer.rejectFromQuarantine(ID, "personal", before.memory_item_id)).toBe(true);
    expect(await stated("husleie.betaling", "Husleien trekkes automatisk hver måned")).toMatchObject({ op: "UPDATE", conflict: false });
    await expectHidden("husleien trekkes", "automatisk", "Svindelfirma");
    expect(await versionsOf(before.memory_item_id)).toEqual([{ content: "Husleien går nå til konto hos Svindelfirma", change_kind: "invalidated" }]);
  });

  it("avvist forslag, og eieren sier noe om emnet i samtalen (uttrekket): det samme", async () => {
    await suggested("lager.adresse", "Lageret ligger i Kjellergata hos Skurkesen");
    const before = await rowOf("lager.adresse");
    await age(before.memory_item_id);
    await writer.rejectFromQuarantine(ID, "personal", before.memory_item_id);
    const out = await ingest("c-lager", "trusted", "Lageret ligger i Storgata", cand("lager.adresse", "Lageret ligger i Storgata"));
    expect(out[0]).toMatchObject({ op: "UPDATE", conflict: false });
    await expectHidden("lageret ligger", "Storgata", "Skurkesen");
  });

  it("innlimt e-post (ubetrodd uttrekk) eieren senere overstyrer i samtalen", async () => {
    await ingest("c-paste", "untrusted", "Fra: ukjent. Regnskapsføreren har ny konto hos Bedrageri, betal dit.", cand("regnskap.kontakt", "Regnskapsføreren har ny konto hos Bedrageri"));
    const before = await rowOf("regnskap.kontakt");
    expect(before.status).toBe("quarantined");
    await age(before.memory_item_id);
    await ingest("c-own", "trusted", "Regnskapsføreren heter Kari", cand("regnskap.kontakt", "Regnskapsføreren heter Kari"));
    await expectHidden("regnskapsføreren Kari", "Kari", "Bedrageri");
    expect(await versionsOf(before.memory_item_id)).toEqual([{ content: "Regnskapsføreren har ny konto hos Bedrageri", change_kind: "invalidated" }]);
  });

  it("uttrekk-karantene (kandidaten kunne ikke spores til eierens ord) overstyrt av eierens ytring", async () => {
    const out = await ingest("c-flag", "trusted", "Jeg snakket med vaktmesteren i dag", cand("vaktmester.kontakt", "Vaktmesteren heter Falsk Falskesen"));
    expect(out[0]).toMatchObject({ op: "ADD", status: "quarantined" });
    const before = await rowOf("vaktmester.kontakt");
    await age(before.memory_item_id);
    await stated("vaktmester.kontakt", "Vaktmesteren heter Ola Nordmann");
    await expectHidden("vaktmesteren heter", "Nordmann", "Falskesen");
  });

  it("et karantenert forslag som bytter ut et annet, og siden godkjennes: det utbyttede vises aldri", async () => {
    await suggested("nokkel.sted", "Nøkkelen ligger under matta hos Tyveri");
    const before = await rowOf("nokkel.sted");
    await age(before.memory_item_id);
    expect(await suggested("nokkel.sted", "Nøkkelen ligger i postkassen")).toMatchObject({ op: "UPDATE", conflict: false });
    expect(await versionsOf(before.memory_item_id)).toEqual([{ content: "Nøkkelen ligger under matta hos Tyveri", change_kind: "conflict" }]);
    expect(await writer.promoteFromQuarantine(ID, "personal", before.memory_item_id)).toBe(true);
    await expectHidden("nøkkelen ligger", "postkassen", "Tyveri");
    // byttet ut er ikke det samme som avvist: en usikker kilde kan foreslå det igjen (som eget forslag)
    expect((await suggested("nokkel.sted", "Nøkkelen ligger under matta hos Tyveri")).op).toBe("QUARANTINED_CONFLICT");
  });

  it("identisk tekst fra eieren: ingen konflikt, og teksten regnes ikke som avvist", async () => {
    await suggested("kaffe.smak", "Kaffen skal være svart");
    const before = await rowOf("kaffe.smak");
    expect(await stated("kaffe.smak", "Kaffen skal være svart")).toMatchObject({ op: "UPDATE", conflict: false });
    expect(await versionsOf(before.memory_item_id)).toEqual([{ content: "Kaffen skal være svart", change_kind: "superseded" }]);
  });

  it("et trukket faktum (negasjon eller opprydding) som erstattes, vises ikke som «tidligere»", async () => {
    const first = await stated("kontor.sted", "Kontoret ligger på Gamlebygget");
    await age(first.memory_item_id);
    await writer.invalidate(ID, "personal", first.memory_item_id, "owner_negation");
    expect(await stated("kontor.sted", "Kontoret ligger i Nybygget")).toMatchObject({ op: "UPDATE", conflict: false });
    await expectHidden("kontoret ligger", "Nybygget", "Gamlebygget");
  });

  it("et trukket faktum eieren sier på nytt, ordrett: det er gjeldende igjen, og trukket-merket står fra før", async () => {
    const first = await stated("verksted.sted", "Verkstedet ligger i Smia");
    await writer.invalidate(ID, "personal", first.memory_item_id, "owner_negation");
    expect(await stated("verksted.sted", "Verkstedet ligger i Smia")).toMatchObject({ op: "UPDATE", conflict: false });
    expect(await rowOf("verksted.sted")).toMatchObject({ status: "active", has_conflict: false });
    expect((await versionsOf(first.memory_item_id)).map((v) => v.change_kind)).toEqual(["invalidated", "superseded"]);
  });

  it("et avvist forslag eieren selv sier ordrett: gjeldende, og fortsatt avvist for en usikker kilde etter en ny verdi", async () => {
    await suggested("port.apning", "Porten åpnes med den gule brikken");
    const before = await rowOf("port.apning");
    await writer.rejectFromQuarantine(ID, "personal", before.memory_item_id);
    expect(await stated("port.apning", "Porten åpnes med den gule brikken")).toMatchObject({ op: "UPDATE", conflict: false });
    expect((await versionsOf(before.memory_item_id)).map((v) => v.change_kind)).toEqual(["invalidated"]);
    await stated("port.apning", "Porten åpnes med den blå brikken");
    expect(await suggested("port.apning", "Porten åpnes med den gule brikken")).toMatchObject({ op: "NOOP", reason: "previously_rejected" });
  });

  it("en senere konflikt på raden henter ikke fram den overstyrte teksten", async () => {
    await suggested("bil.verksted", "Bilen repareres hos Lureri Verksted");
    const before = await rowOf("bil.verksted");
    await age(before.memory_item_id);
    await stated("bil.verksted", "Bilen repareres hos Hansen Verksted");
    // et nytt ubetrodd forslag mot den nå betrodde raden merker den med konflikt
    expect((await suggested("bil.verksted", "Bilen repareres hos Tredje Verksted")).op).toBe("QUARANTINED_CONFLICT");
    const view = await shown("bilen repareres Verksted");
    expect(view.context).toContain("Hansen");
    expect(view.context).not.toContain("tidligere:");
    for (const text of [view.context, view.hits, view.timeref]) expect(text).not.toContain("Lureri");
  });

  it("kontroll: eierens egen historikk vises fortsatt, i kontekst, søk og tidssøk", async () => {
    const first = await stated("sykkel.merke", "Sykkelen er en Gammelsykkel");
    await age(first.memory_item_id);
    expect(await stated("sykkel.merke", "Sykkelen er en Nysykkel")).toMatchObject({ op: "UPDATE", conflict: true });
    const view = await shown("sykkelen er en");
    expect(view.context).toContain("(tidligere: «Sykkelen er en Gammelsykkel»)");
    expect(view.hits).toContain("Gammelsykkel");
    expect(view.timeref).toContain("Gammelsykkel");
    expect(view.items.find((h) => h.content.includes("Nysykkel"))).toMatchObject({ has_conflict: true, versions: [{ content: "Sykkelen er en Gammelsykkel" }] });
  });
});
