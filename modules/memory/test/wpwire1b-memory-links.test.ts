import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, type ExtractionAdapter, type MemoryCandidate, type SourceRef } from "@jarvis/memory";
import { MAX_CO_MENTION_PAIRS, MAX_RELATED_LINKS, coMentionPairs, coMentionRelationId } from "../src/memory-links.ts";

/**
 * WP-WIRE1b (funn 2): minnegrafen (`memory_links`, `relations`) skrives av `MemoryWriter` KUN med opsjonen `links`, i samme transaksjon, deterministisk og uten modellkall. Alt mot ekte (embedded) Postgres
 * med en NOSUPERUSER-rolle (RLS gjelder). Hvert scenario får sin egen tenant, så søk og tellinger aldri blander seg. Syntetiske data.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
let retriever: MemoryRetriever;
const embeddings = new LocalHashEmbedding();

const FACTS = new Map<string, Array<Partial<MemoryCandidate> & { content: string; subject: string }>>();
const extractor: ExtractionAdapter = {
  async extract(text, who) {
    return (FACTS.get(text) ?? []).map((c) => ({ type: "semantic" as const, confidence: 0.9, ...c, space: who.memory_space_id as MemorySpace }));
  }
};

interface World { tenant: string; linked: MemoryWriter; plain: MemoryWriter }
let sequence = 0;

/** Egen person-tenant med to personer (p1/p2), rommene personal og business, og én kanal/økt per person. */
async function world(): Promise<World> {
  const tenant = `tenant-wire1b-${++sequence}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
  for (const space of ["personal", "business"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
  for (const person of ["p1", "p2"]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, tenant]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${tenant}-${person}`, tenant, person]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`ses-${tenant}-${person}`, tenant, person, `dev-${tenant}-${person}`]);
  }
  return {
    tenant,
    linked: new MemoryWriter(app, embeddings, extractor, policy, { links: true }),
    plain: new MemoryWriter(app, embeddings, extractor, policy)
  };
}

const identity = (tenant: string, person = "p1", space: MemorySpace = "personal"): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: space, session_id: `ses-${tenant}-${person}`, device_id: `dev-${tenant}-${person}`, channel: "web", auth_strength: "active"
});
const conversation = (tenant: string, person = "p1"): SourceRef => ({ kind: "conversation", ref: `ses-${tenant}-${person}`, trust: "internal" });

/** Én eierytring med manus for hva uttrekket foreslår. */
async function say(writer: MemoryWriter, tenant: string, text: string, facts: Array<Partial<MemoryCandidate> & { content: string; subject: string }>, person = "p1", source: SourceRef = conversation(tenant, person), space: MemorySpace = "personal") {
  FACTS.set(text, facts);
  return writer.ingestText(identity(tenant, person, space), source, text);
}

interface Link { from_item_id: string; to_item_id: string; kind: string; space: string; created_by: string; score: number }
const links = async (tenant: string): Promise<Link[]> => (await admin.query("SELECT from_item_id, to_item_id, kind, space, created_by, score FROM memory_links WHERE tenant_id = $1 ORDER BY kind, from_item_id, to_item_id", [tenant])).rows as Link[];
interface Rel { relation_id: string; from_entity: string; to_entity: string; kind: string; space: string; source_id: string }
const relations = async (tenant: string): Promise<Rel[]> => (await admin.query("SELECT relation_id, from_entity, to_entity, kind, space, source_id FROM relations WHERE tenant_id = $1 ORDER BY relation_id", [tenant])).rows as Rel[];
const itemId = async (tenant: string, content: string): Promise<string> => (await admin.query("SELECT memory_item_id FROM memory_items WHERE tenant_id = $1 AND content = $2", [tenant, content])).rows[0].memory_item_id as string;
const entityName = async (id: string): Promise<string> => (await admin.query("SELECT name FROM entities WHERE entity_id = $1", [id])).rows[0].name as string;
const search = async (tenant: string, query: string, space: MemorySpace = "personal") => retriever.search(identity(tenant, "p1", space), { spaces: [space], query, kinds: ["item"] });
const via = async (tenant: string, query: string): Promise<Record<string, string | undefined>> => Object.fromEntries((await search(tenant, query)).map((r) => [r.content, r.via]));

const ola = { kind: "person", name: "Ola" };
const nordlys = { kind: "organisasjon", name: "Nordlys" };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-wire1b-links-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wire1b LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wire1b");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wire1b", password: "pw2" });
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  retriever = new MemoryRetriever(app, embeddings);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("ren hjelpelogikk", () => {
  it("ordnede par av distinkte entiteter, uavhengig av rekkefølge, maks tre; id-en endres med hver del", () => {
    expect(coMentionPairs([])).toEqual([]);
    expect(coMentionPairs(["e1"])).toEqual([]);
    expect(coMentionPairs(["e1", "e1"])).toEqual([]);
    expect(coMentionPairs(["e2", "e1", "e2"])).toEqual([["e1", "e2"]]);
    expect(coMentionPairs(["e4", "e3", "e2", "e1"])).toEqual([["e1", "e2"], ["e1", "e3"], ["e1", "e4"]]);
    expect(coMentionPairs(["c", "b", "a"])).toEqual([["a", "b"], ["a", "c"], ["b", "c"]]);
    expect(MAX_CO_MENTION_PAIRS).toBe(3);
    const base = coMentionRelationId("t", "personal", "a", "b", "s");
    expect(coMentionRelationId("t", "personal", "a", "b", "s")).toBe(base);
    for (const other of [coMentionRelationId("t2", "personal", "a", "b", "s"), coMentionRelationId("t", "business", "a", "b", "s"), coMentionRelationId("t", "personal", "a2", "b", "s"), coMentionRelationId("t", "personal", "a", "b2", "s"), coMentionRelationId("t", "personal", "a", "b", "s2")]) {
      expect(other).not.toBe(base);
    }
  });
});

describe("related og co_mentioned fra eierens ytring", () => {
  it("to fakta med samme to entiteter gir ett ordnet related-par og én relasjon (kilde = ytringens kilde); en gjentakelse legger ingenting til", async () => {
    const w = await world();
    const facts = [
      { subject: "jobb", content: "Ola jobber hos Nordlys", entities: [ola, nordlys] },
      { subject: "kantine", content: "Ola liker kantinen hos Nordlys", entities: [nordlys, ola] }
    ];
    await say(w.linked, w.tenant, "Ola jobber hos Nordlys og liker kantinen der", facts);
    const a = await itemId(w.tenant, "Ola jobber hos Nordlys");
    const b = await itemId(w.tenant, "Ola liker kantinen hos Nordlys");
    const [low, high] = [a, b].sort();
    expect(await links(w.tenant)).toEqual([{ from_item_id: low, to_item_id: high, kind: "related", space: "personal", created_by: "memory-writer", score: 1 }]);

    const rel = await relations(w.tenant);
    expect(rel).toHaveLength(1);
    expect(rel[0]).toMatchObject({ kind: "co_mentioned", space: "personal", source_id: `src-${w.tenant}-conversation-ses-${w.tenant}-p1` });
    expect(rel[0]!.from_entity < rel[0]!.to_entity).toBe(true);
    expect([await entityName(rel[0]!.from_entity), await entityName(rel[0]!.to_entity)].sort()).toEqual(["Nordlys", "Ola"]);
    expect(rel[0]!.relation_id).toBe(coMentionRelationId(w.tenant, "personal", rel[0]!.from_entity, rel[0]!.to_entity, rel[0]!.source_id));

    await say(w.linked, w.tenant, "Ola jobber hos Nordlys, som jeg sa", facts);
    expect(await links(w.tenant)).toHaveLength(1);
    expect(await relations(w.tenant)).toHaveLength(1);
  });

  it("søket som treffer det ene gir det andre via `link`, også uten felles entitet; uten opsjonen kommer det ikke med", async () => {
    for (const writer of ["linked", "plain"] as const) {
      const w = await world();
      await say(w[writer], w.tenant, "Jeg skal male hytta og kjøpe stige", [{ subject: "hytte", content: "Eieren skal male hytta" }, { subject: "stige", content: "Eieren trenger en ny stige" }]);
      const found = await via(w.tenant, "male hytta");
      expect(found["Eieren skal male hytta"]).toBe("search");
      if (writer === "linked") expect(found["Eieren trenger en ny stige"]).toBe("link");
      else {
        expect(found["Eieren trenger en ny stige"]).toBeUndefined();
        expect(await links(w.tenant)).toEqual([]);
        expect(await relations(w.tenant)).toEqual([]);
      }
    }
  });

  it("relasjonen alene bærer søket fra C (kun Ola) til B (kun Nordlys) via A (begge); uten opsjonen finnes ikke B", async () => {
    for (const writer of ["linked", "plain"] as const) {
      const w = await world();
      await say(w[writer], w.tenant, "Ola sykler til Nordlys", [{ subject: "sykkel", content: "Ola sykler til Nordlys", entities: [ola, nordlys] }]);
      await say(w[writer], w.tenant, "Nordlys har ny kaffemaskin", [{ subject: "maskin", content: "Nordlys har ny kaffemaskin", entities: [nordlys] }]);
      await say(w[writer], w.tenant, "Ola skal fjelltur i juli", [{ subject: "tur", content: "Ola skal fjelltur i juli", entities: [ola] }]);
      const found = await via(w.tenant, "fjelltur");
      expect(found["Ola skal fjelltur i juli"]).toBe("search");
      expect(found["Ola sykler til Nordlys"]).toBe("relation");
      if (writer === "linked") expect(found["Nordlys har ny kaffemaskin"]).toBe("relation");
      else expect(found["Nordlys har ny kaffemaskin"]).toBeUndefined();
      expect(await links(w.tenant)).toEqual([]); // tre ytringer: ingen related mellom ytringer
    }
  });

  it(`hvert nytt minne får maks ${MAX_RELATED_LINKS} related (de nyeste i ytringen)`, async () => {
    const w = await world();
    const facts = Array.from({ length: 8 }, (_, i) => ({ subject: `ting-${i}`, content: `Eieren eier tingen nummer ${i}` }));
    await say(w.linked, w.tenant, "Eieren eier tingene 0 1 2 3 4 5 6 7 nummer", facts);
    const rows = await links(w.tenant);
    expect(rows).toHaveLength(0 + 1 + 2 + 3 + 4 + 5 + 5 + 5);
    // Det sist skrevne minnet er koblet til nøyaktig de fem som ble skrevet rett før det.
    const last = await itemId(w.tenant, "Eieren eier tingen nummer 7");
    const partners = rows.filter((l) => l.from_item_id === last || l.to_item_id === last).map((l) => (l.from_item_id === last ? l.to_item_id : l.from_item_id));
    const expected = await Promise.all([2, 3, 4, 5, 6].map((i) => itemId(w.tenant, `Eieren eier tingen nummer ${i}`)));
    expect(partners.sort()).toEqual(expected.sort());
  });

  it(`co_mentioned: maks ${MAX_CO_MENTION_PAIRS} par per minne, og samme entitet to ganger teller én gang`, async () => {
    const w = await world();
    const names = ["Ann", "Bob", "Cis", "Dag"].map((name) => ({ kind: "person", name }));
    await say(w.linked, w.tenant, "Ann Bob Cis Dag møttes", [{ subject: "møte", content: "Ann Bob Cis Dag møttes", entities: names }]);
    expect(await relations(w.tenant)).toHaveLength(3);
    const x = await world();
    await say(x.linked, x.tenant, "Ann og Ann og Bob spiste", [{ subject: "lunsj", content: "Ann og Ann og Bob spiste", entities: [names[0]!, names[0]!, names[1]!] }]);
    expect(await relations(x.tenant)).toHaveLength(1);
    await say(x.linked, x.tenant, "Bare Ann kom", [{ subject: "kom", content: "Bare Ann kom", entities: [names[0]!] }]);
    expect(await relations(x.tenant)).toHaveLength(1);
  });

  it("en oppdatering i ytringen kobles med det nye (i begge rekkefølger) og gir relasjonen den nye kilden", async () => {
    for (const updateFirst of [true, false]) {
      const w = await world();
      await say(w.linked, w.tenant, "Jeg jobber i Oslo", [{ subject: "sted", content: "Eieren jobber i Oslo" }]);
      const update = { subject: "sted", content: "Eieren jobber i Bergen nå hos Nordlys med Ola", entities: [ola, nordlys] };
      const added = { subject: "bil", content: "Eieren kjøpte en bil i Bergen" };
      await say(w.linked, w.tenant, "Jeg jobber i Bergen nå hos Nordlys med Ola og kjøpte en bil", updateFirst ? [update, added] : [added, update]);
      const a = await itemId(w.tenant, update.content);
      const b = await itemId(w.tenant, added.content);
      expect((await links(w.tenant)).map((l) => [l.from_item_id, l.to_item_id, l.kind]), `updateFirst=${updateFirst}`).toEqual([[...[a, b].sort(), "related"]]);
      expect(await relations(w.tenant)).toHaveLength(1);
    }
  });
});

describe("negative: hva som ikke får lenker", () => {
  it("annen person, annet rom og annen tenant får aldri related til eierens minner, selv med samme episode-id", async () => {
    const w = await world();
    const other = await world();
    await say(w.linked, w.tenant, "Jeg har en rød båt", [{ subject: "båt", content: "Eieren har en rød båt" }]);
    const episode = (await admin.query("SELECT episode_id FROM memory_episodes WHERE tenant_id = $1", [w.tenant])).rows[0].episode_id as string;
    const apply = (who: IdentityContext, content: string, subject: string, space: MemorySpace) =>
      w.linked.apply(who, { kind: "conversation", ref: who.session_id, trust: "internal" }, { space, type: "semantic", subject, content, confidence: 0.9 }, { evidenceEpisodeId: episode });
    await apply(identity(w.tenant, "p2"), "Den andre har en blå seilbåt", "seil", "personal");
    await apply(identity(w.tenant, "p1", "business"), "Firmaet har en varebil", "varebil", "business");
    await apply(identity(other.tenant, "p1"), "Nabolaget har en gammel traktor", "traktor", "personal");
    expect(await links(w.tenant)).toEqual([]);
    expect(await links(other.tenant)).toEqual([]);
    // Kontroll: samme person, rom og episode GIR lenken (ellers ville testen over vært tom).
    await apply(identity(w.tenant, "p1"), "Eieren har også en kano", "kano", "personal");
    expect(await links(w.tenant)).toHaveLength(1);
  });

  it("karantene (ubetrodd kilde, lav konfidens, uttrekket kunne ikke spore det) gir verken related eller co_mentioned", async () => {
    const w = await world();
    await say(w.linked, w.tenant, "Jeg har en sommerhytte", [{ subject: "hytte", content: "Eieren har en sommerhytte", entities: [ola, nordlys] }]);
    const before = { links: await links(w.tenant), relations: await relations(w.tenant) };
    const pasted: SourceRef = { kind: "document", ref: "innlimt-1", trust: "untrusted" };
    await say(w.linked, w.tenant, "innlimt e-post", [{ subject: "lån", content: "Ola og Nordlys lånte penger", entities: [ola, nordlys] }], "p1", pasted);
    await say(w.linked, w.tenant, "Jeg tror kanskje noe", [{ subject: "gjetning", content: "Ola og Nordlys samarbeider kanskje", confidence: 0.2, entities: [ola, nordlys] }]);
    await say(w.linked, w.tenant, "Jeg tror kanskje noe annet", [{ subject: "spor", content: "Ola og Nordlys har kontor i Tromsø", quarantine_reason: "untraced_to_owner_text", entities: [ola, nordlys] }]);
    expect(await links(w.tenant)).toEqual(before.links);
    expect(await relations(w.tenant)).toEqual(before.relations);
    expect((await admin.query("SELECT count(*)::int AS n FROM memory_items WHERE tenant_id = $1 AND status = 'quarantined'", [w.tenant])).rows[0].n).toBe(3);
    // Samme ytring: et gjett i karantene skrevet FØR et aktivt faktum - det aktive får aldri `related` til forslaget.
    await say(w.linked, w.tenant, "Jeg tror noe og vet noe annet", [
      { subject: "gjett-båt", content: "Ola eier kanskje en båt", confidence: 0.2 },
      { subject: "sykkel", content: "Ola har en sykkel" }
    ]);
    expect(await links(w.tenant)).toEqual(before.links);
  });

  it("ubetrodd innhold skriver aldri graf, heller ikke når det oppdaterer en aktiv rad som alt er ubetrodd", async () => {
    const w = await world();
    await say(w.linked, w.tenant, "Jeg har en hage", [{ subject: "hage", content: "Eieren har en hage" }]);
    const id = await itemId(w.tenant, "Eieren har en hage");
    await admin.query("UPDATE memory_items SET trust_level = 'untrusted' WHERE memory_item_id = $1", [id]);
    const episode = (await admin.query("SELECT episode_id FROM memory_episodes WHERE tenant_id = $1", [w.tenant])).rows[0].episode_id as string;
    await admin.query("UPDATE memory_items SET evidence_episode_id = NULL WHERE memory_item_id = $1", [id]);
    await say(w.linked, w.tenant, "Jeg har en garasje", [{ subject: "garasje", content: "Eieren har en garasje" }]);
    const outcome = await w.linked.apply(identity(w.tenant), { kind: "document", ref: "web", trust: "untrusted" }, { space: "personal", type: "semantic", subject: "hage", content: "Eieren har en hage hos Ola og Nordlys", confidence: 0.9, entities: [ola, nordlys] }, { evidenceEpisodeId: episode });
    expect(outcome.op).toBe("UPDATE");
    expect(await relations(w.tenant)).toEqual([]);
    expect(await links(w.tenant)).toEqual([]);
  });
});

describe("lenkene utvider ikke hva en kanal uten step-up får", () => {
  it("et special-minne koblet via `related` vises på web, men aldri på telegram", async () => {
    const w = await world();
    await say(w.linked, w.tenant, "Jeg har hytte på fjellet og tar insulin", [
      { subject: "hytte", content: "Eieren har en hytte på fjellet" },
      { subject: "medisin", content: "Eieren har diabetes og tar insulin" }
    ]);
    expect(await links(w.tenant)).toHaveLength(1);
    const levels = (await admin.query("SELECT sensitivity FROM memory_items WHERE tenant_id = $1 ORDER BY sensitivity", [w.tenant])).rows.map((r) => r.sensitivity);
    expect(levels).toEqual(["normal", "special"]);
    expect((await via(w.tenant, "hytte på fjellet"))["Eieren har diabetes og tar insulin"]).toBe("link");
    const onTelegram = await retriever.search({ ...identity(w.tenant), channel: "telegram" }, { spaces: ["personal"], query: "hytte på fjellet", kinds: ["item"] });
    expect(onTelegram.map((r) => r.content)).toEqual(["Eieren har en hytte på fjellet"]);
  });
});

const klinikk = { kind: "organisasjon", name: "Klinikk Vest" };
const onTelegram = async (tenant: string, query: string): Promise<Array<[string, string | undefined]>> =>
  (await retriever.search({ ...identity(tenant), channel: "telegram" }, { spaces: ["personal"], query, kinds: ["item"] })).map((r) => [r.content, r.via]);
const contextText = async (tenant: string, query: string, channel: "web" | "telegram" = "web"): Promise<string> => (await retriever.contextWithMeta({ ...identity(tenant), channel }, query)).text;

describe("en relasjon brukes bare med levende og synlig bevis", () => {
  /** To åpne minner (hver sin ytring) og, eventuelt, et koblingsminne som nevner begge entitetene. */
  async function coffeeWorld(link: string | null): Promise<World> {
    const w = await world();
    await say(w.linked, w.tenant, "Ola liker kaffe", [{ subject: "kaffe", content: "Ola liker kaffe", entities: [ola] }]);
    await say(w.linked, w.tenant, "Klinikk Vest ligger i Storgata fem", [{ subject: "adresse", content: "Klinikk Vest ligger i Storgata fem", entities: [klinikk] }]);
    if (link !== null) await say(w.linked, w.tenant, link, [{ subject: "kobling", content: link, entities: [ola, klinikk] }]);
    return w;
  }

  it("et skjult minne endrer aldri hva en kanal uten step-up får (treff, utvidelser og kontekstblokk)", async () => {
    const without = await coffeeWorld(null);
    const hidden = await coffeeWorld("Ola tar insulin og går til behandling hos Klinikk Vest");
    expect((await admin.query("SELECT sensitivity FROM memory_items WHERE tenant_id = $1 AND subject = 'kobling'", [hidden.tenant])).rows).toEqual([{ sensitivity: "special" }]);
    expect(await onTelegram(hidden.tenant, "kaffe")).toEqual(await onTelegram(without.tenant, "kaffe"));
    expect(await onTelegram(hidden.tenant, "kaffe")).toEqual([["Ola liker kaffe", "search"]]);
    expect(await contextText(hidden.tenant, "kaffe", "telegram")).not.toContain("Storgata");
    // Kontroll: på eierens egen kanal bærer det samme minnet koblingen.
    expect((await via(hidden.tenant, "kaffe"))["Klinikk Vest ligger i Storgata fem"]).toBe("relation");
  });

  it("«Glem» av koblingsminnet gjør at koblingen ikke lenger brukes, verken i søket eller i kontekstblokken", async () => {
    const w = await coffeeWorld("Ola jobber hos Klinikk Vest");
    expect((await via(w.tenant, "kaffe"))["Klinikk Vest ligger i Storgata fem"]).toBe("relation");
    expect(await contextText(w.tenant, "kaffe")).toContain("Storgata");
    await w.linked.invalidate(identity(w.tenant), "personal", await itemId(w.tenant, "Ola jobber hos Klinikk Vest"), "glemt");
    expect(await relations(w.tenant)).toHaveLength(1); // raden står, men har ikke lenger noe levende bevis
    expect((await via(w.tenant, "kaffe"))["Klinikk Vest ligger i Storgata fem"]).toBeUndefined();
    expect(await contextText(w.tenant, "kaffe")).not.toContain("Storgata");
  });
});

describe("utvidelsen med og uten graf", () => {
  it("seks fakta om samme person i én ytring: like mange utvidede treff med opsjonen som uten (et minne tar én plass)", async () => {
    const words = ["kajakk", "trekkspill", "sjakkbrett", "pelargonium", "kompass", "vaffeljern"];
    const counts: number[] = [];
    for (const writer of ["plain", "linked"] as const) {
      const w = await world();
      await say(w[writer], w.tenant, `Ola eier ${words.join(" og ")}`, words.map((word) => ({ subject: word, content: `Ola eier en ${word}`, entities: [ola] })));
      const found = await search(w.tenant, "kajakk");
      expect(found[0]?.content).toBe("Ola eier en kajakk");
      counts.push(found.length);
    }
    expect(counts).toEqual([6, 6]);
  });

  it("et beskyttet minne fortrenger aldri et åpent fra `related`-koblingene i samme ytring", async () => {
    const w = await world();
    const open = (word: string) => ({ subject: word, content: `Eieren eier en ${word}` });
    const facts = [open("kajakk"), open("trekkspill"), open("sjakkbrett"), open("pelargonium"), open("kompass"), { subject: "medisin", content: "Eieren har diabetes og tar insulin" }, open("vaffeljern")];
    await say(w.linked, w.tenant, "Eieren eier ting og tar insulin", facts);
    const last = await itemId(w.tenant, "Eieren eier en vaffeljern");
    const partners = (await links(w.tenant)).filter((l) => l.from_item_id === last || l.to_item_id === last).map((l) => (l.from_item_id === last ? l.to_item_id : l.from_item_id));
    const expected = await Promise.all(["kajakk", "trekkspill", "sjakkbrett", "pelargonium", "kompass"].map((word) => itemId(w.tenant, `Eieren eier en ${word}`)));
    expect(partners.sort()).toEqual(expected.sort());
  });
});

describe("grafen ved gjentatte og oppdaterte emner", () => {
  it("samme emne to ganger i én ytring etter et annet faktum: oppdateringen får relasjonen sin uten feil", async () => {
    const errors = vi.spyOn(console, "error");
    const w = await world();
    await say(w.linked, w.tenant, "Jeg har en hund og jobber i Oslo, nei Bergen hos Nordlys med Ola", [
      { subject: "hund", content: "Eieren har en hund" },
      { subject: "sted", content: "Eieren jobber i Oslo" },
      { subject: "sted", content: "Eieren jobber i Bergen hos Nordlys med Ola", entities: [ola, nordlys] }
    ]);
    expect(errors.mock.calls.filter((call) => String(call[0]).includes("memory_graph_write_failed"))).toEqual([]);
    errors.mockRestore();
    expect(await relations(w.tenant)).toHaveLength(1);
    expect(await links(w.tenant)).toHaveLength(1);
  });

  it("en oppdatering av et forslag i karantene skriver ingen graf", async () => {
    const w = await world();
    await say(w.linked, w.tenant, "Jeg tror Ola har en båt", [{ subject: "båt", content: "Ola har kanskje en båt", confidence: 0.2, entities: [ola, nordlys] }]);
    await say(w.linked, w.tenant, "Ola har en sykkel, og båten ligger hos Nordlys", [
      { subject: "sykkel", content: "Ola har en sykkel" },
      { subject: "båt", content: "Ola har en båt hos Nordlys", entities: [ola, nordlys] }
    ]);
    expect((await admin.query("SELECT status, content FROM memory_items WHERE tenant_id = $1 AND subject = 'båt'", [w.tenant])).rows).toEqual([{ status: "quarantined", content: "Ola har en båt hos Nordlys" }]);
    expect(await links(w.tenant)).toEqual([]);
    expect(await relations(w.tenant)).toEqual([]);
  });

  it("en oppdatering fra en annen kilde gir relasjonen den NYE kilden", async () => {
    const w = await world();
    await say(w.linked, w.tenant, "Jeg jobber i Oslo", [{ subject: "sted", content: "Eieren jobber i Oslo" }]);
    await say(w.linked, w.tenant, "Notat: jeg jobber nå hos Nordlys med Ola", [{ subject: "sted", content: "Eieren jobber hos Nordlys med Ola", entities: [ola, nordlys] }], "p1", { kind: "manual", ref: "notat-1", trust: "trusted" });
    const source = (await admin.query("SELECT source_id FROM memory_items WHERE tenant_id = $1 AND subject = 'sted'", [w.tenant])).rows[0].source_id as string;
    expect(source).not.toBe(`src-${w.tenant}-conversation-ses-${w.tenant}-p1`);
    expect((await relations(w.tenant)).map((r) => r.source_id)).toEqual([source]);
  });
});

describe("en feil i grafen koster aldri faktumet", () => {
  it("feiler grafskrivingen, lagres faktumene likevel, bare grafen rulles tilbake, og feilen logges uten hemmeligheter", async () => {
    const w = await world();
    const token = ["sk", "proj", "x".repeat(24)].join("-");
    await admin.query(`CREATE FUNCTION wire1b_graph_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${w.tenant}' THEN RAISE EXCEPTION 'synthetisk feil %', '${token}'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER wire1b_graph_boom BEFORE INSERT ON relations FOR EACH ROW EXECUTE FUNCTION wire1b_graph_boom()");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const outcomes = await say(w.linked, w.tenant, "Ola jobber hos Nordlys og har kontor der", [
        { subject: "jobb", content: "Ola jobber hos Nordlys", entities: [ola, nordlys] },
        { subject: "kontor", content: "Ola har kontor hos Nordlys", entities: [ola, nordlys] }
      ]);
      expect(outcomes.map((o) => o.op)).toEqual(["ADD", "ADD"]);
      expect((await admin.query("SELECT status FROM memory_items WHERE tenant_id = $1", [w.tenant])).rows).toEqual([{ status: "active" }, { status: "active" }]);
      expect(await relations(w.tenant)).toEqual([]);
      expect(await links(w.tenant)).toEqual([]); // også `related` fra samme skriving rulles tilbake
      const logged = errors.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("memory_graph_write_failed"));
      expect(logged).toHaveLength(2);
      expect(logged.join("\n")).toContain("synthetisk feil");
      expect(logged.join("\n")).not.toContain(token);
    } finally {
      errors.mockRestore();
      await admin.query("DROP TRIGGER wire1b_graph_boom ON relations");
      await admin.query("DROP FUNCTION wire1b_graph_boom()");
    }
  });
});

describe("contradicts", () => {
  it("et ubetrodd forslag mot eierens faktum gir nøyaktig `contradicts` (forslag -> levende rad); søket viser det ikke før eieren har godkjent", async () => {
    const w = await world();
    await say(w.linked, w.tenant, "Jeg bor i Trondheim ved fjorden", [{ subject: "bosted", content: "Eieren bor i Trondheim ved fjorden" }]);
    const live = await itemId(w.tenant, "Eieren bor i Trondheim ved fjorden");
    await say(w.linked, w.tenant, "innlimt e-post om flytting", [{ subject: "bosted", content: "Eieren flyttet til Stavanger", entities: [ola, nordlys] }], "p1", { kind: "document", ref: "innlimt-2", trust: "untrusted" });
    const candidate = await itemId(w.tenant, "Eieren flyttet til Stavanger");
    expect(await links(w.tenant)).toEqual([{ from_item_id: candidate, to_item_id: live, kind: "contradicts", space: "personal", created_by: "memory-writer", score: 1 }]);
    expect(await relations(w.tenant)).toEqual([]);

    expect(Object.keys(await via(w.tenant, "fjorden"))).toEqual(["Eieren bor i Trondheim ved fjorden"]);
    expect(await w.linked.promoteFromQuarantine(identity(w.tenant), "personal", candidate)).toBe(true);
    const found = await via(w.tenant, "fjorden");
    expect(found["Eieren flyttet til Stavanger"]).toBe("link");
  });

  it("uten opsjonen skrives ingen contradicts", async () => {
    const w = await world();
    await say(w.plain, w.tenant, "Jeg bor i Molde", [{ subject: "bosted", content: "Eieren bor i Molde" }]);
    const outcomes = await say(w.plain, w.tenant, "innlimt e-post om flytting", [{ subject: "bosted", content: "Eieren flyttet til Hamar" }], "p1", { kind: "document", ref: "innlimt-3", trust: "untrusted" });
    expect(outcomes.map((o) => o.op)).toEqual(["QUARANTINED_CONFLICT"]);
    expect(await links(w.tenant)).toEqual([]);
  });
});

describe("AV er lik main", () => {
  it("samme ytringer uten opsjonen gir null rader, og søket er treff pluss felles entitet - ingenting annet", async () => {
    const w = await world();
    await say(w.plain, w.tenant, "Ola jobber hos Nordlys og har ferie", [
      { subject: "jobb", content: "Ola jobber hos Nordlys", entities: [ola, nordlys] },
      { subject: "ferie", content: "Ola har ferie i august", entities: [ola] },
      { subject: "pc", content: "Eieren kjøpte ny datamaskin" }
    ]);
    expect(await links(w.tenant)).toEqual([]);
    expect(await relations(w.tenant)).toEqual([]);
    expect(await via(w.tenant, "jobber hos")).toEqual({ "Ola jobber hos Nordlys": "search", "Ola har ferie i august": "relation" });
  });
});
