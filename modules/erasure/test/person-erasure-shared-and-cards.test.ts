import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { ConfirmationStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding, MemoryWriter, type ExtractionAdapter, type MemoryCandidate } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * Person-omfanget: det som ikke er minnerader tømmes eller slettes, andres data står, og en annens skriving kan aldri endre personens rader. Ekte Postgres; syntetiske data.
 */
const T = "tenant-sc";
const P = "person-sc-owner";
const Q = "person-sc-other";
const R = "person-sc-third";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: ErasureService;
let writer: MemoryWriter;
const embeddings = new LocalHashEmbedding();

const identity = (person: string, space: MemorySpace = "personal"): IdentityContext => ({
  person_id: person, tenant_id: T, memory_space_id: space, session_id: `ses-${person}`, device_id: `dev-${person}`, channel: "api", auth_strength: "active"
});
const extractor: ExtractionAdapter = { async extract() { return []; } };

const rows = async <Row>(sql: string, params: unknown[] = []): Promise<Row[]> => (await admin.query(sql, params)).rows as Row[];
const count = async (sql: string, params: unknown[] = []): Promise<number> => (await rows<{ n: number }>(sql, params))[0]!.n;

const scopeOf = (person: string): ErasureScope => ({ type: "person", tenant_id: T, person_id: person });
const erase = (person: string, expectedCounts?: Record<string, number>) =>
  svc.executeErasure({ scope: scopeOf(person), requestId: `req-sc-${randomUUID()}`, identity: identity(P), ...(expectedCounts ? { expectedCounts } : {}) });
/** Forhåndsvisning og utførelse med bekreftede antall: avviker det utførte fra planen, rulles alt tilbake. */
async function eraseAsPreviewed(person: string) {
  const preview = await svc.previewErasure(scopeOf(person));
  const result = await erase(person, preview.affected);
  expect(result.status, result.error).toBe("completed");
  return { preview: preview.affected, result: result.record_counts };
}

const say = (person: string, subject: string, content: string, extra: Partial<MemoryCandidate> = {}, trust: "trusted" | "internal" | "untrusted" = "internal") =>
  writer.apply(identity(person), { kind: trust === "untrusted" ? "tool" : "conversation", ref: `ses-${person}`, trust }, { space: "personal", type: "preference", subject, content, confidence: 0.9, entities: [], ...extra });

async function card(id: string, person: string, status: string, executed = false): Promise<void> {
  await admin.query(
    `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, session_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, parameters, result, status, expires_at, executed_at)
     VALUES ($1, $2, $3, $4, 'tool', 'act', 'fp', 'bh', $1, $5, $6, $7, $8, now() + interval '1 hour', $9)`,
    [id, T, person, `ses-${person}`, JSON.stringify({ text: `innhold ${id}` }), JSON.stringify({ to: `mottaker ${id}` }), JSON.stringify({ ok: true, detail: `svar ${id}` }), status, executed ? new Date() : null]
  );
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-erasure-shared-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sc LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sc");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'person')", [T]);
  for (const space of ["personal", "home", "business"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-sc-${space}`, T, space]);
  for (const person of [P, Q, R]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${person}`, T, person]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`ses-${person}`, T, person, `dev-${person}`]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sc", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: P, owner_tenants: [T] } });
  svc = new ErasureService(app, policy, embeddings);
  writer = new MemoryWriter(app, embeddings, extractor, policy);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("skriveveien rører aldri en annens rader", { timeout: 120_000 }, () => {
  it("en annens like forslag eller utsagn aktiverer, endrer eller trekker ikke raden", async () => {
    const quarantined = await say(Q, "kaffevane", "Drikker kaffe uten melk.", {}, "untrusted");
    const active = await say(Q, "sykkelbod", "Sykkelen står i boden.");
    const mine = await say(R, "kaffevane", "Drikker kaffe uten melk.", {}, "trusted");
    expect(mine).toMatchObject({ op: "ADD", status: "active" });
    expect(mine.memory_item_id).not.toBe(quarantined.memory_item_id);
    expect((await say(R, "sykkelbod", "Sykkelen er flyttet til garasjen.", {}, "trusted")).memory_item_id).not.toBe(active.memory_item_id);
    expect(await writer.invalidateBySubject(identity(R), "personal", "preference", "sykkelbod", "owner_negation")).toMatchObject({ op: "INVALIDATE" });
    expect(await rows("SELECT memory_item_id, status, content FROM memory_items WHERE owner_person_id = $1 ORDER BY subject", [Q])).toEqual([
      { memory_item_id: quarantined.memory_item_id, status: "quarantined", content: "Drikker kaffe uten melk." },
      { memory_item_id: active.memory_item_id, status: "active", content: "Sykkelen står i boden." }
    ]);
    // Eierens egen, identiske ytring aktiverer sin egen karantenerte rad.
    expect(await say(Q, "kaffevane", "Drikker kaffe uten melk.", {}, "trusted")).toMatchObject({ op: "UPDATE", memory_item_id: quarantined.memory_item_id });
  });
});

describe("person-omfanget tømmer og sletter også det som ikke er minnerader", { timeout: 120_000 }, () => {
  it("bekreftelseskort: innholdet tømmes, ventende kort utløper, historiske statuser står, og andres kort er urørt", async () => {
    for (const [id, status, executed] of [["c-pending", "pending", false], ["c-approved", "approved", false], ["c-taken", "consumed", false], ["c-done", "consumed", true], ["c-rejected", "rejected", false], ["c-expired", "expired", false]] as const) await card(id, P, status, executed);
    await card("c-other", Q, "pending");
    const { preview, result } = await eraseAsPreviewed(P);
    expect(preview["confirmations_content"]).toBe(6);
    expect(result["confirmations_content"]).toBe(6);
    expect(await rows("SELECT confirmation_id AS id, status, summary, parameters, result FROM action_confirmations WHERE person_id = $1 ORDER BY confirmation_id", [P])).toEqual(
      [["c-approved", "expired"], ["c-done", "consumed"], ["c-expired", "expired"], ["c-pending", "expired"], ["c-rejected", "rejected"], ["c-taken", "expired"]].map(([id, status]) => ({ id, status, summary: { erased: true }, parameters: null, result: null }))
    );
    expect(await rows("SELECT status, summary->>'text' AS text FROM action_confirmations WHERE confirmation_id = 'c-other'")).toEqual([{ status: "pending", text: "innhold c-other" }]);
    // Et kall som kjørte mens slettingen ble utført får aldri lagret resultatet sitt på et tømt kort.
    await new ConfirmationStore(app).recordResult({ tenant_id: T }, "c-taken", { ok: true, detail: "sent til mottaker" });
    expect(await rows("SELECT result, status FROM action_confirmations WHERE confirmation_id = 'c-taken'")).toEqual([{ result: null, status: "consumed" }]);
    // En gjentatt sletting teller ingen tømte kort på nytt.
    expect((await eraseAsPreviewed(P)).result["confirmations_content"] ?? 0).toBe(0);
  });

  it("egne mål, beslutninger, risikoer og scenarier slettes utenfor virksomhetsrommene; virksomhetsrommet og andres står", async () => {
    for (const [suffix, space, owner] of [["p-home", "home", P], ["p-biz", "business", P], ["q-home", "home", Q]] as const) {
      await admin.query("INSERT INTO goals (goal_id, tenant_id, memory_space_id, title, owner_person_id, created_by) VALUES ($1, $2, $3, 't', $4, $4)", [`g-${suffix}`, T, space, owner]);
      await admin.query("INSERT INTO goal_key_results (key_result_id, goal_id, tenant_id, memory_space_id, title) VALUES ($1, $2, $3, $4, 'k')", [`k-${suffix}`, `g-${suffix}`, T, space]);
      await admin.query("INSERT INTO decision_log (decision_id, tenant_id, memory_space_id, title, rationale, decision_maker, owner_person_id, created_by) VALUES ($1, $2, $3, 't', 'r', 'owner', $4, $4)", [`d-${suffix}`, T, space, owner]);
      await admin.query("INSERT INTO risks (risk_id, tenant_id, memory_space_id, title, description, severity, probability, owner_person_id, created_by) VALUES ($1, $2, $3, 't', 'b', 'low', 'low', $4, $4)", [`r-${suffix}`, T, space, owner]);
      await admin.query("INSERT INTO scenarios (scenario_id, tenant_id, memory_space_id, title, assumptions, projected_outcome, owner_person_id, created_by) VALUES ($1, $2, $3, 't', 'a', 'o', $4, $4)", [`s-${suffix}`, T, space, owner]);
    }
    // Uten eier, men opprettet av personen: fortsatt personens eget. Med en ANNEN eier er det den andres, selv om personen opprettet det.
    await admin.query("INSERT INTO goals (goal_id, tenant_id, memory_space_id, title, created_by) VALUES ('g-p-created', $1, 'home', 't', $2)", [T, P]);
    await admin.query("INSERT INTO goals (goal_id, tenant_id, memory_space_id, title, owner_person_id, created_by) VALUES ('g-q-owned', $1, 'home', 't', $2, $3)", [T, Q, P]);
    const { result } = await eraseAsPreviewed(P);
    expect(result).toMatchObject({ goals: 2, goal_key_results: 1, decision_log: 1, risks: 1, scenarios: 1 });
    for (const [table, column, prefix] of [["goals", "goal_id", "g"], ["goal_key_results", "key_result_id", "k"], ["decision_log", "decision_id", "d"], ["risks", "risk_id", "r"], ["scenarios", "scenario_id", "s"]] as const) {
      const kept = table === "goals" ? [`${prefix}-p-biz`, `${prefix}-q-home`, `${prefix}-q-owned`] : [`${prefix}-p-biz`, `${prefix}-q-home`];
      expect((await rows<{ id: string }>(`SELECT ${column} AS id FROM ${table} ORDER BY 1`)).map((x) => x.id), table).toEqual(kept);
    }
  });

  it("selvendringsforespørslers sammendrag tømmes for personen, ikke for andre", async () => {
    for (const [id, person] of [["sm-p", P], ["sm-q", Q]] as const) {
      await admin.query(
        `INSERT INTO self_modification_requests (request_id, kind, risk, target_paths, branch, pr_number, pr_url, status, requested_by_person_id, summary, coding_tenant_id)
         VALUES ($1, 'change', 'requires_approval', '{x}', 'b', '1', 'u', 'awaiting_approval', $2, $3, $4)`,
        [id, person, `ønsket endring fra ${person}`, T]
      );
    }
    const { result } = await eraseAsPreviewed(P);
    expect(result["self_modification_requests_content"]).toBe(1);
    expect(await rows("SELECT request_id AS id, summary FROM self_modification_requests ORDER BY 1")).toEqual([
      { id: "sm-p", summary: "[slettet]" },
      { id: "sm-q", summary: `ønsket endring fra ${Q}` }
    ]);
  });

  it("andres minner som et slettet sammendrag erstattet, aktiveres igjen - ikke minner eieren har glemt", async () => {
    const mine = await say(P, "tur-p", "Dro på tur med bil.");
    const consolidated = await say(Q, "tur-q", "Dro på tur med tog.");
    const forgotten = await say(Q, "tur-q-glemt", "Dro på tur med buss.");
    const untouched = await say(Q, "tur-q-utenfor", "Dro på tur med båt.");
    const ids = [mine, consolidated, forgotten].map((o) => o.memory_item_id);
    await admin.query("INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by) VALUES ('sum-sc-mixed', $1, 'personal', 'daily', '2026-01-01', 'Sammendrag av tre turer.', $2, 'template')", [T, ids]);
    const system = identity("system-memory-retention");
    for (const id of ids) await writer.invalidate(system, "personal", id, "consolidated_into_daily_summary");
    await writer.invalidate(system, "personal", untouched.memory_item_id, "consolidated_into_daily_summary");
    // Eieren har i mellomtiden gjenopplivet og så glemt ett av minnene: det siste sporet gjelder.
    await say(Q, "tur-q-glemt", "Dro på tur med buss.", {}, "trusted");
    await writer.invalidate(identity(Q), "personal", forgotten.memory_item_id, "owner_negation");
    const { preview, result } = await eraseAsPreviewed(P);
    expect(preview["memory_items_reactivated"]).toBe(1);
    expect(result["memory_items_reactivated"]).toBe(1);
    expect(await rows("SELECT subject, status, valid_to IS NULL AS open FROM memory_items WHERE owner_person_id = $1 AND subject LIKE 'tur-%' ORDER BY subject", [Q])).toEqual([
      { subject: "tur-q", status: "active", open: true },
      { subject: "tur-q-glemt", status: "invalidated", open: false },
      { subject: "tur-q-utenfor", status: "invalidated", open: false }
    ]);
    expect(await count("SELECT count(*)::int AS n FROM memory_items WHERE owner_person_id = $1", [P])).toBe(0);
  });

  it("rester uten kjent opphav slettes: profil uten kilder, vektor uten rad, relasjon fra personens kilde og sammendrag uten kilder", async () => {
    const mine = await say(P, "verksted", "Bruker verkstedet til bilen.", { entities: [{ kind: "organisasjon", name: "Verksted Sentrum" }, { kind: "ting", name: "Bilen" }] });
    await say(Q, "verksted-q", "Bruker samme verksted.", { entities: [{ kind: "organisasjon", name: "Verksted Sentrum" }, { kind: "ting", name: "Bilen" }] });
    const entity = async (name: string): Promise<string> => (await rows<{ id: string }>("SELECT entity_id AS id FROM entities WHERE name = $1", [name]))[0]!.id;
    const source = async (itemId: string): Promise<string> => (await rows<{ id: string }>("SELECT source_id AS id FROM memory_items WHERE memory_item_id = $1", [itemId]))[0]!.id;
    const [shop, car] = [await entity("Verksted Sentrum"), await entity("Bilen")];
    // Entitetene deles med en annen person og står; relasjonen kommer fra personens samtale og går, den andres står.
    await admin.query("INSERT INTO relations (relation_id, tenant_id, space, from_entity, to_entity, kind, source_id) VALUES ('rel-p', $1, 'personal', $2, $3, 'brukes_av', $4)", [T, shop, car, await source(mine.memory_item_id)]);
    await admin.query("INSERT INTO relations (relation_id, tenant_id, space, from_entity, to_entity, kind, source_id) VALUES ('rel-none', $1, 'personal', $2, $3, 'annet', NULL)", [T, shop, car]);
    await admin.query("INSERT INTO memory_profiles (tenant_id, space, content, source_item_ids) VALUES ($1, 'home', 'Profil uten kjente kilder.', '{}') ON CONFLICT (tenant_id, space) DO UPDATE SET content = EXCLUDED.content, source_item_ids = '{}'", [T]);
    await admin.query("INSERT INTO memory_vectors (ref_kind, ref_id, tenant_id, space, model, dim, embedding) VALUES ('episode', 'ep-borte', $1, 'personal', 'gammel-modell', 2, '{0.1,0.2}'), ('summary', 'sum-borte', $1, 'personal', 'gammel-modell', 2, '{0.1,0.2}'), ('item', 'mem-borte', $1, 'personal', 'gammel-modell', 2, '{0.1,0.2}')", [T]);
    await admin.query(
      `INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by)
       VALUES ('sum-sc-unknown', $1, 'home', 'daily', '2026-01-02', 'Sammendrag uten kilder.', '{}', 'template'), ('sum-sc-empty-day', $1, 'home', 'daily', '2026-01-03', 'Ingen nye minner 2026-01-03.', '{}', 'template')`,
      [T]
    );
    await eraseAsPreviewed(P);
    expect((await rows<{ id: string }>("SELECT relation_id AS id FROM relations ORDER BY 1")).map((x) => x.id)).toEqual(["rel-none"]);
    expect(await count("SELECT count(*)::int AS n FROM memory_profiles WHERE space = 'home'")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM memory_vectors WHERE model = 'gammel-modell'")).toBe(0);
    expect((await rows<{ id: string }>("SELECT summary_id AS id FROM summaries ORDER BY 1")).map((x) => x.id)).not.toContain("sum-sc-unknown");
    expect((await rows<{ id: string }>("SELECT summary_id AS id FROM summaries ORDER BY 1")).map((x) => x.id)).toContain("sum-sc-empty-day");
  });
});
