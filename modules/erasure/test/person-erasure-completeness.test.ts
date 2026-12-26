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
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, SummaryService, type ExtractionAdapter, type MemoryCandidate } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import { buildErasurePlanView } from "../src/memory-data-plan.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * En sletting på personomfang skal ta med alt gjenfinningsveiene leser for personen - ikke bare selve minneradene: episoder, vektorer, sammendrag, profil, entitetsgraf,
 * beslutninger/forpliktelser som kan spores til personens samtaler og innholdet i personens jobber. Beviset går gjennom de EKTE skriverne og den EKTE gjenfinningen: etter
 * slettingen finner ingen søk eller minneblokk innholdet, og en annen persons data (og delt entitet) står igjen. Syntetiske data; markøren «zzpmark» finnes kun i personens innhold.
 */
const T = "tenant-pec";
const OTHER_TENANT = "tenant-pec-b";
const P = "person-pec-owner";
const Q = "person-pec-other";
const SPACES: MemorySpace[] = ["personal", "home", "health"];
const MARK = "zzpmark";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: ErasureService;
let writer: MemoryWriter;
let retriever: MemoryRetriever;

const embeddings = new LocalHashEmbedding();

const identity = (person: string, session: string, space: MemorySpace = "personal", tenant = T): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: space, session_id: session, device_id: `dev-${person}`, channel: "api", auth_strength: "active"
});

/** Fakta-uttrekk med faste svar per ytring (episoden lagres alltid ordrett av skriveren). */
const FACTS = new Map<string, Array<Omit<MemoryCandidate, "space">>>();
const extractor: ExtractionAdapter = {
  async extract(text, who) {
    return (FACTS.get(text) ?? []).map((c) => ({ ...c, space: who.memory_space_id as MemorySpace }));
  }
};

async function say(who: IdentityContext, text: string, subject: string, content: string, entities: Array<{ kind: string; name: string }> = []): Promise<void> {
  FACTS.set(text, [{ type: "relation", subject, content, confidence: 0.9, entities }]);
  await writer.ingestText(who, { kind: "conversation", ref: who.session_id, trust: "internal" }, text);
}

const q = async <Row>(sql: string, params: unknown[] = []): Promise<Row[]> => (await admin.query(sql, params)).rows as Row[];
const count = async (sql: string, params: unknown[] = []): Promise<number> => (await q<{ n: number }>(sql, params))[0]!.n;

/** Radene i `table` for tenant T der HELE raden (alle kolonner) inneholder markøren. */
const marked = (table: string): Promise<number> => count(`SELECT count(*)::int AS n FROM ${table} t WHERE t.tenant_id = $1 AND lower(to_jsonb(t.*)::text) LIKE '%${MARK}%'`, [T]);

const MARKED_TABLES = ["messages", "memory_items", "memory_versions", "memory_episodes", "summaries", "memory_profiles", "entities", "decisions", "commitments", "tasks", "artifacts"];

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-person-erasure-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_pec LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_pec");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Person A', 'person'), ($2, 'Person B', 'person')", [T, OTHER_TENANT]);
  for (const [tenant, space] of [...SPACES.map((s) => [T, s] as const), [OTHER_TENANT, "personal"] as const]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
  }
  for (const person of [P, Q]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${person}`, T, person]);
  }
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [P, OTHER_TENANT]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('dev-pec-b', $1, $2, 'pc')", [OTHER_TENANT, P]);
  // Kun én aktiv økt per person: de øvrige er avsluttet.
  for (const [session, tenant, person, device, status] of [["ses-p1", T, P, `dev-${P}`, "active"], ["ses-p2", T, P, `dev-${P}`, "closed"], ["ses-q1", T, Q, `dev-${Q}`, "active"], ["ses-pb", OTHER_TENANT, P, "dev-pec-b", "closed"]]) {
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, $5)", [session, tenant, person, device, status]);
    await admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content) VALUES ($1, $2, $3, 'user', $4)", [`msg-${session}`, tenant, session, person === P ? `melding ${MARK}` : "melding fra den andre"]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_pec", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: P, owner_tenants: [T, OTHER_TENANT] } });
  svc = new ErasureService(app, policy, embeddings);
  writer = new MemoryWriter(app, embeddings, extractor, policy);
  retriever = new MemoryRetriever(app, embeddings);

  // Personens innhold: tre rom, egne entiteter, en delt entitet og en helse-ytring som kobler til samme entitet (lenken ligger i et annet rom enn entiteten).
  await say(identity(P, "ses-p1"), `Min kontakt er ${MARK} Alfa hos Delt Verksted.`, "kontakt", `Kontakten er ${MARK} Alfa hos Delt Verksted.`, [{ kind: "person", name: `${MARK} Alfa` }, { kind: "organisasjon", name: "Delt Verksted" }]);
  await say(identity(P, "ses-p2", "home"), `Nøkkelen ligger ved ${MARK} benken i gangen.`, "nokkel", `Nøkkelen ligger ved ${MARK} benken.`, [{ kind: "ting", name: `${MARK} benk` }]);
  await say(identity(P, "ses-p1", "health"), `Jeg tar en tablett ${MARK} hos ${MARK} Alfa hver morgen.`, "medisin", `Tar en tablett ${MARK} hver morgen.`, [{ kind: "person", name: `${MARK} Alfa` }]);
  // En oppdatering av samme faktum gir versjonshistorikk (med det gamle innholdet).
  await say(identity(P, "ses-p1"), `Kontakten ${MARK} Alfa hos Delt Verksted treffer jeg nå på mandager.`, "kontakt", `Kontakten er ${MARK} Alfa hos Delt Verksted, på mandager.`, [{ kind: "person", name: `${MARK} Alfa` }]);
  // Den andre personens innhold: et delt rom (personal) og et eget rom (home).
  await say(identity(Q, "ses-q1"), "Vi bruker alltid Delt Verksted til bilen vår.", "verksted", "Bruker Delt Verksted til bilen.", [{ kind: "organisasjon", name: "Delt Verksted" }]);
  await say(identity(Q, "ses-q1", "home"), "Sykkelen står i boden bak huset vårt.", "sykkel", "Sykkelen står i boden.", [{ kind: "ting", name: "Sykkelbod" }]);

  const day = (await q<{ d: string }>("SELECT DISTINCT observed_at::date::text AS d FROM memory_items"))[0]!.d;
  const summaries = new SummaryService(app, { embeddings });
  await summaries.generateDaily(identity(Q, "ses-q1"), "personal", day); // blandet: begge personers minner
  // Et sammendrag av KUN den andre personens minne skal overleve.
  const qHome = (await q<{ id: string }>("SELECT memory_item_id AS id FROM memory_items WHERE tenant_id = $1 AND owner_person_id = $2 AND space = 'home'", [T, Q]))[0]!.id;
  await admin.query("INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by) VALUES ('sum-q-home', $1, 'home', 'daily', $2, 'Sammendrag: sykkelen står i boden.', ARRAY[$3], 'template')", [T, day, qHome]);

  // Graf: relasjon mellom en egen og en delt entitet; beslutninger/forpliktelser med og uten sporbar kilde; frist uten kobling.
  const entity = async (name: string): Promise<string> => (await q<{ id: string }>("SELECT entity_id AS id FROM entities WHERE tenant_id = $1 AND name = $2", [T, name]))[0]!.id;
  await admin.query("INSERT INTO relations (relation_id, tenant_id, space, from_entity, to_entity, kind) VALUES ('rel-pec', $1, 'personal', $2, $3, 'jobber_hos')", [T, await entity(`${MARK} Alfa`), await entity("Delt Verksted")]);
  const sourceOf = async (ref: string): Promise<string> => (await q<{ id: string }>("SELECT source_id AS id FROM memory_sources WHERE tenant_id = $1 AND ref = $2 AND kind = 'conversation'", [T, ref]))[0]!.id;
  await admin.query("INSERT INTO decisions (decision_id, tenant_id, space, content, decided_at, source_id) VALUES ('dec-p', $1, 'personal', $2, now(), $3), ('dec-q', $1, 'personal', 'Vi bytter leverandør av vinterdekk.', now(), $4), ('dec-fri', $1, 'personal', 'Møterommet males til våren.', now(), NULL)", [T, `Beslutning om ${MARK}`, await sourceOf("ses-p1"), await sourceOf("ses-q1")]);
  await admin.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-pec-tool', $1, 'tool', 'memory.propose.owner:ses-p2', 'internal')", [T]);
  await admin.query("INSERT INTO commitments (commitment_id, tenant_id, space, content, source_id) VALUES ('com-p', $1, 'home', $2, 'src-pec-tool')", [T, `Lover å rydde ${MARK}`]);
  await admin.query("INSERT INTO deadlines (deadline_id, tenant_id, space, title, due_at) VALUES ('dl-pec', $1, 'personal', 'Årsfrist', now() + interval '30 days')", [T]);
  // En dokumentkilde som BÅDE personens og den andres minne bygger på (beslutningen står), og en kun personen bruker (beslutningen følger personen).
  await admin.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-pec-felles', $1, 'document', 'dok-felles', 'internal'), ('src-pec-egen', $1, 'document', 'dok-egen', 'internal')", [T]);
  await admin.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level) VALUES
       ('mi-pec-felles', $1, 'personal', $2, 'semantic', 'parkering', $4, 'src-pec-felles', now(), now(), 'internal'),
       ('mi-pec-egen', $1, 'personal', $2, 'semantic', 'nabo', $5, 'src-pec-egen', now(), now(), 'internal'),
       ('mi-qec-felles', $1, 'personal', $3, 'semantic', 'parkeringsplass', 'Felles dokument om parkering.', 'src-pec-felles', now(), now(), 'internal')`,
    [T, P, Q, `Avtale ${MARK} om parkering`, `Egen avtale ${MARK} med naboen`]
  );
  await admin.query("INSERT INTO decisions (decision_id, tenant_id, space, content, decided_at, source_id) VALUES ('dec-felles', $1, 'personal', 'Parkeringen deles.', now(), 'src-pec-felles'), ('dec-egen', $1, 'personal', $2, now(), 'src-pec-egen')", [T, `Egen beslutning ${MARK}`]);

  // Jobber: personens pågående jobb (med innhold, leie og artefakt) og den andres ferdige.
  const contract = JSON.stringify({ agent_profile: "research", goal: `Undersøk ${MARK}`, input: { data: { prompt: `spør om ${MARK}` } } });
  await admin.query(
    `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, result, checkpoint, last_error, worker_id, lease_expires_at, claimed_at, attempts)
     VALUES ('task-p', $1, $2, $3, 'running', $4::jsonb, $5::jsonb, $5::jsonb, $3, 'worker-pec', now() + interval '10 minutes', now(), 1)`,
    [T, P, `Undersøk ${MARK}`, contract, JSON.stringify({ svar: `funn om ${MARK}` })]
  );
  await admin.query("INSERT INTO artifacts (artifact_id, task_id, tenant_id, kind, name, content) VALUES ('art-p', 'task-p', $1, 'report', 'rapport', $2)", [T, `rapport om ${MARK}`]);
  await admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, result) VALUES ('task-q', $1, $2, 'Bestill vinterdekk', 'completed', '{\"agent_profile\":\"research\"}'::jsonb, '{\"svar\":\"bestilt\"}'::jsonb)", [T, Q]);
  await admin.query("INSERT INTO artifacts (artifact_id, task_id, tenant_id, kind, name, content) VALUES ('art-q', 'task-q', $1, 'report', 'kvittering', 'dekk bestilt')", [T]);

  // Den samme personen i en ANNEN tenant: skal aldri røres av slettingen i T.
  await say(identity(P, "ses-pb", "personal", OTHER_TENANT), "I det andre firmaet liker jeg grønn te om morgenen.", "te", "Liker grønn te om morgenen.");
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const SCOPE: ErasureScope = { type: "person", tenant_id: T, person_id: P };
const sum = (counts: Record<string, number>): number => Object.values(counts).reduce((a, n) => a + n, 0);
const erase = (requestId: string, expectedCounts?: Record<string, number>) =>
  svc.executeErasure({ scope: SCOPE, requestId, identity: identity(P, `ses-erase-${randomUUID()}`), ...(expectedCounts ? { expectedCounts } : {}) });

async function retrieved(person: string, session: string): Promise<string[]> {
  const texts: string[] = [];
  for (const spaces of [["personal", "home"], ["health"]] as MemorySpace[][]) {
    const who = identity(person, session, spaces[0]);
    const hits = await retriever.search(who, { spaces, query: `${MARK} Alfa benk tablett verksted sykkel`, limit: 50, touch: false });
    texts.push(...hits.map((h) => h.content));
  }
  for (const space of SPACES) texts.push((await retriever.contextWithMeta(identity(person, session, space), `Hva vet du om ${MARK}?`, { touch: false })).text);
  return texts;
}

describe("sletting på personomfang", () => {
  it("forutsetningen: innholdet finnes på alle lag før slettingen (ellers beviser testen ingenting)", async () => {
    for (const table of MARKED_TABLES) expect(await marked(table), table).toBeGreaterThan(0);
    expect(await count("SELECT count(*)::int AS n FROM memory_vectors v WHERE v.tenant_id = $1 AND v.ref_kind IN ('item','episode','summary')", [T])).toBeGreaterThan(5);
    expect((await retrieved(P, "ses-p2")).join("\n").toLowerCase()).toContain(MARK);
  });

  it("planen lister nøyaktig det som slettes, og utførelsen gir de samme tallene (ingen plan_changed)", async () => {
    const preview = await svc.previewErasure(SCOPE);
    const view = buildErasurePlanView(SCOPE, preview);
    const result = await erase("req-pec-1", preview.affected);
    expect(result.status, result.error).toBe("completed");
    expect(result.record_counts).toEqual(preview.affected);
    expect(view.deleted.map((d) => d.table)).toEqual(expect.arrayContaining([
      "memory_items", "memory_versions", "memory_item_entities", "memory_episodes", "memory_vectors", "summaries", "memory_profiles", "entities", "relations",
      "decisions", "commitments", "artifacts", "tasks_content", "messages", "sessions"
    ]));
  });

  it("ingen lagrede rader bærer innholdet, og gjenfinningen finner det ikke", async () => {
    for (const table of MARKED_TABLES) expect(await marked(table), table).toBe(0);
    expect((await retrieved(P, "ses-ny")).join("\n").toLowerCase()).not.toContain(MARK);
    expect((await retrieved(Q, "ses-q1")).join("\n").toLowerCase()).not.toContain(MARK);
  });

  it("ingen vektorer eller grafrester peker på slettede rader", async () => {
    expect(await count(
      `SELECT count(*)::int AS n FROM memory_vectors v WHERE v.tenant_id = $1
         AND ((v.ref_kind = 'item' AND NOT EXISTS (SELECT 1 FROM memory_items m WHERE m.memory_item_id = v.ref_id))
           OR (v.ref_kind = 'episode' AND NOT EXISTS (SELECT 1 FROM memory_episodes e WHERE e.episode_id = v.ref_id))
           OR (v.ref_kind = 'summary' AND NOT EXISTS (SELECT 1 FROM summaries s WHERE s.summary_id = v.ref_id)))`, [T])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM entities WHERE tenant_id = $1 AND name = $2", [T, `${MARK} benk`])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM relations WHERE tenant_id = $1", [T])).toBe(0);
  });

  it("den andre personens data, delt entitet, uspornbare beslutninger og frist står igjen; en annen tenant er urørt", async () => {
    expect(await count("SELECT count(*)::int AS n FROM memory_items WHERE tenant_id = $1 AND owner_person_id = $2", [T, Q])).toBe(3);
    expect(await count("SELECT count(*)::int AS n FROM memory_episodes WHERE tenant_id = $1 AND owner_person_id = $2", [T, Q])).toBe(2);
    expect((await q<{ name: string }>("SELECT name FROM entities WHERE tenant_id = $1 ORDER BY name", [T])).map((r) => r.name)).toEqual(["Delt Verksted", "Sykkelbod"]);
    expect((await q<{ summary_id: string }>("SELECT summary_id FROM summaries WHERE tenant_id = $1", [T])).map((r) => r.summary_id)).toEqual(["sum-q-home"]);
    expect((await q<{ decision_id: string }>("SELECT decision_id FROM decisions WHERE tenant_id = $1 ORDER BY 1", [T])).map((r) => r.decision_id)).toEqual(["dec-felles", "dec-fri", "dec-q"]);
    expect(await count("SELECT count(*)::int AS n FROM deadlines WHERE tenant_id = $1", [T])).toBe(1);
    const [theirs] = await q<{ goal: string; status: string; result: unknown }>("SELECT goal, status, result FROM tasks WHERE task_id = 'task-q'");
    expect(theirs).toEqual({ goal: "Bestill vinterdekk", status: "completed", result: { svar: "bestilt" } });
    expect(await count("SELECT count(*)::int AS n FROM artifacts WHERE artifact_id = 'art-q'")).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM memory_items WHERE tenant_id = $1", [OTHER_TENANT])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM memory_episodes WHERE tenant_id = $1", [OTHER_TENANT])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM messages WHERE tenant_id = $1", [OTHER_TENANT])).toBe(1);
  });

  it("jobbraden beholdes uten innhold og kan ikke fortsette", async () => {
    const [task] = await q<{ goal: string; status: string; contract: Record<string, unknown>; result: unknown; checkpoint: unknown; last_error: string | null; worker_id: string | null; cancel_requested: boolean; delivered: boolean }>(
      "SELECT goal, status, contract, result, checkpoint, last_error, worker_id, cancel_requested, delivered_at IS NOT NULL AS delivered FROM tasks WHERE task_id = 'task-p'"
    );
    expect(task).toEqual({ goal: "[slettet]", status: "cancelled", contract: { erased: true, agent_profile: "research" }, result: null, checkpoint: null, last_error: null, worker_id: null, cancel_requested: true, delivered: true });
  });

  it("alt tenant-omfanget ville fjernet, fjerner person-omfanget eller navngir det som beholdt (vakt mot stille hull ved nye tabeller)", async () => {
    const tenantTables = Object.keys((await svc.previewErasure({ type: "tenant", tenant_id: T })).affected);
    expect(tenantTables.length).toBeGreaterThan(100);
    const view = buildErasurePlanView(SCOPE, await svc.previewErasure(SCOPE));
    const covered = new Set([...view.deleted.map((d) => d.table), ...view.checked_empty, ...view.retained.flatMap((r) => r.tables)]);
    expect(tenantTables.filter((table) => !covered.has(table))).toEqual([]);
  });

  it("idempotent: en ny sletting finner ingenting igjen", async () => {
    const preview = await svc.previewErasure(SCOPE);
    expect(sum(preview.affected)).toBe(0);
    const again = await erase("req-pec-2", preview.affected);
    expect(again.status, again.error).toBe("completed");
    expect(sum(again.record_counts)).toBe(0);
  });

  it("rester etter en tidligere sletting uten det avledede (minner, økter og meldinger borte) tas med av en ny sletting", async () => {
    const R = "person-pec-rest";
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [R]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [R, T]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${R}`, T, R]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ('ses-r1', $1, $2, 'web', $3, 'active')", [T, R, `dev-${R}`]);
    await say(identity(R, "ses-r1", "home"), `Reservenøkkelen ligger i ${MARK} skuret.`, "reserve", `Reservenøkkelen ligger i ${MARK} skuret.`, [{ kind: "sted", name: `${MARK} skuret` }]);
    await admin.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-pec-rest', $1, 'tool', 'memory.propose:ses-r1', 'internal')", [T]);
    await admin.query("INSERT INTO commitments (commitment_id, tenant_id, space, content, source_id) VALUES ('com-r', $1, 'home', $2, 'src-pec-rest')", [T, `Rydde ${MARK} skuret`]);
    const itemIds = (await q<{ id: string }>("SELECT memory_item_id AS id FROM memory_items WHERE tenant_id = $1 AND owner_person_id = $2", [T, R])).map((r) => r.id);
    expect(itemIds.length).toBeGreaterThan(0);
    await admin.query("INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by) VALUES ('sum-r', $1, 'home', 'daily', '2026-01-02', $2, $3, 'template')", [T, `Sammendrag om ${MARK} skuret`, itemIds]);
    // Slik en tidligere sletting uten avledede data etterlot det: minnene (med koblinger og embeddings), meldinger og økt er borte; resten står.
    for (const table of ["memory_item_entities", "embeddings", "memory_links"]) {
      await admin.query(`DELETE FROM ${table} WHERE ${table === "memory_links" ? "from_item_id" : "memory_item_id"} = ANY($1)`, [itemIds]);
    }
    await admin.query("DELETE FROM memory_items WHERE memory_item_id = ANY($1)", [itemIds]);
    await admin.query("DELETE FROM sessions WHERE session_id = 'ses-r1'");
    const rest = ["memory_episodes", "summaries", "commitments", "entities"];
    for (const table of rest) expect(await marked(table), table).toBeGreaterThan(0);

    const scope: ErasureScope = { type: "person", tenant_id: T, person_id: R };
    const preview = await svc.previewErasure(scope);
    const result = await svc.executeErasure({ scope, requestId: "req-pec-rest", identity: identity(P, `ses-erase-${randomUUID()}`), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    for (const table of rest) expect(await marked(table), table).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM memory_vectors v WHERE v.tenant_id = $1 AND v.ref_kind = 'episode' AND NOT EXISTS (SELECT 1 FROM memory_episodes e WHERE e.episode_id = v.ref_id)", [T])).toBe(0);
  });
});
