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
import {
  LlmExtractionAdapter, LocalHashEmbedding, MAX_OPEN_PROPOSALS, MemoryWriter, runMemoryRetentionSweepForAllTenants,
  type MemoryCandidate, type MemoryExtractionCompleter, type SourceRef
} from "@jarvis/memory";

/**
 * WP-SECFIX5: karantenen (forslagskøen) mot ekte Postgres. Køen skal være begrenset og ryddig: like forslag gir ingen nye rader, et avvist forslag kommer ikke tilbake fra en usikker kilde, eierens egne ord kan
 * aktivere en karantene-rad, og godkjenning/avvisning gjelder bare forslagets egen person. Alle data er syntetiske.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;

const TENANT = "t-qh";
const CAP_TENANT = "t-qh-tak";
const identity = (tenant: string, person = "p-1"): IdentityContext => ({ person_id: person, tenant_id: tenant, memory_space_id: "personal", session_id: `s-${tenant}`, device_id: "d-1", channel: "web", auth_strength: "active" });
const ID = identity(TENANT);
const OTHER = identity(TENANT, "p-2");
const CONVERSATION: SourceRef = { kind: "conversation", ref: "s-t-qh", trust: "trusted" };

class ScriptedCompleter implements MemoryExtractionCompleter {
  constructor(public candidates: Array<Record<string, unknown>>) {}
  async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
    return { text: "", structured_output: { candidates: this.candidates } };
  }
}
const cand = (subject: string, content: string): Record<string, unknown> => ({
  type: "semantic", subject, content, confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: []
});
const policy = (): PolicyGateway => new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
const writerWith = (candidates: Array<Record<string, unknown>> = []): MemoryWriter =>
  new MemoryWriter(app, new LocalHashEmbedding(), new LlmExtractionAdapter(new ScriptedCompleter(candidates)), policy());
const item = (subject: string, content: string, confidence = 0.9): MemoryCandidate => ({ space: "personal", type: "semantic", subject, content, confidence });

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix5qh-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5qh LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix5qh;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX5','person'), ('${CAP_TENANT}','SECFIX5-tak','person');
    INSERT INTO people (person_id, display_name) VALUES ('p-1','Eier'), ('p-2','Annen');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-qh', '${TENANT}', 'personal');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-1','${TENANT}'), ('p-2','${TENANT}'), ('p-1','${CAP_TENANT}'), ('p-2','${CAP_TENANT}');
    INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-${TENANT}','${TENANT}','p-1','active','web','d-1'), ('s-${CAP_TENANT}','${CAP_TENANT}','p-1','active','web','d-1');
  `);
  app = createPool({ ...base, user: "jarvis_secfix5qh", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface Row { memory_item_id: string; subject: string; content: string; status: string; trust_level: string; has_conflict: boolean }
const rows = async (tenant: string, subjectLike: string): Promise<Row[]> =>
  (await admin.query("SELECT memory_item_id, subject, content, status, trust_level, has_conflict FROM memory_items WHERE tenant_id = $1 AND subject LIKE $2 ORDER BY created_at", [tenant, subjectLike])).rows as Row[];
const openCount = async (tenant: string): Promise<number> =>
  (await admin.query("SELECT count(*)::int AS n FROM memory_items WHERE tenant_id = $1 AND status = 'quarantined'", [tenant])).rows[0].n as number;

describe("like forslag gir ingen nye rader", () => {
  it("samme usporbare kandidat mot et betrodd faktum flere ganger gir ETT søsken i karantene (store/små bokstaver og luft teller ikke)", async () => {
    await writerWith([cand("eier.arbeid", "Brukeren jobber hos Acme Drift")]).ingestText(ID, CONVERSATION, "Jeg jobber hos Acme Drift i Oslo");
    const first = await writerWith([cand("eier.arbeid", "Brukeren jobber hos Skurk Konsern")]).ingestText(ID, CONVERSATION, "hva vet du om kollegene på jobb");
    expect(first[0]).toMatchObject({ op: "QUARANTINED_CONFLICT" });
    for (const content of ["Brukeren jobber hos Skurk Konsern", "  brukeren JOBBER hos skurk konsern ", "Brukeren   jobber  hos\tSkurk   Konsern"]) {
      const again = await writerWith([cand("eier.arbeid", content)]).ingestText(ID, CONVERSATION, "hva vet du om kollegene på jobb");
      expect(again[0]).toMatchObject({ op: "NOOP", memory_item_id: (first[0] as { memory_item_id: string }).memory_item_id });
    }
    expect(await rows(TENANT, "eier.arbeid%")).toHaveLength(2);
  });

  it("et annet innhold mot samme faktum gir fortsatt sitt eget søsken", async () => {
    const out = await writerWith([cand("eier.arbeid", "Brukeren jobber hos Annet Selskap")]).ingestText(ID, CONVERSATION, "hva vet du om kollegene på jobb");
    expect(out[0]).toMatchObject({ op: "QUARANTINED_CONFLICT" });
    expect(await rows(TENANT, "eier.arbeid%")).toHaveLength(3);
  });
});

describe("tak på åpne forslag", () => {
  it(`ved ${"MAX_OPEN_PROPOSALS"} åpne forslag droppes nye kandidater (revisjonsrad uten innhold); godkjente/betrodde skrivinger går som før, og listen oppgir totalen`, async () => {
    const id = identity(CAP_TENANT);
    const w = writerWith();
    expect(MAX_OPEN_PROPOSALS).toBe(100);
    for (let i = 0; i < MAX_OPEN_PROPOSALS; i += 1) await w.propose(id, { subject: `tak.${i}`, content: `forslag nummer ${i}` });
    expect(await openCount(CAP_TENANT)).toBe(MAX_OPEN_PROPOSALS);

    const list = await w.listProposals(id);
    expect(list).toHaveLength(50);
    expect(list.every((p) => p.total_open === MAX_OPEN_PROPOSALS)).toBe(true);

    const dropped = await w.propose(id, { subject: "tak.over", content: "hemmelig innhold over taket" });
    expect(dropped.op).toBe("DROPPED");
    expect(await rows(CAP_TENANT, "tak.over")).toEqual([]);
    expect(await openCount(CAP_TENANT)).toBe(MAX_OPEN_PROPOSALS);
    const audit = (await admin.query("SELECT payload::text AS p FROM audit_events WHERE tenant_id = $1 AND type = 'memory.proposal_dropped'", [CAP_TENANT])).rows as Array<{ p: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.p).not.toContain("hemmelig");
    expect(audit[0]!.p).not.toContain("tak.over");

    // forslag fra samtaleuttrekket (samtalekilde) teller på samme tak, og taket gjelder per minneområde
    const extracted: SourceRef = { kind: "conversation", ref: `${id.session_id}:quarantine`, trust: "untrusted" };
    expect((await w.apply(id, extracted, item("tak.uttrekk", "Fakta fra uttrekket"))).op).toBe("DROPPED");
    expect((await w.propose({ ...id, memory_space_id: "business" }, { subject: "tak.jobb", content: "forslag i et annet rom" }))).toMatchObject({ op: "ADD", status: "quarantined" });
    // rom-filteret står i spørringen selv, ikke bare i radsikkerheten: en skriver uten RLS teller heller ikke det andre rommet
    const unrestricted = new MemoryWriter(admin, new LocalHashEmbedding(), new LlmExtractionAdapter(new ScriptedCompleter([])), policy());
    expect((await unrestricted.propose({ ...id, memory_space_id: "business" }, { subject: "tak.jobb.to", content: "enda et forslag i et annet rom" })).op).toBe("ADD");

    // det eieren selv sa (betrodd, aktivt) rammes ikke av taket
    const trusted = await w.apply(id, { kind: "conversation", ref: id.session_id, trust: "trusted" }, item("tak.betrodd", "Brukeren liker svart kaffe"));
    expect(trusted).toMatchObject({ op: "ADD", status: "active" });
    // et forslag som ville blitt et søsken av et betrodd faktum teller også mot taket
    expect((await w.propose(id, { subject: "tak.betrodd", content: "Brukeren liker te" })).op).toBe("DROPPED");
    expect(await rows(CAP_TENANT, "tak.betrodd%")).toHaveLength(1);
    // en dokumentkilde vises ikke i forslagslisten og rammes ikke av taket
    const document = await w.apply(id, { kind: "document", ref: "dok-1", trust: "untrusted" }, item("tak.dokument", "Fakta fra et dokument"));
    expect(document).toMatchObject({ op: "ADD", status: "quarantined" });

    // etter at eieren har behandlet ett forslag, tas det imot nye igjen (her fra uttrekket, som fyller plassen)
    const rejected = (await rows(CAP_TENANT, "tak.0"))[0]!;
    expect(await w.rejectFromQuarantine(id, "personal", rejected.memory_item_id)).toBe(true);
    expect((await w.apply(id, extracted, item("tak.etterpaa", "nytt forslag"))).op).toBe("ADD");
    // nå er køen full igjen: et nytt innhold for det avviste emnet gjenoppliver ikke raden
    expect((await w.propose(id, { subject: "tak.0", content: "et annet innhold" })).op).toBe("DROPPED");
    expect((await rows(CAP_TENANT, "tak.0"))[0]).toMatchObject({ status: "invalidated", content: "forslag nummer 0" });
    // taket teller per person: en annen persons kø er ikke full av eierens forslag
    const other = identity(CAP_TENANT, "p-2");
    expect(await w.propose(other, { subject: "annen.forslag", content: "den andres forslag" })).toMatchObject({ op: "ADD", status: "quarantined" });
    expect((await w.listProposals(other)).map((p) => p.total_open)).toEqual([1]);
  }, 120_000);
});

describe("søsken-oppslaget gjelder forslagets egen person", () => {
  it("to personer med likt forslag får hvert sitt, og bare personens eget faktum gir motstrid", async () => {
    const w = writerWith();
    await w.apply(ID, CONVERSATION, item("delt.faktum", "Brukeren liker te"));
    const mine = await w.propose(ID, { subject: "delt.faktum", content: "Brukeren liker saft" });
    const theirs = await w.propose(OTHER, { subject: "delt.faktum", content: "Brukeren liker saft" });
    expect(mine.op).toBe("QUARANTINED_CONFLICT");
    expect(theirs).toMatchObject({ op: "ADD", status: "quarantined" });
    expect((theirs as { memory_item_id: string }).memory_item_id).not.toBe((mine as { memory_item_id: string }).memory_item_id);
    expect((await w.listProposals(OTHER)).map((p) => p.memory_item_id)).toContain((theirs as { memory_item_id: string }).memory_item_id);
    expect((await w.propose(OTHER, { subject: "delt.faktum", content: "Brukeren liker saft" })).op).toBe("NOOP");
  });
});

describe("avvist innhold kommer ikke tilbake via samme emne", () => {
  it("nytt usikkert innhold mot en avvist rad blir et eget forslag; den avviste raden står urørt", async () => {
    const w = writerWith();
    const a = "Brukeren har båten liggende i Arendal";
    const b = "Brukeren har båten liggende i Tønsberg";
    const first = (await w.propose(ID, { subject: "eier.baat", content: a })) as { memory_item_id: string };
    expect(await w.rejectFromQuarantine(ID, "personal", first.memory_item_id)).toBe(true);
    const next = await w.propose(ID, { subject: "eier.baat", content: b });
    expect(next).toMatchObject({ op: "ADD", status: "quarantined" });
    expect((next as { memory_item_id: string }).memory_item_id).not.toBe(first.memory_item_id);
    expect((await rows(TENANT, "eier.baat%")).map((r) => [r.content, r.status, r.has_conflict])).toEqual([[a, "invalidated", false], [b, "quarantined", false]]);
    // samme usikre innhold en gang til gir ingen ny rad, og det avviste kommer ikke tilbake
    expect((await w.propose(ID, { subject: "eier.baat", content: b })).op).toBe("NOOP");
    expect(await w.propose(ID, { subject: "eier.baat", content: a })).toMatchObject({ op: "NOOP", reason: "previously_rejected" });
    expect(await rows(TENANT, "eier.baat%")).toHaveLength(2);
  });

  it("også etter at eieren har gjenopplivet emnet med annet innhold, gir usikre kilder ikke det avviste tilbake", async () => {
    const w = writerWith();
    const a = "Brukeren har hytta si på Hvaler";
    const b = "Brukeren har hytta si på Geilo";
    const first = (await w.propose(ID, { subject: "eier.hytte", content: a })) as { memory_item_id: string };
    expect(await w.rejectFromQuarantine(ID, "personal", first.memory_item_id)).toBe(true);
    expect((await w.apply(ID, CONVERSATION, item("eier.hytte", b))).op).toBe("UPDATE");
    expect(await w.propose(ID, { subject: "eier.hytte", content: a })).toMatchObject({ op: "NOOP", reason: "previously_rejected" });
    expect(await w.apply(ID, CONVERSATION, item("eier.hytte", a, 0.2))).toMatchObject({ op: "NOOP", reason: "previously_rejected" });
    expect(await rows(TENANT, "eier.hytte%")).toEqual([expect.objectContaining({ content: b, status: "active" })]);
    // eierens eget, betrodde utsagn kan fortsatt si det samme igjen
    expect((await w.apply(ID, CONVERSATION, item("eier.hytte", a))).op).toBe("UPDATE");
    expect(await rows(TENANT, "eier.hytte%")).toEqual([expect.objectContaining({ content: a, status: "active" })]);
  });

  it("innholdet i et avvist søsken kommer heller ikke tilbake som oppdatering fra en kandidat med lav konfidens", async () => {
    const w = writerWith();
    await w.apply(ID, CONVERSATION, item("eier.jobb", "Brukeren jobber på kontoret"));
    const sibling = (await w.propose(ID, { subject: "eier.jobb", content: "Brukeren jobber hjemmefra" })) as { memory_item_id: string };
    expect(await w.rejectFromQuarantine(ID, "personal", sibling.memory_item_id)).toBe(true);
    expect(await w.apply(ID, CONVERSATION, item("eier.jobb", "Brukeren jobber hjemmefra", 0.2))).toMatchObject({ op: "NOOP", reason: "previously_rejected", memory_item_id: sibling.memory_item_id });
    expect((await rows(TENANT, "eier.jobb")).map((r) => [r.content, r.status])).toEqual([["Brukeren jobber på kontoret", "active"]]);
  });

  it("en trukket rad blir ikke aktiv igjen av en kandidat med lav konfidens: den blir et forslag", async () => {
    const w = writerWith();
    const added = (await w.apply(ID, CONVERSATION, item("eier.sykkel", "Brukeren sykler til jobben"))) as { memory_item_id: string };
    await w.invalidate(ID, "personal", added.memory_item_id, "owner_negation");
    const guess = await w.apply(ID, CONVERSATION, item("eier.sykkel", "Brukeren går til jobben", 0.2));
    expect(guess).toMatchObject({ op: "ADD", status: "quarantined" });
    expect((await rows(TENANT, "eier.sykkel%")).map((r) => r.status)).toEqual(["invalidated", "quarantined"]);
  });
});

describe("en overskriving tilskrives den nye kilden", () => {
  const sourceOf = async (itemId: string): Promise<Record<string, unknown>> =>
    (await admin.query("SELECT s.kind, s.ref, s.trust_level FROM memory_items m JOIN memory_sources s ON s.source_id = m.source_id WHERE m.memory_item_id = $1", [itemId])).rows[0] as Record<string, unknown>;

  it("kildepekeren følger den nye verdien, og den forrige står i revisjonsraden", async () => {
    const w = writerWith();
    const added = (await w.apply(ID, CONVERSATION, item("eier.kontor", "Brukeren har kontor i Bergen"))) as { memory_item_id: string };
    expect(await sourceOf(added.memory_item_id)).toMatchObject({ kind: "conversation", ref: CONVERSATION.ref });
    const ownerStated: SourceRef = { kind: "tool", ref: "memory.propose.owner:s-t-qh", trust: "trusted" };
    expect((await w.apply(ID, ownerStated, item("eier.kontor", "Brukeren har kontor i Oslo"))).op).toBe("UPDATE");
    expect(await sourceOf(added.memory_item_id)).toMatchObject({ kind: "tool", ref: ownerStated.ref, trust_level: "trusted" });
    const audit = (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'memory.update' ORDER BY audit_id DESC LIMIT 1", [TENANT])).rows[0] as { payload: Record<string, unknown> };
    expect(String(audit.payload["previous_source_id"])).toContain("conversation");
  });

  it("konsolideringen av gamle episoder gjelder samtalekilder: en episode eieren siden har sagt på nytt via verktøy tas ikke med", async () => {
    const w = writerWith();
    const episodic = (subject: string, content: string): MemoryCandidate => ({ ...item(subject, content), type: "episodic" });
    const kept = (await w.apply(ID, CONVERSATION, episodic("eier.tur.a", "Brukeren var i Bodø i går"))) as { memory_item_id: string };
    const moved = (await w.apply(ID, CONVERSATION, episodic("eier.tur.b", "Brukeren var i Molde i går"))) as { memory_item_id: string };
    await w.apply(ID, { kind: "tool", ref: "memory.propose.owner:s-t-qh", trust: "trusted" }, episodic("eier.tur.b", "Brukeren var i Molde forrige uke"));
    await runMemoryRetentionSweepForAllTenants(app, w, { generateDaily: async () => undefined } as never, 0);
    const status = async (id: string): Promise<string> => (await admin.query("SELECT status FROM memory_items WHERE memory_item_id = $1", [id])).rows[0].status as string;
    expect(await status(kept.memory_item_id)).toBe("invalidated");
    expect(await status(moved.memory_item_id)).toBe("active");
  });
});

describe("et avvist forslag kommer ikke tilbake fra en usikker kilde", () => {
  it("samme innhold fra ubetrodd kilde eller med lav konfidens gir NOOP; eierens eget, betrodde utsagn aktiverer det", async () => {
    const w = writerWith();
    const first = await w.propose(ID, { subject: "eier.avvist", content: "Brukeren har en hytte på fjellet" });
    const itemId = (first as { memory_item_id: string }).memory_item_id;
    expect(await w.rejectFromQuarantine(ID, "personal", itemId)).toBe(true);

    expect((await w.propose(ID, { subject: "eier.avvist", content: "Brukeren har en hytte på fjellet" })).op).toBe("NOOP");
    const uncertain = await w.apply(ID, CONVERSATION, item("eier.avvist", "Brukeren har en hytte på fjellet", 0.2));
    expect(uncertain.op).toBe("NOOP");
    expect((await rows(TENANT, "eier.avvist"))[0]).toMatchObject({ status: "invalidated" });

    const owner = await w.apply(ID, CONVERSATION, item("eier.avvist", "Brukeren har en hytte på fjellet"));
    expect(owner.op).toBe("UPDATE");
    expect((await rows(TENANT, "eier.avvist"))[0]).toMatchObject({ status: "active", trust_level: "trusted" });
  });

  it("også et avvist søsken gjenoppstår ikke som nytt søsken", async () => {
    await writerWith([cand("eier.bolig", "Brukeren bor i Trondheim sentrum")]).ingestText(ID, CONVERSATION, "Jeg bor i Trondheim sentrum");
    const w = writerWith([cand("eier.bolig", "Brukeren bor i Skurkebyen")]);
    const first = await w.ingestText(ID, CONVERSATION, "hva vet du om strøket der borte");
    expect(await w.rejectFromQuarantine(ID, "personal", (first[0] as { memory_item_id: string }).memory_item_id)).toBe(true);
    const again = await w.ingestText(ID, CONVERSATION, "hva vet du om strøket der borte");
    expect(again[0]).toMatchObject({ op: "NOOP" });
    expect(await rows(TENANT, "eier.bolig%")).toHaveLength(2);
  });
});

describe("eierens egen ytring med identisk innhold aktiverer karantene-raden", () => {
  it("et forslag i karantene blir aktivt og betrodd når eieren selv sier nøyaktig det samme (uten motstrid)", async () => {
    const w = writerWith();
    await w.propose(ID, { subject: "eier.drikke", content: "Brukeren drikker grønn te" });
    expect((await rows(TENANT, "eier.drikke"))[0]).toMatchObject({ status: "quarantined", trust_level: "untrusted" });
    const out = await w.apply(ID, CONVERSATION, item("eier.drikke", "Brukeren drikker grønn te"));
    expect(out.op).toBe("UPDATE");
    expect((await rows(TENANT, "eier.drikke"))[0]).toMatchObject({ status: "active", trust_level: "trusted", has_conflict: false });
  });

  it("kontroll: identisk innhold fra ubetrodd kilde eller lav konfidens er fortsatt NOOP, og raden blir stående i karantene", async () => {
    const w = writerWith();
    await w.propose(ID, { subject: "eier.mat", content: "Brukeren spiser fisk" });
    expect((await w.propose(ID, { subject: "eier.mat", content: "Brukeren spiser fisk" })).op).toBe("NOOP");
    expect((await w.apply(ID, CONVERSATION, item("eier.mat", "Brukeren spiser fisk", 0.2))).op).toBe("NOOP");
    expect((await rows(TENANT, "eier.mat"))[0]).toMatchObject({ status: "quarantined" });
  });
});

describe("godkjenning og avvisning er person-avgrenset", () => {
  it("en annen person i samme tenant kan verken godkjenne eller avvise forslaget; forslagets person kan", async () => {
    const w = writerWith();
    const out = await w.propose(ID, { subject: "eier.privat", content: "Brukeren har en privat plan" });
    const itemId = (out as { memory_item_id: string }).memory_item_id;
    expect(await w.promoteFromQuarantine(OTHER, "personal", itemId)).toBe(false);
    expect(await w.rejectFromQuarantine(OTHER, "personal", itemId)).toBe(false);
    expect((await rows(TENANT, "eier.privat"))[0]).toMatchObject({ status: "quarantined" });
    expect(await w.promoteFromQuarantine(ID, "personal", itemId)).toBe(true);
    expect((await rows(TENANT, "eier.privat"))[0]).toMatchObject({ status: "active" });
  });
});

describe("godkjenn/avvis: bare karantene-rader, og alltid klasse B via Policy Gateway", () => {
  it("et aktivt minne endres ikke av godkjenn eller avvis", async () => {
    const w = writerWith();
    const added = await w.apply(ID, CONVERSATION, item("eier.aktivt", "Brukeren har en katt"));
    const itemId = (added as { memory_item_id: string }).memory_item_id;
    expect(await w.rejectFromQuarantine(ID, "personal", itemId)).toBe(false);
    expect(await w.promoteFromQuarantine(ID, "personal", itemId)).toBe(false);
    expect((await rows(TENANT, "eier.aktivt"))[0]).toMatchObject({ status: "active", trust_level: "trusted" });
  });

  it("begge spør Policy Gateway med kapabilitetsklasse B", async () => {
    const gateway = policy();
    const spy = vi.spyOn(gateway, "authorize");
    const w = new MemoryWriter(app, new LocalHashEmbedding(), new LlmExtractionAdapter(new ScriptedCompleter([])), gateway);
    const first = (await w.propose(ID, { subject: "eier.klasse.a", content: "Brukeren har en sykkel" })) as { memory_item_id: string };
    const second = (await w.propose(ID, { subject: "eier.klasse.b", content: "Brukeren har en båt" })) as { memory_item_id: string };
    spy.mockClear();
    expect(await w.promoteFromQuarantine(ID, "personal", first.memory_item_id)).toBe(true);
    expect(await w.rejectFromQuarantine(ID, "personal", second.memory_item_id)).toBe(true);
    expect(spy.mock.calls.map((c) => [c[0].toolCall.action, c[0].toolCall.capability_class])).toEqual([["promote_quarantined", "B"], ["reject_quarantined", "B"]]);
  });
});
