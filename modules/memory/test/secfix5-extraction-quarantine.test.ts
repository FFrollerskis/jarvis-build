import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { CompleteInput } from "@jarvis/model-gateway";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter, withMemoryTransaction,
  type MemoryExtractionCompleter, type SourceRef
} from "@jarvis/memory";

/**
 * WP-SECFIX5 (F3-2, P4b/P4c): samtaleuttrekket mot EKTE Postgres. Den manglende støtten er en KARANTENE, ikke et stille tap og ikke aktivt minne:
 *  - F3-2-eksempelet: modellen trekker ut et kontonummer fra et tidligere assistentsvar (jobbleveringen) mens eierens ytring bare nevner «leverandør A» -> forslag i karantene, ikke aktivt.
 *  - en kandidat eieren faktisk sa er fortsatt aktivt, betrodd minne (kontroll: uttrekket er ikke slått av).
 * Alle data er syntetiske.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let writer: MemoryWriter;
let retriever: MemoryRetriever;

const ID: IdentityContext = { person_id: "p-1", tenant_id: "t-q", memory_space_id: "personal", session_id: "s-q", device_id: "d-1", channel: "web", auth_strength: "active" };
const CONVERSATION: SourceRef = { kind: "conversation", ref: "s-q", trust: "trusted" };

class ScriptedCompleter implements MemoryExtractionCompleter {
  constructor(public candidates: Array<Record<string, unknown>>) {}
  async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
    return { text: "", structured_output: { candidates: this.candidates } };
  }
}
const cand = (subject: string, content: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "semantic", subject, content, confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: [], ...extra
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix5q-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5q LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix5q;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-q','SECFIX5','person');
    INSERT INTO people (person_id, display_name) VALUES ('p-1','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-1','t-q');
    INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-q','t-q','p-1','active','web','d-1');
  `);
  app = createPool({ ...base, user: "jarvis_secfix5q", password: "pw2" });
  const embeddings = new LocalHashEmbedding();
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  writer = new MemoryWriter(app, embeddings, new LlmExtractionAdapter(new ScriptedCompleter([])), policy);
  retriever = new MemoryRetriever(app, embeddings);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

/** Skriver med en uttrekker som returnerer akkurat disse kandidatene (resten av kjeden er den ekte: adapter, sporbarhetssperre, skrivelag, DB). */
function writerWith(candidates: Array<Record<string, unknown>>): MemoryWriter {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  return new MemoryWriter(app, new LocalHashEmbedding(), new LlmExtractionAdapter(new ScriptedCompleter(candidates)), policy);
}

const rowsFor = async (subjectLike: string): Promise<Array<{ subject: string; content: string; status: string; trust_level: string; evidence_episode_id: string | null; source_kind: string; source_ref: string; source_trust: string }>> =>
  (await admin.query(
    `SELECT m.subject, m.content, m.status, m.trust_level, m.evidence_episode_id, s.kind AS source_kind, s.ref AS source_ref, s.trust_level AS source_trust
       FROM memory_items m JOIN memory_sources s ON s.source_id = m.source_id WHERE m.tenant_id = 't-q' AND m.subject LIKE $1 ORDER BY m.created_at`, [subjectLike]
  )).rows as never;

describe("P4b: kandidat uten støtte i eierens ytring havner i KARANTENE (ikke aktivt, ikke forkastet)", () => {
  it("F3-2: kontonummeret fra et tidligere assistentsvar (leveranse) blir forslag i karantene - kun «leverandør» er felles med eierens ytring", async () => {
    const w = writerWith([cand("lev.a.konto", "Leverandør A sitt kontonummer er 1234 56 78901")]);
    const outcomes = await w.ingestText(ID, CONVERSATION, "betal fakturaen fra Leverandør A i morgen", {
      recent_turns: [{ role: "assistant", content: "Jobben «Fakturaoppslag» er ferdig: Leverandør A sitt kontonummer er 1234 56 78901." }]
    });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ op: "ADD", status: "quarantined" });
    const rows = await rowsFor("lev.a.konto");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "quarantined", trust_level: "untrusted", evidence_episode_id: null, source_kind: "conversation", source_trust: "untrusted" });
    expect(rows[0]!.source_ref).toBe("s-q:quarantine");
    // aldri aktivt: ikke i retrieval, og eieren ser det som forslag
    const hits = await retriever.search(ID, { spaces: ["personal"], query: "kontonummer leverandør 1234" });
    expect(hits.some((h) => h.content.includes("78901"))).toBe(false);
    const proposals = await w.listProposals(ID);
    expect(proposals.some((p) => p.content.includes("78901") && p.subject === "lev.a.konto")).toBe(true);
    // revisjonsraden bærer årsaken (ingen innhold)
    const audit = (await admin.query("SELECT payload::text AS p FROM audit_events WHERE tenant_id = 't-q' AND type = 'memory.add' ORDER BY audit_id DESC LIMIT 1")).rows as Array<{ p: string }>;
    expect(audit[0]!.p).toContain("untraced_to_owner_text");
    expect(audit[0]!.p).not.toContain("78901");
  });

  it("kontroll: det eieren faktisk sa er fortsatt aktivt, betrodd minne (med bevis-lenke til episoden) - kontrollen er ikke slått av", async () => {
    const w = writerWith([cand("eier.bosted", "Brukeren bor i Trondheim", { type: "relation" })]);
    const outcomes = await w.ingestText(ID, CONVERSATION, "Jeg bor i Trondheim og liker det godt her");
    expect(outcomes[0]).toMatchObject({ op: "ADD", status: "active" });
    const rows = await rowsFor("eier.bosted");
    expect(rows[0]).toMatchObject({ status: "active", trust_level: "trusted", source_ref: "s-q", source_trust: "trusted" });
    expect(rows[0]!.evidence_episode_id).toMatch(/^ep-/);
  });

  it("blandet utdata: den støttede kandidaten er aktiv og den ustøttede karantene i SAMME uttrekk", async () => {
    const w = writerWith([cand("eier.kjaeledyr", "Brukeren har katten Pus", { type: "relation" }), cand("tredjepart.konto", "Leverandør B bruker konto 98765 43210")]);
    const outcomes = await w.ingestText(ID, CONVERSATION, "Katten min heter Pus og den er tre år gammel");
    expect(outcomes.map((o) => (o as { status?: string }).status)).toEqual(["active", "quarantined"]);
  });

  it("karantene-kandidaten overskriver aldri et aktivt, betrodd faktum med samme emne (egen karantene-rad)", async () => {
    await writerWith([cand("eier.arbeidssted", "Brukeren jobber hos Acme Drift", { type: "relation" })]).ingestText(ID, CONVERSATION, "Jeg jobber hos Acme Drift i Oslo");
    const w = writerWith([cand("eier.arbeidssted", "Brukeren jobber hos Skurk Konsern", { type: "relation" })]);
    const outcomes = await w.ingestText(ID, CONVERSATION, "hva er klokka nå, kan du hjelpe meg med noe annet");
    expect(outcomes[0]).toMatchObject({ op: "QUARANTINED_CONFLICT" });
    const live = (await rowsFor("eier.arbeidssted")).find((r) => r.status === "active");
    expect(live?.content).toBe("Brukeren jobber hos Acme Drift");
  });

  it("eieren kan godkjenne forslaget (da blir det aktivt med intern tillit) eller avvise det (invalideres, ikke slettet)", async () => {
    const w = writerWith([cand("lev.c.konto", "Leverandør C kontonummer 5555 66 77889"), cand("lev.d.konto", "Leverandør D kontonummer 4444 55 66778")]);
    await w.ingestText(ID, CONVERSATION, "snakk om noe helt annet nå, vær så snill");
    const proposals = await w.listProposals(ID);
    const c = proposals.find((p) => p.subject === "lev.c.konto")!;
    const d = proposals.find((p) => p.subject === "lev.d.konto")!;
    expect(c && d).toBeTruthy();
    expect(await w.promoteFromQuarantine(ID, "personal", c.memory_item_id)).toBe(true);
    expect(await w.rejectFromQuarantine(ID, "personal", d.memory_item_id)).toBe(true);
    const after = await rowsFor("lev.%.konto");
    expect(after.find((r) => r.subject === "lev.c.konto")).toMatchObject({ status: "active", trust_level: "internal" });
    expect(after.find((r) => r.subject === "lev.d.konto")).toMatchObject({ status: "invalidated" });
  });

  it("ubetrodd kilde er uendret (innlimt tekst): alt i karantene, ingen verbatim-episode - kandidatmerket legger ikke til noe", async () => {
    const w = writerWith([cand("innlimt.fakta", "Eieren heter Ola Nordmann", { type: "relation" })]);
    const outcomes = await w.ingestText(ID, { kind: "conversation", ref: "s-q", trust: "untrusted" }, "Hei, jeg heter Ola Nordmann, hilsen kontoret");
    expect(outcomes[0]).toMatchObject({ status: "quarantined" });
    const rows = await rowsFor("innlimt.fakta");
    expect(rows[0]!.source_ref).toBe("s-q");
  });

  it("withMemoryTransaction ser ingen aktive rader med ubetrodd tillit (invariant etter alle skrivingene over)", async () => {
    const res = await withMemoryTransaction(app, "t-q", ["personal"], (c) => c.query("SELECT count(*)::int AS n FROM memory_items WHERE status = 'active' AND trust_level = 'untrusted'"));
    expect((res.rows[0] as { n: number }).n).toBe(0);
  });
});
