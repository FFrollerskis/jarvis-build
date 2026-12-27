import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { itemSensitivity, LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter, SummaryService, type MemoryCandidate } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * Delte rom (flere personer i samme tenant): en annen persons motstridende utsagn merker begge radene, en «glem» uten egen rad merker den andres faktum uten å ugyldiggjøre det, og en «glem» etter dagskonsolideringen
 * står seg gjennom en senere sletting. Personlige rom merker aldri andres rader. Ekte Postgres; uttrekket går gjennom den ekte LLM-adapteren med en skriptet modell; syntetiske data.
 */
const T = "tenant-rom";
const A = "person-rom-a";
const B = "person-rom-b";
const SHARED: MemorySpace[] = ["business", "project", "shared", "home"];
const DAY = "2026-01-15";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: ErasureService;
let writer: MemoryWriter;
let summaries: SummaryService;
let policy: PolicyGateway;
const embeddings = new LocalHashEmbedding();

interface Hint { type: string; subject: string; content: string; archived: boolean }
type Reply = (find: (needle: string) => Hint) => unknown[];
/** Modellsvaret per ytring. `find` slår opp raden i hintene slik modellen ville sett dem (feiler testen når den ikke vises). */
const script = new Map<string, Reply>();
/** Hintene modellen sist fikk for hver ytring. */
const seen = new Map<string, Hint[]>();

function hintsIn(system: string): Hint[] {
  const archivedAt = system.indexOf("ARKIVERTE MINNER");
  return [...system.matchAll(/^- \[(\w+)\] (.+?) :: (.*)$/gm)].map((m) => ({ type: m[1]!, subject: m[2]!, content: m[3]!, archived: archivedAt >= 0 && m.index > archivedAt }));
}

const extractor = new LlmExtractionAdapter({
  async complete(input) {
    const text = input.request.messages.at(-1)!.content as string;
    const hints = hintsIn(input.request.system as string);
    seen.set(text, hints);
    const find = (needle: string): Hint => {
      const hit = hints.find((h) => h.content.includes(needle));
      if (!hit) throw new Error(`hint mangler: ${needle}`);
      return hit;
    };
    return { text: "", structured_output: { candidates: script.get(text)?.(find) ?? [] } };
  }
});

const identity = (person: string, space: MemorySpace): IdentityContext => ({
  person_id: person, tenant_id: T, memory_space_id: space, session_id: `ses-${person}`, device_id: `dev-${person}`, channel: "web", auth_strength: "active"
});

const rows = async <Row>(sql: string, params: unknown[] = []): Promise<Row[]> => (await admin.query(sql, params)).rows as Row[];
interface Item { id: string; owner: string; status: string; has_conflict: boolean; content: string }
const items = (space: MemorySpace, subject: string): Promise<Item[]> =>
  rows<Item>("SELECT memory_item_id AS id, owner_person_id AS owner, status, has_conflict, content FROM memory_items WHERE tenant_id = $1 AND space = $2 AND split_part(subject, '#', 1) = $3 ORDER BY owner_person_id, subject", [T, space, subject]);
const crossAudit = (id: string): Promise<Array<{ type: string; person_id: string; payload: unknown }>> =>
  rows("SELECT type, person_id, payload FROM audit_events WHERE tenant_id = $1 AND type LIKE 'memory.cross_person_%' AND payload->>'memory_item_id' = $2 ORDER BY audit_id", [T, id]);
const lastInvalidation = async (id: string): Promise<string | undefined> =>
  (await rows<{ reason: string }>("SELECT payload->>'reason' AS reason FROM audit_events WHERE tenant_id = $1 AND type = 'memory.invalidate' AND payload->>'memory_item_id' = $2 ORDER BY audit_id DESC LIMIT 1", [T, id]))[0]?.reason;
const episodeLevel = async (person: string, content: string): Promise<string | undefined> =>
  (await rows<{ s: string }>("SELECT sensitivity AS s FROM memory_episodes WHERE tenant_id = $1 AND owner_person_id = $2 AND content = $3", [T, person, content]))[0]?.s;

const tell = (person: string, space: MemorySpace, subject: string, content: string, extra: Partial<MemoryCandidate> = {}, trust: "trusted" | "untrusted" = "trusted") =>
  writer.apply(identity(person, space), { kind: trust === "untrusted" ? "tool" : "conversation", ref: trust === "untrusted" ? `memory.propose:ses-${person}` : `ses-${person}`, trust }, { space, type: "semantic", subject, content, confidence: 0.9, entities: [], ...extra });
const forget = (person: string, space: MemorySpace, subject: string, type: "semantic" | "episodic" = "semantic") => writer.invalidateBySubject(identity(person, space), space, type, subject, "owner_negation");
const say = (person: string, space: MemorySpace, text: string) => writer.ingestText(identity(person, space), { kind: "conversation", ref: `ses-${person}`, trust: "trusted" }, text);

const found = async (space: MemorySpace, query: string): Promise<Array<{ content: string; has_conflict: boolean }>> =>
  (await new MemoryRetriever(app, embeddings).search(identity(A, space), { spaces: [space], query, limit: 20 }))
    .filter((r) => r.kind === "item")
    .map((r) => ({ content: r.content, has_conflict: r.has_conflict }))
    .sort((x, y) => x.content.localeCompare(y.content));

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-rooms-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_rom LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_rom");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'person')", [T]);
  for (const space of ["personal", "health", ...SHARED]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-rom-${space}`, T, space]);
  for (const person of [A, B]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${person}`, T, person]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`ses-${person}`, T, person, `dev-${person}`]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_rom", password: "pw2" });
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: A, owner_tenants: [T] } });
  svc = new ErasureService(app, policy, embeddings);
  writer = new MemoryWriter(app, embeddings, extractor, policy);
  summaries = new SummaryService(app, { embeddings });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("delte rom: motstridende utsagn merkes på begge sider", { timeout: 120_000 }, () => {
  it.each(SHARED)("%s: den andres utsagn merker begge radene, en senere retting hos den første holder merket, og søket viser begge som omstridt", async (space) => {
    const first = await tell(A, space, "moterom", "Møterommet er i tredje etasje.");
    const second = await tell(B, space, "moterom", "Møterommet er i femte etasje.");
    expect(second).toMatchObject({ op: "ADD", status: "active" });
    expect(await items(space, "moterom")).toEqual([
      { id: first.memory_item_id, owner: A, status: "active", has_conflict: true, content: "Møterommet er i tredje etasje." },
      { id: second.memory_item_id, owner: B, status: "active", has_conflict: true, content: "Møterommet er i femte etasje." }
    ]);
    expect(await crossAudit(second.memory_item_id)).toEqual([{ type: "memory.cross_person_conflict", person_id: B, payload: { memory_item_id: second.memory_item_id, conflicts_with: [first.memory_item_id] } }]);
    await tell(A, space, "moterom", "Møterommet er i andre etasje.", { contradicts_existing: false });
    expect((await items(space, "moterom")).map((x) => [x.owner, x.has_conflict])).toEqual([[A, true], [B, true]]);
    expect(await found(space, "Møterommet etasje")).toEqual([
      { content: "Møterommet er i andre etasje.", has_conflict: true },
      { content: "Møterommet er i femte etasje.", has_conflict: true }
    ]);
  });

  it("samme innhold, en annen type og et utsagn uttrekket sier ikke motsier noe, merkes ikke", async () => {
    await tell(A, "project", "kantine", "Kantina åpner klokka elleve.");
    await tell(B, "project", "kantine", "kantina  ÅPNER klokka elleve.");
    await tell(A, "project", "printer", "Printeren står i gangen.");
    await tell(B, "project", "printer", "Printeren i gangen har farger.", { contradicts_existing: false });
    await tell(A, "project", "kopirom", "Kopirommet er låst om natten.", { type: "procedure" });
    await tell(B, "project", "kopirom", "Kopirommet liker jeg godt.", { type: "preference" });
    for (const subject of ["kantine", "printer", "kopirom"]) {
      const both = await items("project", subject);
      expect(both.map((x) => [x.owner, x.has_conflict]), subject).toEqual([[A, false], [B, false]]);
      for (const row of both) expect(await crossAudit(row.id)).toEqual([]);
    }
  });

  it("et forslag mot egen rad merker bare den egne; den andres rad om samme emne røres ikke", async () => {
    await tell(A, "shared", "noekkelskap", "Nøkkelskapet er tomt.");
    await tell(A, "shared", "noekkelskap", "Nøkkelskapet er fullt.", {}, "untrusted");
    const own = await items("shared", "noekkelskap");
    expect(own.map((x) => [x.owner, x.status, x.has_conflict])).toEqual([[A, "active", true], [A, "quarantined", false]]);
    for (const row of own) expect(await crossAudit(row.id)).toEqual([]);

    await tell(A, "shared", "postkasse", "Postkassa står ved porten.");
    await tell(B, "shared", "postkasse", "Postkassa står ved porten.");
    expect(await tell(B, "shared", "postkasse", "Postkassa står ved døra.", {}, "untrusted")).toMatchObject({ op: "QUARANTINED_CONFLICT" });
    const posted = await items("shared", "postkasse");
    expect(posted.map((x) => [x.owner, x.status, x.has_conflict])).toEqual([[A, "active", false], [B, "active", true], [B, "quarantined", false]]);
    for (const row of posted) expect(await crossAudit(row.id)).toEqual([]);
  });

  it("en oppdatering av egen rad som går fra enighet til uenighet merker begge, også når den første retter", async () => {
    for (const [subject, writerId] of [["lunsj", B], ["pause", A]] as const) {
      await tell(A, "project", subject, `Vi tar ${subject} klokka tolv.`);
      await tell(B, "project", subject, `Vi tar ${subject} klokka tolv.`);
      expect((await items("project", subject)).map((x) => x.has_conflict), subject).toEqual([false, false]);
      expect(await tell(writerId, "project", subject, `Vi tar ${subject} klokka ett.`)).toMatchObject({ op: "UPDATE" });
      expect((await items("project", subject)).map((x) => [x.owner, x.has_conflict]), subject).toEqual([[A, true], [B, true]]);
    }
  });

  it("et merket emne merker også et nytt utsagn uten uttrykkelig motstrid; et godkjent forslag finner den andres rad under eget suffiks", async () => {
    await tell(A, "shared", "vaskerom", "Vaskerommet er i kjelleren.");
    expect(await forget(B, "shared", "vaskerom")).toMatchObject({ op: "CONFLICT_FLAGGED" });
    await tell(B, "shared", "vaskerom", "Vaskerommet har to maskiner.", { contradicts_existing: false });
    expect((await items("shared", "vaskerom")).map((x) => [x.owner, x.has_conflict])).toEqual([[A, true], [B, true]]);

    await tell(A, "shared", "sykkelbod", "Sykkelboden er ved porten.");
    const proposal = await tell(B, "shared", "sykkelbod", "Sykkelboden er ved porten.", {}, "untrusted");
    await tell(A, "shared", "sykkelbod", "Sykkelboden er bak huset.", { contradicts_existing: false });
    expect((await items("shared", "sykkelbod")).map((x) => [x.owner, x.status, x.has_conflict])).toEqual([[A, "active", false], [B, "quarantined", false]]);
    expect(await writer.promoteFromQuarantine(identity(B, "shared"), "shared", proposal.memory_item_id)).toBe(true);
    expect((await items("shared", "sykkelbod")).map((x) => [x.owner, x.status, x.has_conflict])).toEqual([[A, "active", true], [B, "active", true]]);
  });

  it("et forslag i karantene merker ingen andres rad, uansett om det kom før eller etter; godkjenningen merker begge", async () => {
    const fact = await tell(A, "project", "parkering", "Parkering koster femti kroner.");
    const proposal = await tell(B, "project", "parkering", "Parkering er gratis for alle.", {}, "untrusted");
    expect(proposal).toMatchObject({ op: "ADD", status: "quarantined" });
    expect((await items("project", "parkering")).map((x) => [x.owner, x.has_conflict])).toEqual([[A, false], [B, false]]);
    expect(await crossAudit(proposal.memory_item_id)).toEqual([]);
    expect(await writer.promoteFromQuarantine(identity(B, "project"), "project", proposal.memory_item_id)).toBe(true);
    expect((await items("project", "parkering")).map((x) => [x.owner, x.status, x.has_conflict])).toEqual([[A, "active", true], [B, "active", true]]);
    expect(await crossAudit(proposal.memory_item_id)).toMatchObject([{ payload: { conflicts_with: [fact.memory_item_id] } }]);

    // Lav konfidens er også karantene, uansett kilde; en oppdatering av et ventende forslag merker heller ingen.
    await tell(A, "project", "lading", "Ladingen er gratis.");
    expect(await tell(B, "project", "lading", "Ladingen koster kanskje ti kroner.", { confidence: 0.2 })).toMatchObject({ op: "ADD", status: "quarantined" });
    expect(await tell(B, "project", "lading", "Ladingen koster kanskje tjue kroner.", { confidence: 0.2 })).toMatchObject({ op: "UPDATE" });
    expect((await items("project", "lading")).map((x) => [x.owner, x.status, x.has_conflict])).toEqual([[A, "active", false], [B, "quarantined", false]]);

    const early = await tell(B, "project", "skap", "Skapet er på rommet innerst.", {}, "untrusted");
    await tell(A, "project", "skap", "Skapet er ved inngangen.");
    expect((await items("project", "skap")).map((x) => [x.owner, x.has_conflict])).toEqual([[A, false], [B, false]]);
    expect(await writer.promoteFromQuarantine(identity(B, "project"), "project", early.memory_item_id)).toBe(true);
    expect((await items("project", "skap")).map((x) => [x.owner, x.status, x.has_conflict])).toEqual([[A, "active", true], [B, "active", true]]);
  });
});

describe("delte rom: «glem» uten egen rad", { timeout: 120_000 }, () => {
  it.each([["shared", A, B], ["home", B, A]] as const)("%s: merker den andres faktum uten å ugyldiggjøre det, med synlig utfall og revisjon", async (space, holder, other) => {
    const fact = await tell(holder, space, "bilplass", "Bilplass nummer fire er vår.");
    // Et foreldet slettemerke (en sletting fullført etter at ytringen ble lest) skriver ingenting.
    await expect(writer.invalidateBySubject(identity(other, space), space, "semantic", "bilplass", "owner_negation", { erasureMark: { person_id: other, completed: -1 } })).rejects.toThrow("erasure_completed_during_write");
    expect((await items(space, "bilplass")).map((x) => x.has_conflict)).toEqual([false]);
    expect(await forget(other, space, "bilplass")).toEqual({ op: "CONFLICT_FLAGGED", memory_item_id: fact.memory_item_id });
    expect(await items(space, "bilplass")).toEqual([{ id: fact.memory_item_id, owner: holder, status: "active", has_conflict: true, content: "Bilplass nummer fire er vår." }]);
    expect(await crossAudit(fact.memory_item_id)).toEqual([{ type: "memory.cross_person_negation", person_id: other, payload: { memory_item_id: fact.memory_item_id, reason: "owner_negation" } }]);
  });

  it("med egen rad gjelder «glem» bare den egne; uten noe å glemme er svaret tomt uten revisjon", async () => {
    const theirs = await tell(A, "project", "kaffekopp", "Koppen står på hylla.");
    const mine = await tell(B, "project", "kaffekopp", "Koppen står i skuffen.");
    expect(await forget(B, "project", "kaffekopp")).toEqual({ op: "INVALIDATE", memory_item_id: mine.memory_item_id });
    expect((await items("project", "kaffekopp")).map((x) => [x.id, x.status])).toEqual([[theirs.memory_item_id, "active"], [mine.memory_item_id, "invalidated"]]);
    expect(await forget(B, "shared", "finnes.ikke")).toBeNull();
    await tell(A, "shared", "paraply", "Paraplyen står i gangen.");
    await forget(A, "shared", "paraply");
    expect(await forget(B, "shared", "paraply")).toBeNull();
    // Et ventende forslag er ikke noe glemt: det røres ikke, og det revideres ingen glemsel.
    const pending = await tell(B, "shared", "stige", "Stigen står ute.", {}, "untrusted");
    expect(await forget(B, "shared", "stige")).toBeNull();
    expect((await items("shared", "stige")).map((x) => x.status)).toEqual(["quarantined"]);
    expect(await lastInvalidation(pending.memory_item_id)).toBeUndefined();
  });

  it("et godkjent forslag om emnet gjelder like mye: den andres «glem» merker begge radene, eierens «glem» tar med begge", async () => {
    const main = await tell(A, "home", "brevlapp", "Lappen ligger på kjøleskapet.");
    const proposal = await tell(A, "home", "brevlapp", "Lappen ligger på benken.", {}, "untrusted");
    expect(await writer.promoteFromQuarantine(identity(A, "home"), "home", proposal.memory_item_id)).toBe(true);
    expect(await forget(B, "home", "brevlapp")).toMatchObject({ op: "CONFLICT_FLAGGED" });
    expect((await items("home", "brevlapp")).map((x) => [x.status, x.has_conflict])).toEqual([["active", true], ["active", true]]);
    expect(await forget(A, "home", "brevlapp")).toEqual({ op: "INVALIDATE", memory_item_id: main.memory_item_id });
    expect((await items("home", "brevlapp")).map((x) => x.status)).toEqual(["invalidated", "invalidated"]);
    for (const id of [main.memory_item_id, proposal.memory_item_id]) expect(await lastInvalidation(id)).toBe("owner_negation");
    expect(await forget(B, "home", "brevlapp")).toBeNull();
  });

  it("personlige rom: verken motstrid eller «glem» rører andres rader", async () => {
    for (const space of ["personal", "health"] as const) {
      const theirs = await tell(A, space, "yndlingsfarge", "Liker blå farge best.");
      const mine = await tell(B, space, "yndlingsfarge", "Liker grønn farge best.");
      expect((await items(space, "yndlingsfarge")).map((x) => [x.owner, x.has_conflict]), space).toEqual([[A, false], [B, false]]);
      for (const id of [theirs.memory_item_id, mine.memory_item_id]) expect(await crossAudit(id), space).toEqual([]);
      await tell(A, space, "sko", "Har brune sko.");
      expect(await forget(B, space, "sko"), space).toBeNull();
      expect((await items(space, "sko")).map((x) => [x.status, x.has_conflict]), space).toEqual([["active", false]]);
    }
  });
});

/** En skriver som stopper rett før første spørring med `before` (standard: den leser andres rader, altså med egen rad skrevet), med transaksjonen åpen. */
function pausedWriter(before = "owner_person_id <> $4"): { writer: MemoryWriter; reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  let held = false;
  const pool = {
    connect: async () => {
      const client = await app.connect();
      return {
        query: async (text: string, values?: unknown[]) => {
          if (!held && text.includes(before)) {
            held = true;
            arrive();
            await released;
          }
          return client.query(text, values);
        },
        release: (err?: Error) => client.release(err)
      } as unknown as pg.PoolClient;
    }
  } as unknown as pg.Pool;
  return { writer: new MemoryWriter(pool, embeddings, extractor, policy), reached, release };
}

/** En skriver der `between` kjøres rett før ugyldiggjøringen leser raden `itemId`, altså etter at «glem» har slått opp de gjeldende radene. */
function interruptedWriter(itemId: string, between: () => Promise<unknown>): { writer: MemoryWriter; interrupted: () => boolean } {
  let fired = false;
  const pool = {
    connect: async () => {
      const client = await app.connect();
      return {
        query: async (text: string, values?: unknown[]) => {
          if (!fired && values?.[0] === itemId && text.includes("SELECT version, subject, content, valid_from, sensitivity FROM memory_items")) {
            fired = true;
            await between();
          }
          return client.query(text, values);
        },
        release: (err?: Error) => client.release(err)
      } as unknown as pg.PoolClient;
    }
  } as unknown as pg.Pool;
  return { writer: new MemoryWriter(pool, embeddings, extractor, policy), interrupted: () => fired };
}

/** Venter til en lås av denne typen ikke er gitt: `advisory` = skrivingen står i kø, `transactionid` = den venter på en radlås. */
async function untilWaiting(locktype: "advisory" | "transactionid"): Promise<void> {
  const deadline = Date.now() + 20_000;
  while ((await rows<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = $1 AND NOT granted", [locktype]))[0]!.n === 0) {
    if (Date.now() > deadline) throw new Error("skrivingen venter ikke på låsen");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** En gjenfinning som stopper rett etter «sist brukt»-oppdateringen, altså med de radene den tok fortsatt låst. */
function pausedSearch(): { retriever: MemoryRetriever; reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  let held = false;
  const pool = {
    connect: async () => {
      const client = await app.connect();
      return {
        query: async (text: string, values?: unknown[]) => {
          const result = await client.query(text, values);
          if (!held && text.includes("last_accessed_at = now()")) {
            held = true;
            arrive();
            await released;
          }
          return result;
        },
        release: (err?: Error) => client.release(err)
      } as unknown as pg.PoolClient;
    }
  } as unknown as pg.Pool;
  return { retriever: new MemoryRetriever(pool, embeddings), reached, release };
}

describe("delte rom: samtidige skrivinger av samme emne", { timeout: 120_000 }, () => {
  it.each(["retting", "godkjenning", "glemsel"] as const)("en %s venter i kø bak en pågående retting av samme felles emne, og begge går gjennom", async (kind) => {
    const subject = `vakt.${kind}`;
    await tell(A, "shared", subject, `Vakta for ${kind} begynner klokka sju.`);
    const proposal = kind === "godkjenning" ? await tell(B, "shared", subject, `Vakta for ${kind} begynner klokka ni.`, {}, "untrusted") : undefined;
    if (kind === "retting") await tell(B, "shared", subject, `Vakta for ${kind} begynner klokka sju.`);
    const gate = pausedWriter();
    const first = gate.writer.apply(identity(A, "shared"), { kind: "conversation", ref: `ses-${A}`, trust: "trusted" }, { space: "shared", type: "semantic", subject, content: `Vakta for ${kind} begynner klokka åtte.`, confidence: 0.9, entities: [] });
    let second: Promise<unknown>;
    try {
      await gate.reached;
      second = kind === "retting" ? tell(B, "shared", subject, `Vakta for ${kind} begynner klokka ni.`)
        : kind === "godkjenning" ? writer.promoteFromQuarantine(identity(B, "shared"), "shared", proposal!.memory_item_id)
          : forget(B, "shared", subject);
      second.catch(() => undefined);
      await untilWaiting("advisory");
    } finally {
      gate.release();
    }
    await expect(first).resolves.toMatchObject({ op: "UPDATE" });
    await expect(second).resolves.toBeTruthy();
    const active = (await items("shared", subject)).filter((x) => x.status === "active");
    expect(active.map((x) => x.has_conflict)).toEqual(active.map(() => true));
    expect(active.length).toBe(kind === "glemsel" ? 1 : 2);
  });

  it("søkets «sist brukt»-oppdatering hopper over en rad en skriving holder, så søket og skrivingen ikke låser hverandre", async () => {
    await tell(A, "home", "kokeplate", "Kokeplata står på fire.");
    await tell(B, "home", "kokeplate", "Kokeplata står på fem.");
    const counted = async (): Promise<number[]> =>
      (await rows<{ n: number }>("SELECT access_count AS n FROM memory_items WHERE tenant_id = $1 AND space = 'home' AND split_part(subject, '#', 1) = 'kokeplate' ORDER BY owner_person_id", [T])).map((r) => r.n);
    const before = await counted();
    const gate = pausedWriter();
    const search = pausedSearch();
    const writing = gate.writer.apply(identity(B, "home"), { kind: "conversation", ref: `ses-${B}`, trust: "trusted" }, { space: "home", type: "semantic", subject: "kokeplate", content: "Kokeplata står på seks.", confidence: 0.9, entities: [] });
    writing.catch(() => undefined);
    let searching: Promise<Array<{ content: string }>> | undefined;
    let waited: NodeJS.Timeout | undefined;
    try {
      await gate.reached; // skrivingen holder nå B sin rad og skal etterpå merke A sin
      searching = search.retriever.search(identity(A, "home"), { spaces: ["home"], query: "Kokeplata", limit: 20 });
      searching.catch(() => undefined);
      await Promise.race([search.reached, new Promise((_, reject) => { waited = setTimeout(() => reject(new Error("søket venter på en rad skrivingen holder")), 10_000); })]);
      gate.release();
      await untilWaiting("transactionid"); // skrivingen venter på A sin rad, som søket holder
    } finally {
      clearTimeout(waited);
      gate.release();
      search.release();
    }
    await expect(writing).resolves.toMatchObject({ op: "UPDATE" });
    expect((await searching!).map((r) => r.content)).toEqual(expect.arrayContaining(["Kokeplata står på fire.", "Kokeplata står på fem."]));
    // Bare raden ingen skriving holdt ble talt.
    expect((await counted()).map((n, i) => n - before[i]!)).toEqual([1, 0]);
  });

  /**
   * En gjenfinning der transaksjonen har egen, lang `lock_timeout` («61s», lengre enn testens frist), og der «sist brukt» kan sove før raden låses (så andre rekker
   * å endre den etter at setningen har tatt øyeblikksbildet sitt). Noterer fristen rett før COMMIT.
   */
  function watchedSearch(sleepSeconds = 0): { retriever: MemoryRetriever; timeoutAtCommit: () => string | undefined } {
    let atCommit: string | undefined;
    let slowed = sleepSeconds === 0;
    const pool = {
      connect: async () => {
        const client = await app.connect();
        return {
          query: async (text: string, values?: unknown[]) => {
            if (text === "BEGIN") {
              await client.query(text);
              return client.query("SET LOCAL lock_timeout = '61s'");
            }
            if (text === "COMMIT") atCommit = (await client.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value")).rows[0]!.value;
            if (sleepSeconds > 0 && text.includes("FOR NO KEY UPDATE")) {
              const slow = text.replace("= ANY($1) FOR NO KEY UPDATE", `= ANY($1) AND pg_sleep(${sleepSeconds}) IS NOT NULL FOR NO KEY UPDATE`);
              slowed = slow !== text;
              return client.query(slow, values);
            }
            return client.query(text, values);
          },
          release: (err?: Error) => client.release(err)
        } as unknown as pg.PoolClient;
      }
    } as unknown as pg.Pool;
    return { retriever: new MemoryRetriever(pool, embeddings), timeoutAtCommit: () => (slowed ? atCommit : "setningen ble ikke forsinket") };
  }

  const accessCount = async (id: string): Promise<number> => (await rows<{ n: number }>("SELECT access_count AS n FROM memory_items WHERE memory_item_id = $1", [id]))[0]!.n;

  it("en vellykket «sist brukt»-oppdatering lar transaksjonens `lock_timeout` stå", async () => {
    const row = await tell(A, "home", "frist", "Zzfristen gjelder fortsatt.");
    const search = watchedSearch();
    const found = await search.retriever.search(identity(A, "home"), { spaces: ["home"], query: "Zzfristen", kinds: ["item"], limit: 1 });
    expect(found.map((r) => r.memory_item_id)).toEqual([row.memory_item_id]);
    expect(await accessCount(row.memory_item_id)).toBe(1);
    expect(search.timeoutAtCommit()).toBe("61s");
  });

  it("har raden fått en oppdateringskjede underveis, gir søket opp «sist brukt» i stedet for å vente på skrivingen", async () => {
    const row = await tell(A, "home", "kjede", "Zzkjeden henger i boden.");
    const search = watchedSearch(2);
    const holder = await admin.connect();
    const writing = await admin.connect();
    let waited: NodeJS.Timeout | undefined;
    let searching: Promise<Array<{ memory_item_id: string }>> | undefined;
    try {
      searching = search.retriever.search(identity(A, "home"), { spaces: ["home"], query: "Zzkjeden", kinds: ["item"], limit: 1 });
      searching.catch(() => undefined);
      const deadline = Date.now() + 20_000;
      while ((await rows<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE '%last_accessed_at%'"))[0]!.n === 0) {
        if (Date.now() > deadline) throw new Error("søket kom aldri til «sist brukt»");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // En nøkkellås (slik fremmednøkkelsjekken tar), en fullført endring og en pågående endring: raden har nå en oppdateringskjede.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM memory_items WHERE memory_item_id = $1 FOR KEY SHARE", [row.memory_item_id]);
      await admin.query("UPDATE memory_items SET has_conflict = true WHERE memory_item_id = $1", [row.memory_item_id]);
      await writing.query("BEGIN");
      await writing.query("UPDATE memory_items SET has_conflict = false WHERE memory_item_id = $1", [row.memory_item_id]);
      const found = await Promise.race([searching, new Promise<never>((_, reject) => { waited = setTimeout(() => reject(new Error("søket venter på skrivingen")), 15_000); })]);
      expect(found.map((r) => r.memory_item_id)).toEqual([row.memory_item_id]);
    } finally {
      clearTimeout(waited);
      await writing.query("ROLLBACK");
      await holder.query("ROLLBACK");
      writing.release();
      holder.release();
      await searching?.catch(() => undefined);
    }
    expect(await accessCount(row.memory_item_id)).toBe(0);
    expect(search.timeoutAtCommit()).toBe("61s");
  });

  it("den korte fristen for «sist brukt» blir ikke med forbindelsen videre etter søket", async () => {
    const row = await tell(A, "home", "lekk", "Zzlekken er tettet.");
    const client = await app.connect();
    try {
      await client.query("SET lock_timeout = '61s'");
      // Samme forbindelse før, under og etter søket, slik neste bruker av bassenget ville fått den.
      const pool = { connect: async () => ({ query: (text: string, values?: unknown[]) => client.query(text, values), release: () => undefined }) } as unknown as pg.Pool;
      const found = await new MemoryRetriever(pool, embeddings).search(identity(A, "home"), { spaces: ["home"], query: "Zzlekken", kinds: ["item"], limit: 1 });
      expect(found.map((r) => r.memory_item_id)).toEqual([row.memory_item_id]);
      expect(await accessCount(row.memory_item_id)).toBe(1);
      expect((await client.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value")).rows[0]!.value).toBe("61s");
    } finally {
      await client.query("RESET lock_timeout").catch(() => undefined);
      client.release();
    }
  });

  it.each([["40P01", true], ["42501", false]] as const)("feiler «sist brukt» med %s, gir søket opp bare oppdateringen når det er en låsekonflikt", async (code, givesUp) => {
    const row = await tell(A, "home", `feilkode.${code}`, `Zzfeil${code.toLowerCase()} står i loggen.`);
    // En ekte serverfeil med den koden i stedet for selve oppdateringen.
    const pool = {
      connect: async () => {
        const client = await app.connect();
        return {
          query: (text: string, values?: unknown[]) => (text.includes("last_accessed_at = now()") ? client.query(`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '${code}'; END $$`) : client.query(text, values)),
          release: (err?: Error) => client.release(err)
        } as unknown as pg.PoolClient;
      }
    } as unknown as pg.Pool;
    const searching = new MemoryRetriever(pool, embeddings).search(identity(A, "home"), { spaces: ["home"], query: `Zzfeil${code.toLowerCase()}`, kinds: ["item"], limit: 1 });
    if (givesUp) expect((await searching).map((r) => r.memory_item_id)).toEqual([row.memory_item_id]);
    else await expect(searching).rejects.toMatchObject({ code });
    expect(await accessCount(row.memory_item_id)).toBe(0);
  });
});

describe("gjennom uttrekket", { timeout: 120_000 }, () => {
  it("den andre retter og glemmer sitt eget utsagn: emnet vises uten suffiks, det blir aldri en tredje rad, og «glem» treffer egen rad", async () => {
    const lines = ["Heisen er i tredje oppgang.", "Heisen er i femte oppgang.", "Heisen er i sjette oppgang.", "Glem at heisen er i sjette oppgang."] as const;
    const add = (subject: string, content: string) => ({ type: "semantic", subject, content, confidence: 0.9 });
    script.set(lines[0], () => [add("heis.oppgang", lines[0])]);
    script.set(lines[1], (find) => [add(find("tredje oppgang").subject, lines[1])]);
    script.set(lines[2], (find) => [add(find("femte oppgang").subject, lines[2])]);
    script.set(lines[3], (find) => [{ ...add(find("sjette oppgang").subject, "Heisen i sjette oppgang."), op: "INVALIDATE" }]);
    await say(A, "project", lines[0]);
    await say(B, "project", lines[1]);
    await say(B, "project", lines[2]);
    expect((await items("project", "heis.oppgang")).map((x) => [x.owner, x.content])).toEqual([[A, lines[0]], [B, lines[2]]]);
    expect(seen.get(lines[2])!.map((h) => h.subject)).toEqual(expect.arrayContaining(["heis.oppgang"]));
    expect([...seen.values()].flat().filter((h) => h.subject.includes("#person-"))).toEqual([]);
    expect(await say(B, "project", lines[3])).toEqual([{ op: "INVALIDATE", memory_item_id: expect.any(String) }]);
    expect((await items("project", "heis.oppgang")).map((x) => [x.owner, x.status])).toEqual([[A, "active"], [B, "invalidated"]]);
  });

  it("den andre uten egen rad: «glem» merker den førstes faktum, og ytringens episode får faktumets nivå", async () => {
    const fact = await tell(A, "shared", "nokkel.plass", "Nøkkelen ligger i blomsterpotta.", { sensitivity_floor: "sensitive" });
    const line = "Glem at nøkkelen ligger i blomsterpotta.";
    expect(itemSensitivity("shared", { subject: "", content: line })).toBe("normal");
    script.set(line, (find) => [{ type: "semantic", subject: find("blomsterpotta").subject, content: "Nøkkelen i blomsterpotta.", confidence: 0.9, op: "INVALIDATE" }]);
    expect(await say(B, "shared", line)).toEqual([{ op: "CONFLICT_FLAGGED", memory_item_id: fact.memory_item_id }]);
    expect((await items("shared", "nokkel.plass")).map((x) => [x.status, x.has_conflict])).toEqual([["active", true]]);
    expect(await episodeLevel(B, line)).toBe("sensitive");
  });
});

/** Det nattsveipet gjør: dagssammendrag av dagens aktive episodiske minner, så ugyldiggjøring med konsolideringsgrunnen. */
async function consolidate(space: MemorySpace, day = DAY): Promise<void> {
  const system = identity("system-memory-retention", space);
  const active = await rows<{ id: string }>("SELECT memory_item_id AS id FROM memory_items WHERE tenant_id = $1 AND space = $2 AND status = 'active' AND type = 'episodic' ORDER BY created_at", [T, space]);
  await summaries.generateDaily(system, space, day);
  for (const row of active) await writer.invalidate(system, space, row.id, "consolidated_into_daily_summary");
}

describe("«glem» etter dagskonsolideringen", { timeout: 120_000 }, () => {
  it("glemselen revideres på den arkiverte raden, så en senere sletting av en annen i samme sammendrag aldri aktiverer den igjen", async () => {
    const fact = async (person: string, subject: string, content: string, extra: Partial<MemoryCandidate> = {}) =>
      (await writer.apply(identity(person, "business"), { kind: "conversation", ref: `ses-${person}`, trust: "trusted" }, { space: "business", type: "episodic", subject, content, confidence: 0.9, entities: [], ...extra }, { observedAt: `${DAY}T12:00:00Z` })).memory_item_id;
    const boat = await fact(A, "baatsalg", "Vi selger seilbåten i mai.", { sensitivity_floor: "sensitive" });
    const rowboat = await fact(A, "robaat", "Vi har en robåt på land.");
    const direct = await fact(A, "henger", "Vi låner bort hengeren i juni.");
    const earlier = await fact(A, "kajakk", "Vi har en kajakk i boden.");
    const theirs = await fact(B, "verksted", "Jeg besøkte verkstedet i dag.");
    expect(await forget(A, "business", "kajakk", "episodic")).toMatchObject({ op: "INVALIDATE" });
    await consolidate("business");

    const line = "Glem at vi selger seilbåten i mai.";
    expect(itemSensitivity("business", { subject: "", content: line })).toBe("normal");
    script.set(line, (find) => [{ type: "episodic", subject: find("seilbåten").subject, content: "Salget av seilbåten.", confidence: 0.9, op: "INVALIDATE" }]);
    expect(await say(A, "business", line)).toEqual([{ op: "INVALIDATE", memory_item_id: boat }]);
    expect(seen.get(line)!.filter((h) => h.content.includes("seilbåten"))).toEqual([{ type: "episodic", subject: "baatsalg", content: "Vi selger seilbåten i mai.", archived: true }]);
    expect(seen.get(line)!.filter((h) => h.content.includes("kajakk") || h.content.includes("robåt"))).toEqual([]);
    expect(await lastInvalidation(boat)).toBe("owner_negation");
    expect(await episodeLevel(A, line)).toBe("sensitive");

    // Etter glemselen vises raden aldri igjen, og en annens arkiverte faktum vises aldri.
    const again = "Ta seilbåten og verkstedet ut av minnet.";
    await say(A, "business", again);
    expect(seen.get(again)!.filter((h) => h.content.includes("seilbåten") || h.content.includes("verkstedet"))).toEqual([]);

    // Uten uttrekk: samme vei for et arkivert faktum.
    expect(await forget(A, "business", "henger", "episodic")).toEqual({ op: "INVALIDATE", memory_item_id: direct });

    const scope: ErasureScope = { type: "person", tenant_id: T, person_id: B };
    const preview = await svc.previewErasure(scope);
    expect(preview.affected["memory_items_reactivated"]).toBe(1);
    const result = await svc.executeErasure({ scope, requestId: `req-rom-${randomUUID()}`, identity: identity(A, "personal"), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    const state = await rows<{ id: string; status: string }>("SELECT memory_item_id AS id, status FROM memory_items WHERE memory_item_id = ANY($1) ORDER BY subject", [[boat, rowboat, direct, earlier, theirs]]);
    expect(Object.fromEntries(state.map((x) => [x.id, x.status]))).toEqual({ [boat]: "invalidated", [rowboat]: "active", [direct]: "invalidated", [earlier]: "invalidated" });
  });

  it("et gammelt arkivert faktum finnes også når personen har mange nyere arkiverte rader", async () => {
    const day = "2026-02-02";
    const fact = async (subject: string, content: string) =>
      (await writer.apply(identity(A, "project"), { kind: "conversation", ref: `ses-${A}`, trust: "trusted" }, { space: "project", type: "episodic", subject, content, confidence: 0.9, entities: [] }, { observedAt: `${day}T12:00:00Z` })).memory_item_id;
    const old = await fact("kano", "Vi har en kano ved brygga.");
    for (let n = 0; n < 200; n += 1) await fact(`ting.${n}`, `Vi har en ting nummer ${n} i lageret.`);
    await consolidate("project", day);
    const line = "Glem at vi har en kano.";
    script.set(line, (find) => [{ type: "episodic", subject: find("kano").subject, content: "Kanoen.", confidence: 0.9, op: "INVALIDATE" }]);
    expect(await say(A, "project", line)).toEqual([{ op: "INVALIDATE", memory_item_id: old }]);
  });

  /** Et episodisk faktum med fast dag, så et dagssammendrag for dagen tar det med. */
  const episodic = async (person: string, space: MemorySpace, day: string, subject: string, content: string): Promise<string> =>
    (await writer.apply(identity(person, space), { kind: "conversation", ref: `ses-${person}`, trust: "trusted" }, { space, type: "episodic", subject, content, confidence: 0.9, entities: [] }, { observedAt: `${day}T12:00:00Z` })).memory_item_id;
  /** Uttrekket svarer «glem» på det viste faktumet som inneholder `needle`. */
  const forgetting = (line: string, needle: string): void => {
    script.set(line, (find) => [{ type: "episodic", subject: find(needle).subject, content: `${needle}.`, confidence: 0.9, op: "INVALIDATE" }]);
  };

  it("bøyde former finner det arkiverte faktumet, det best passende vises først, og høyst seks vises", async () => {
    const day = "2026-02-12";
    const canoe = await episodic(A, "project", day, "farkost", "Jeg har en kano ved brygga.");
    for (let n = 1; n <= 8; n += 1) await episodic(A, "project", day, `brygge.${n}`, `Brygge nummer ${n} ble malt.`);
    // Fra en annen dag: ugyldiggjort av konsolideringen, men ikke med i noe sammendrag, så den kan aldri reaktiveres og tar ingen plass.
    await episodic(A, "project", "2026-02-11", "naust", "Jeg har en kano ved den gamle brygga i naustet.");
    await consolidate("project", day);
    const line = "Kanoen ved brygga er solgt, så glem den.";
    forgetting(line, "kano");
    expect(await say(A, "project", line)).toEqual([{ op: "INVALIDATE", memory_item_id: canoe }]);
    const archived = seen.get(line)!.filter((h) => h.archived);
    expect(archived).toHaveLength(6);
    expect(archived[0]!.content).toContain("kano");
    expect(archived.map((h) => h.content).filter((c) => c.includes("naustet"))).toEqual([]);
  });

  it("emnets deler og ord langt ute i en ytring finner det arkiverte faktumet", async () => {
    const day = "2026-02-14";
    const dog = await episodic(A, "home", day, "hund.navn", "Han heter Balder.");
    const bike = await episodic(A, "home", day, "sykkel", "Jeg har en gul sykkel.");
    await consolidate("home", day);
    const named = "Glem navnet på hunden.";
    forgetting(named, "Balder");
    expect(await say(A, "home", named)).toEqual([{ op: "INVALIDATE", memory_item_id: dog }]);
    // En svært lang tale-ytring: det viktige kommer etter mange andre innholdsord.
    const filler = Array.from({ length: 80 }, (_, n) => `småprat${n}`).join(" ");
    const long = `I går kveld ryddet vi lenge i garasjen sammen med naboene, ungene lekte ute, middagen ble sen, det regnet, ${filler}, og forresten: sykkelen er solgt, så glem den.`;
    forgetting(long, "sykkel");
    expect(await say(A, "home", long)).toEqual([{ op: "INVALIDATE", memory_item_id: bike }]);
  });

  it("ord med aksent finnes i arkivsøket", async () => {
    const day = "2026-02-18";
    const avenue = await episodic(A, "home", day, "tur", "Vi går tur i en allé.");
    await consolidate("home", day);
    const line = "Glem det med alléen, den er felt.";
    forgetting(line, "allé");
    expect(await say(A, "home", line)).toEqual([{ op: "INVALIDATE", memory_item_id: avenue }]);
  });

  it("et ord sagt med aksent finner et arkivert faktum lagret uten den", async () => {
    const day = "2026-03-10";
    const corner = await episodic(A, "home", day, "hjorne", "Vi har en kafe på hjørnet.");
    await consolidate("home", day);
    const line = "Glem det med kaféen, den er stengt.";
    forgetting(line, "kafe");
    expect(await say(A, "home", line)).toEqual([{ op: "INVALIDATE", memory_item_id: corner }]);
  });

  it("et ord med aksent skyves ikke ut av arkivhintet av nyere rader med det vanlige ordet uten aksent", async () => {
    const day = "2026-03-12";
    const tea = await episodic(A, "home", day, "drikke", "Jeg drikker maté hver morgen.");
    for (let n = 1; n <= 7; n += 1) await episodic(A, "home", day, `middag.${n}`, `Vi lagde mat til gjester, runde ${n}.`);
    await consolidate("home", day);
    const line = "Glem det med maté, det er slutt.";
    forgetting(line, "maté");
    expect(await say(A, "home", line)).toEqual([{ op: "INVALIDATE", memory_item_id: tea }]);
    // Raden med ytringens eget ord vises først.
    expect(seen.get(line)!.filter((h) => h.archived)[0]!.content).toContain("maté");
  });

  it("et faktum lagret uten aksenten vises selv om mange nyere rader deler andre ord med ytringen", async () => {
    const day = "2026-03-14";
    const corner = await episodic(A, "project", day, "hjorne", "Vi har en kafe på hjørnet.");
    for (let n = 1; n <= 7; n += 1) await episodic(A, "project", day, `runde.${n}`, `Jeg går runde ${n} om kvelden.`);
    await consolidate("project", day);
    const line = "Glem det med kaféen, jeg går ikke dit mer.";
    forgetting(line, "kafe");
    expect(await say(A, "project", line)).toEqual([{ op: "INVALIDATE", memory_item_id: corner }]);
  });

  it("«glem» tar med et godkjent forslag om emnet og føres på den arkiverte hovedraden, uten å merke andre", async () => {
    const day = "2026-02-16";
    const painted = await episodic(A, "business", day, "maling", "Jeg har malt trappa blå.");
    await episodic(B, "business", day, "innom", "Jeg var innom i dag.");
    await consolidate("business", day);
    const proposal = await writer.apply(identity(A, "business"), { kind: "tool", ref: `memory.propose:ses-${A}`, trust: "untrusted" }, { space: "business", type: "episodic", subject: "maling", content: "Trappa er malt grønn.", confidence: 0.9, entities: [] });
    expect(await writer.promoteFromQuarantine(identity(A, "business"), "business", proposal.memory_item_id)).toBe(true);
    const door = await episodic(B, "business", day, "maling", "Jeg har malt døra rød.");

    expect(await forget(A, "business", "maling", "episodic")).toEqual({ op: "INVALIDATE", memory_item_id: proposal.memory_item_id });
    expect(await lastInvalidation(painted)).toBe("owner_negation");
    expect((await crossAudit(door)).map((a) => a.type)).not.toContain("memory.cross_person_negation");
    const scope: ErasureScope = { type: "person", tenant_id: T, person_id: B };
    const result = await svc.executeErasure({ scope, requestId: `req-rom-${randomUUID()}`, identity: identity(A, "personal") });
    expect(result.status, result.error).toBe("completed");
    const state = await rows<{ id: string; status: string }>("SELECT memory_item_id AS id, status FROM memory_items WHERE memory_item_id = ANY($1)", [[painted, proposal.memory_item_id]]);
    expect(Object.fromEntries(state.map((x) => [x.id, x.status]))).toEqual({ [painted]: "invalidated", [proposal.memory_item_id]: "invalidated" });
  });

  /** Et forslag om emnet (ubetrodd kilde) som eieren har godkjent: et aktivt søsken av hovedraden, datert til `day`. */
  const approved = async (space: MemorySpace, day: string, subject: string, content: string, type: "semantic" | "episodic" = "episodic"): Promise<string> => {
    const proposal = await writer.apply(identity(A, space), { kind: "tool", ref: `memory.propose:ses-${A}`, trust: "untrusted" }, { space, type, subject, content, confidence: 0.9, entities: [] }, { observedAt: `${day}T12:00:00Z` });
    expect(await writer.promoteFromQuarantine(identity(A, space), space, proposal.memory_item_id)).toBe(true);
    return proposal.memory_item_id;
  };
  const statuses = async (ids: string[]): Promise<Record<string, string>> =>
    Object.fromEntries((await rows<{ id: string; status: string }>("SELECT memory_item_id AS id, status FROM memory_items WHERE memory_item_id = ANY($1)", [ids])).map((x) => [x.id, x.status]));
  const eraseB = async (): Promise<void> => {
    const result = await svc.executeErasure({ scope: { type: "person", tenant_id: T, person_id: B }, requestId: `req-rom-${randomUUID()}`, identity: identity(A, "personal") });
    expect(result.status, result.error).toBe("completed");
  };

  it("«glem» føres på hver egne arkiverte rad om emnet, også et godkjent forslag", async () => {
    const day = "2026-02-20";
    const main = await episodic(A, "business", day, "gjerde", "Jeg har malt gjerdet blått.");
    const sibling = await approved("business", day, "gjerde", "Gjerdet er malt grønt.");
    await episodic(B, "business", day, "besok.gjerde", "Jeg var innom og så gjerdet.");
    await consolidate("business", day);
    expect(await forget(A, "business", "gjerde", "episodic")).toEqual({ op: "INVALIDATE", memory_item_id: main });
    for (const id of [main, sibling]) expect(await lastInvalidation(id)).toBe("owner_negation");
    await eraseB();
    expect(await statuses([main, sibling])).toEqual({ [main]: "invalidated", [sibling]: "invalidated" });
  });

  it("«glem» med en gjeldende hovedrad føres også på et arkivert forslag om emnet", async () => {
    const day = "2026-02-22";
    const main = await episodic(A, "business", day, "portmaling", "Jeg har malt porten rød.");
    const sibling = await approved("business", day, "portmaling", "Porten er malt gul.");
    await episodic(B, "business", day, "besok.port", "Jeg var innom og så porten.");
    await consolidate("business", day);
    // Hovedraden sies på nytt og er gjeldende igjen; forslaget står fortsatt arkivert.
    expect(await writer.apply(identity(A, "business"), { kind: "conversation", ref: `ses-${A}`, trust: "trusted" }, { space: "business", type: "episodic", subject: "portmaling", content: "Porten er malt rød på nytt.", confidence: 0.9, entities: [] })).toMatchObject({ memory_item_id: main });
    expect(await statuses([main, sibling])).toEqual({ [main]: "active", [sibling]: "invalidated" });
    expect(await forget(A, "business", "portmaling", "episodic")).toEqual({ op: "INVALIDATE", memory_item_id: main });
    expect(await lastInvalidation(sibling)).toBe("owner_negation");
    await eraseB();
    expect(await statuses([main, sibling])).toEqual({ [main]: "invalidated", [sibling]: "invalidated" });
  });

  const archive = (space: MemorySpace, id: string) => writer.invalidate(identity("system-memory-retention", space), space, id, "consolidated_into_daily_summary");

  it("arkiveres en rad mens «glem» pågår, føres glemselen på den likevel, og de andre radene tas med", async () => {
    const day = "2026-03-04";
    const main = await episodic(A, "business", day, "lykt", "Vi har en lykt i boden.");
    const sibling = await approved("business", day, "lykt", "Lykta er blå.");
    const door = await episodic(B, "business", day, "lykt", "Jeg har en lykt i gangen.");
    // Konsolideringen tar hovedraden etter oppslaget, før den ugyldiggjøres.
    const racing = interruptedWriter(main, async () => {
      await summaries.generateDaily(identity("system-memory-retention", "business"), "business", day);
      await archive("business", main);
    });
    expect(await racing.writer.invalidateBySubject(identity(A, "business"), "business", "episodic", "lykt", "owner_negation")).toEqual({ op: "INVALIDATE", memory_item_id: sibling });
    expect(racing.interrupted()).toBe(true);
    for (const id of [main, sibling]) expect(await lastInvalidation(id)).toBe("owner_negation");
    expect((await crossAudit(door)).map((a) => a.type)).not.toContain("memory.cross_person_negation");
    await eraseB();
    expect(await statuses([main, sibling])).toEqual({ [main]: "invalidated", [sibling]: "invalidated" });
  });

  it("har konsolideringen lest raden før «glem» kommer, venter «glem» på den og fører grunnen sin etterpå", async () => {
    const day = "2026-03-08";
    const mine = await episodic(A, "business", day, "lampe", "Jeg har en lampe i boden.");
    await episodic(B, "business", day, "besok.lampe", "Jeg var innom og så lampa.");
    const system = identity("system-memory-retention", "business");
    await summaries.generateDaily(system, "business", day);
    // Konsolideringen har lest raden og stopper før den skriver.
    const gate = pausedWriter("INSERT INTO memory_versions");
    const consolidating = gate.writer.invalidate(system, "business", mine, "consolidated_into_daily_summary");
    consolidating.catch(() => undefined);
    let negating: Promise<unknown> | undefined;
    try {
      await gate.reached;
      negating = forget(A, "business", "lampe", "episodic");
      negating.catch(() => undefined);
      const waiting = untilWaiting("transactionid");
      waiting.catch(() => undefined);
      await Promise.race([negating, waiting]);
    } finally {
      gate.release();
    }
    await expect(consolidating).resolves.toEqual({ op: "INVALIDATE", memory_item_id: mine });
    expect(await negating).toEqual({ op: "INVALIDATE", memory_item_id: mine });
    expect(await lastInvalidation(mine)).toBe("owner_negation");
    await eraseB();
    expect(await statuses([mine])).toEqual({ [mine]: "invalidated" });
  });

  it("er den eneste gjeldende raden arkivert underveis, svarer «glem» likevel at den er glemt", async () => {
    const only = (await tell(A, "home", "stige", "Stigen henger i boden.")).memory_item_id;
    const racing = interruptedWriter(only, () => archive("home", only));
    expect(await racing.writer.invalidateBySubject(identity(A, "home"), "home", "semantic", "stige", "owner_negation")).toEqual({ op: "INVALIDATE", memory_item_id: only });
    expect(racing.interrupted()).toBe(true);
    expect(await lastInvalidation(only)).toBe("owner_negation");
  });

  it("andre feil under «glem» kastes videre, og resten av radene røres ikke", async () => {
    const main = (await tell(A, "home", "bøtte", "Bøtta står i gangen.")).memory_item_id;
    const sibling = await approved("home", "2026-03-06", "bøtte", "Bøtta er rød.", "semantic");
    const failing = interruptedWriter(main, () => Promise.reject(new Error("lageret svarer ikke")));
    await expect(failing.writer.invalidateBySubject(identity(A, "home"), "home", "semantic", "bøtte", "owner_negation")).rejects.toThrow("lageret svarer ikke");
    expect(await statuses([main, sibling])).toEqual({ [main]: "active", [sibling]: "active" });
  });

  it("«glem» om ett emne tar ikke egne emner som bare begynner likt", async () => {
    const day = "2026-02-24";
    const canoe = await episodic(A, "business", day, "kano", "Vi har en kano på land.");
    const colour = await episodic(A, "business", day, "kano.farge", "Kanoen er grønn.");
    const plural = await episodic(A, "business", day, "kanoer", "Vi padler med to kanoer.");
    await episodic(B, "business", day, "besok.kano", "Jeg var innom og så kanoen.");
    await consolidate("business", day);
    const weight = await episodic(A, "business", day, "kano.vekt", "Kanoen veier tjue kilo.");
    expect(await forget(A, "business", "kano", "episodic")).toEqual({ op: "INVALIDATE", memory_item_id: canoe });
    for (const id of [colour, plural]) expect(await lastInvalidation(id)).toBe("consolidated_into_daily_summary");
    await eraseB();
    const state = await statuses([canoe, colour, plural, weight]);
    expect({ canoe: state[canoe], colour: state[colour], plural: state[plural], weight: state[weight] }).toEqual({ canoe: "invalidated", colour: "active", plural: "active", weight: "active" });
  });

  it("«glem» rører aldri en annens rad, heller ikke et forslag med samme emnebase som har mistet hovedraden sin (eldre eller innflyttede data)", async () => {
    const base = await tell(B, "home", "lagerplass", "Jeg bruker lagerplassen.");
    const open = await tell(B, "home", "lagerplass", "Den er full.", {}, "untrusted");
    const archived = await tell(B, "home", "lagerplass", "Den er tom.", {}, "untrusted");
    for (const p of [open, archived]) expect(await writer.promoteFromQuarantine(identity(B, "home"), "home", p.memory_item_id)).toBe(true);
    await admin.query("UPDATE memory_items SET subject = 'lagerplass.eldre' WHERE memory_item_id = $1", [base.memory_item_id]);
    await archive("home", archived.memory_item_id);
    const mine = await tell(A, "home", "lagerplass", "Vi har en lagerplass nede.");
    expect(await forget(A, "home", "lagerplass")).toEqual({ op: "INVALIDATE", memory_item_id: mine.memory_item_id });
    expect(await statuses([open.memory_item_id])).toEqual({ [open.memory_item_id]: "active" });
    expect(await lastInvalidation(archived.memory_item_id)).toBe("consolidated_into_daily_summary");
  });

  it("svarer modellen «glem» med det viste emnet til et godkjent forslag, glemmes nettopp forslaget", async () => {
    const main = await tell(A, "home", "port.farge", "Porten er rød.");
    const sibling = await approved("home", "2026-02-26", "port.farge", "Porten er oransje.", "semantic");
    const line = "Glem at porten er oransje.";
    script.set(line, (find) => [{ type: "semantic", subject: find("oransje").subject, content: "Oransje port.", confidence: 0.9, op: "INVALIDATE" }]);
    expect(await say(A, "home", line)).toEqual([{ op: "INVALIDATE", memory_item_id: sibling }]);
    expect(seen.get(line)!.find((h) => h.content.includes("oransje"))!.subject).toMatch(/#quarantined-[0-9a-f]{8}$/);
    expect(await statuses([main.memory_item_id, sibling])).toEqual({ [main.memory_item_id]: "active", [sibling]: "invalidated" });
  });

  it("det samme gjelder når det godkjente forslaget alt er arkivert: det glemmes, og bare det", async () => {
    const day = "2026-02-28";
    const main = await episodic(A, "home", day, "skjerm.farge", "Skjermen er hvit.");
    // Kort førsteord med vilje: det tilfeldige søskensuffikset foran lange ord kan ellers leses som et kontonummer, og da blir forslaget «special» og ikke med i sammendraget.
    const sibling = await approved("home", day, "skjerm.farge", "Den er svart.");
    await episodic(B, "home", day, "besok.skjerm", "Jeg var innom og så skjermen.");
    await consolidate("home", day);
    const line = "Glem at skjermen er svart.";
    forgetting(line, "svart");
    expect(await say(A, "home", line)).toEqual([{ op: "INVALIDATE", memory_item_id: sibling }]);
    await eraseB();
    expect(await statuses([main, sibling])).toEqual({ [main]: "active", [sibling]: "invalidated" });
  });
});

describe("etter sletting av den andre", { timeout: 120_000 }, () => {
  it("merket står uten noe av den slettedes tekst, og den førstes faktum er uendret", async () => {
    const mine = await tell(A, "home", "lager", "Verktøyet ligger i garasjen.");
    await tell(B, "home", "lager", "Verktøyet ligger på Kvistloftet.");
    await say(B, "home", "Jeg la verktøyet på Kvistloftet i går.");
    const gjest = await tell(B, "home", "ved", "Veden står under Kvisttrappa.");
    expect(await forget(A, "home", "ved")).toEqual({ op: "CONFLICT_FLAGGED", memory_item_id: gjest.memory_item_id });
    const scope: ErasureScope = { type: "person", tenant_id: T, person_id: B };
    const result = await svc.executeErasure({ scope, requestId: `req-rom-${randomUUID()}`, identity: identity(A, "personal") });
    expect(result.status, result.error).toBe("completed");
    expect(await items("home", "lager")).toEqual([{ id: mine.memory_item_id, owner: A, status: "active", has_conflict: true, content: "Verktøyet ligger i garasjen." }]);
    for (const sql of [
      "SELECT 1 FROM memory_items WHERE tenant_id = $1 AND (subject || ' ' || content) ILIKE '%kvist%'",
      "SELECT 1 FROM memory_versions WHERE tenant_id = $1 AND (subject || ' ' || content) ILIKE '%kvist%'",
      "SELECT 1 FROM memory_episodes WHERE tenant_id = $1 AND content ILIKE '%kvist%'",
      "SELECT 1 FROM summaries WHERE tenant_id = $1 AND content ILIKE '%kvist%'",
      "SELECT 1 FROM memory_profiles WHERE tenant_id = $1 AND content ILIKE '%kvist%'",
      "SELECT 1 FROM audit_events WHERE tenant_id = $1 AND payload::text ILIKE '%kvist%'"
    ]) expect((await rows(sql, [T])).length, sql).toBe(0);
  });
});
