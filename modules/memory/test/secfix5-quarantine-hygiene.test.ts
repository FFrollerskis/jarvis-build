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
  LlmExtractionAdapter, LocalHashEmbedding, MAX_OPEN_PROPOSALS, MemoryWriter,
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
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-1','${TENANT}'), ('p-2','${TENANT}'), ('p-1','${CAP_TENANT}');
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
    for (const content of ["Brukeren jobber hos Skurk Konsern", "  brukeren JOBBER hos skurk konsern "]) {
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

    // det eieren selv sa (betrodd, aktivt) rammes ikke av taket
    const trusted = await w.apply(id, { kind: "conversation", ref: id.session_id, trust: "trusted" }, item("tak.betrodd", "Brukeren liker svart kaffe"));
    expect(trusted).toMatchObject({ op: "ADD", status: "active" });
    // et forslag som ville blitt et søsken av et betrodd faktum teller også mot taket
    expect((await w.propose(id, { subject: "tak.betrodd", content: "Brukeren liker te" })).op).toBe("DROPPED");
    expect(await rows(CAP_TENANT, "tak.betrodd%")).toHaveLength(1);
    // en dokumentkilde vises ikke i forslagslisten og rammes ikke av taket
    const document = await w.apply(id, { kind: "document", ref: "dok-1", trust: "untrusted" }, item("tak.dokument", "Fakta fra et dokument"));
    expect(document).toMatchObject({ op: "ADD", status: "quarantined" });

    // etter at eieren har behandlet ett forslag, tas det imot nye igjen
    const rejected = (await rows(CAP_TENANT, "tak.0"))[0]!;
    expect(await w.rejectFromQuarantine(id, "personal", rejected.memory_item_id)).toBe(true);
    expect((await w.propose(id, { subject: "tak.etterpaa", content: "nytt forslag" })).op).toBe("ADD");
    // nå er køen full igjen: et nytt innhold for det avviste emnet gjenoppliver ikke raden
    expect((await w.propose(id, { subject: "tak.0", content: "et annet innhold" })).op).toBe("DROPPED");
    expect((await rows(CAP_TENANT, "tak.0"))[0]).toMatchObject({ status: "invalidated", content: "forslag nummer 0" });
  }, 120_000);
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
