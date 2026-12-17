import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * WP-EV11 (migrasjon 285): utfalls- og evidenslageret følger Q-20-slettingen. Mot en EKTE Postgres (runtime-rollen: NOSUPERUSER/NOBYPASSRLS, så RLS og FK-ene gjelder) og den EKTE `ErasureService`:
 *  - memory_space-scope: alle fire tabeller i rommet slettes (barn før foreldre: ingen FK-brudd), andre rom og andre tenants er urørt.
 *  - tenant-scope: alle rom i tenanten, ingenting hos en annen tenant.
 *  - person-scope: beslutningstreet slettes som en enhet (også andre aktørers rader i treet, og trær som hører til personens eksperimenter); erstatningskjeder (`supersedes`) kuttes aldri; samme person-id i en ANNEN tenant er urørt.
 *  - forhåndsvisningen (tellemodus) er NØYAKTIG det som faktisk slettes (`expectedCounts` = forhåndsvisningen, ellers `plan_changed`), og tabellene står med 0 selv når personen ikke har noe der.
 *  - conversation-scope lar lageret stå (`session_id` er en ren korrelasjons-id uten innhold), og uten romkonteksten ser appen 0 rader (derfor slettes det INNENFOR rommets kontekst).
 * Rader settes inn med egne SQL-hjelpere (erasure-modulen kan aldri avhenge av utfallslageret), og telles med superbrukeren (omgår RLS).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: ErasureService;

const A = "ev11-er-tenant-a";
const B = "ev11-er-tenant-b";
const OWNER = "ev11-er-owner";
const P1 = "ev11-er-person-1";
const P2 = "ev11-er-person-2";
const P3 = "ev11-er-person-3";
const A_SPACES = ["business", "personal", "project"] as const;
const TABLES = ["outcome_ledger_observations", "outcome_ledger_actions", "outcome_ledger_decisions", "outcome_ledger_experiments"] as const;
type Table = (typeof TABLES)[number];
type Counts = Record<Table, number>;
const ZERO: Counts = { outcome_ledger_observations: 0, outcome_ledger_actions: 0, outcome_ledger_decisions: 0, outcome_ledger_experiments: 0 };
/** Det som `seedSpot` setter inn i ÉTT rom. */
const PER_SPOT: Counts = { outcome_ledger_observations: 6, outcome_ledger_actions: 4, outcome_ledger_decisions: 5, outcome_ledger_experiments: 2 };
const times = (c: Counts, k: number): Counts => ({
  outcome_ledger_observations: c.outcome_ledger_observations * k,
  outcome_ledger_actions: c.outcome_ledger_actions * k,
  outcome_ledger_decisions: c.outcome_ledger_decisions * k,
  outcome_ledger_experiments: c.outcome_ledger_experiments * k
});

const identity = (tenantId: string): IdentityContext => ({
  person_id: OWNER, tenant_id: tenantId, memory_space_id: "business", session_id: `sess-${tenantId}`, device_id: "dev-ev11-er", channel: "api", auth_strength: "active"
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev11-erasure-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_ev11_er LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_ev11_er");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}','ev11 er a','business'), ('${B}','ev11 er b','business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','${OWNER}');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${A}'), ('${OWNER}','${B}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES
      ('ms-ev11-a-business','${A}','business'), ('ms-ev11-a-personal','${A}','personal'), ('ms-ev11-a-project','${A}','project'), ('ms-ev11-a-health','${A}','health'),
      ('ms-ev11-b-business','${B}','business');
  `);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ev11_er", password: "pw2" });
  app.on("error", () => undefined);
  service = new ErasureService(
    app,
    new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [A, B] } }),
    new LocalHashEmbedding()
  );
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

// --- Egne innsettingshjelpere (rå SQL som superbruker: gyldige rader etter alle CHECK-er og triggere) --------------------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
interface Spot { readonly tenant: string; readonly space: string }
let seq = 0;
const newId = (prefix: string): string => `${prefix}_${(seq += 1).toString(16).padStart(32, "0")}`;
const scopeCols = (s: Spot, actor: string, key: string): Row => ({
  tenant_id: s.tenant, memory_space_id: s.space, actor_person_id: actor, source: "growth_experiment_projector", task_id: "task-er-1", session_id: "session-er-1", content_digest: "a".repeat(64), idempotency_key: key
});
async function insert(table: Table, row: Row): Promise<string> {
  const cols = Object.keys(row);
  await admin.query(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((c) => row[c]));
  return row["id"] as string;
}
const experiment = (s: Spot, actor: string, key: string): Promise<string> =>
  insert("outcome_ledger_experiments", {
    id: newId("oex"), ...scopeCols(s, actor, key), domain: "ads", method: "ab_test", control_arm_key: "control", treatment_arm_keys: ["variant_b"], control_share_bp: 5000, min_sample_per_arm: 100,
    primary_metric_key: "ctr", primary_metric_kind: "proportion", expected_direction: "increase", window_start: "2026-03-02T00:00:00Z", window_end: "2026-03-09T00:00:00Z", status: "registered"
  });
const decision = (s: Spot, actor: string, key: string, experimentId: string | null): Promise<string> =>
  insert("outcome_ledger_decisions", {
    id: newId("odc"), ...scopeCols(s, actor, key), domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative", subject_kind: "campaign", subject_id: "campaign-1", risk_class: "B", expected_metric_key: "ctr",
    expected_direction: "increase", expected_window_days: 7, decided_at: "2026-03-02T01:00:00Z", experiment_id: experimentId, arm: experimentId === null ? null : "variant_b"
  });
const action = (s: Spot, actor: string, key: string, decisionId: string): Promise<string> =>
  insert("outcome_ledger_actions", { id: newId("oac"), ...scopeCols(s, actor, key), decision_id: decisionId, action_ref_kind: "tool_execution", action_ref_id: "exec-1", status: "executed", acted_at: "2026-03-02T01:05:00Z" });
const observation = (s: Spot, actor: string, key: string, decisionId: string, experimentId: string | null, supersedes?: string): Promise<string> =>
  insert("outcome_ledger_observations", {
    id: newId("oob"), ...scopeCols(s, actor, key), decision_id: decisionId, experiment_id: experimentId, arm_key: experimentId === null ? null : "variant_b", metric_key: "ctr", metric_kind: "proportion", treatment_n: 1000, treatment_value: 120,
    control_n: 1000, control_value: 90, window_start: "2026-03-02T00:00:00Z", window_end: "2026-03-09T00:00:00Z", measurement_source_kind: "growth_experiment_outcome", measurement_source_id: "outcome-1", source_trust: "deterministic",
    verifier_kind: "rule", outcome_state: "SUCCESS", data_quality: "ok", confounders: [], method: experimentId === null ? "none" : "ab_test", causal_confidence: experimentId === null ? "none" : "high", ...(supersedes === undefined ? {} : { supersedes })
  });

/**
 * ÉTT rom: to eksperimenter (e1 = P1, e2 = P2) og fem beslutningstrær.
 *   T1  d1 (P1, e1): handling a1 (P1), observasjon o1 (P2) og o1b (P2) som ERSTATTER o1.   -> P1 og P2 er begge i treet (en erstatning er en ny måling av SAMME skriver, F-A7: kjeden krysser aldri aktører)
 *   T2  d2 (P2): a2 (P2), o2 (P2).                                                           -> kun P2
 *   T3  d3 (P2): a3 (P2), o3 (P1).                                                           -> en observasjon av P1 på P2s beslutning
 *   T4  d4 (P2, e1): o4 (P2).                                                                -> P2s beslutning på P1s eksperiment
 *   T5  d5 (P2, e2): a5 (P2), o5 (P2).                                                       -> kun P2, på P2s eget eksperiment
 * Totalt per rom: 6 observasjoner, 4 handlinger, 5 beslutninger, 2 eksperimenter (`PER_SPOT`).
 */
async function seedSpot(s: Spot): Promise<void> {
  const e1 = await experiment(s, P1, "e1");
  const e2 = await experiment(s, P2, "e2");
  const d1 = await decision(s, P1, "d1", e1);
  await action(s, P1, "a1", d1);
  const o1 = await observation(s, P2, "o1", d1, e1);
  await observation(s, P2, "o1b", d1, e1, o1);
  const d2 = await decision(s, P2, "d2", null);
  await action(s, P2, "a2", d2);
  await observation(s, P2, "o2", d2, null);
  const d3 = await decision(s, P2, "d3", null);
  await action(s, P2, "a3", d3);
  await observation(s, P1, "o3", d3, null);
  const d4 = await decision(s, P2, "d4", e1);
  await observation(s, P2, "o4", d4, e1);
  const d5 = await decision(s, P2, "d5", e2);
  await action(s, P2, "a5", d5);
  await observation(s, P2, "o5", d5, e2);
}

async function reseed(): Promise<void> {
  for (const table of TABLES) await admin.query(`DELETE FROM ${table}`);
  for (const space of A_SPACES) await seedSpot({ tenant: A, space });
  await seedSpot({ tenant: B, space: "business" });
}
beforeEach(reseed);

const counts = async (tenant: string, space?: string, actor?: string): Promise<Counts> => {
  const out = { ...ZERO };
  for (const table of TABLES) {
    const where = ["tenant_id = $1"];
    const values: string[] = [tenant];
    if (space !== undefined) { values.push(space); where.push(`memory_space_id = $${values.length}`); }
    if (actor !== undefined) { values.push(actor); where.push(`actor_person_id = $${values.length}`); }
    out[table] = ((await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where.join(" AND ")}`, values)).rows[0] as { n: number }).n;
  }
  return out;
};
const keys = async (table: Table, tenant: string, space: string): Promise<string[]> =>
  ((await admin.query(`SELECT idempotency_key AS k FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2 ORDER BY idempotency_key`, [tenant, space])).rows as Array<{ k: string }>).map((r) => r.k);
const ledgerOf = (affected: Record<string, number>): Counts => ({
  outcome_ledger_observations: affected["outcome_ledger_observations"] as number,
  outcome_ledger_actions: affected["outcome_ledger_actions"] as number,
  outcome_ledger_decisions: affected["outcome_ledger_decisions"] as number,
  outcome_ledger_experiments: affected["outcome_ledger_experiments"] as number
});

/** Forhåndsviser, kontrollerer at forhåndsvisningen ikke slettet noe, og utfører med forhåndsvisningen som bekreftet antall (avvik gir `plan_changed`). */
async function eraseConfirmed(scope: ErasureScope, requestId = `req-ev11-${randomUUID()}`) {
  const tenant = scope.tenant_id;
  const before = await counts(tenant);
  const preview = await service.previewErasure(scope);
  expect(await counts(tenant), "forhåndsvisningen sletter aldri").toEqual(before);
  const result = await service.executeErasure({ scope, requestId, identity: identity(tenant), expectedCounts: preview.affected });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe("completed");
  expect(result.record_counts, "kvitteringen = forhåndsvisningen").toEqual(preview.affected);
  return { preview, result, requestId };
}

describe("memory_space-scope: alle fire tabeller i rommet, barn før foreldre", () => {
  it("rom A/business: forhåndsvisning = utført sletting; de andre rommene og tenant B er urørt", async () => {
    expect(await counts(A)).toEqual(times(PER_SPOT, 3));
    const { preview } = await eraseConfirmed({ type: "memory_space", tenant_id: A, memory_space_id: "business" });
    expect(ledgerOf(preview.affected)).toEqual(PER_SPOT);
    expect(await counts(A, "business")).toEqual(ZERO);
    expect(await counts(A, "personal")).toEqual(PER_SPOT);
    expect(await counts(A, "project")).toEqual(PER_SPOT);
    expect(await counts(B)).toEqual(PER_SPOT);
  });

  it("selve SQL-en er avgrenset til rommet OGSÅ uten RLS (en superbruker-tilkobling omgår romregelen): den er ikke den eneste barrieren, og forhåndsvisningen er den samme", async () => {
    const unrestricted = new ErasureService(
      admin,
      new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [A, B] } }),
      new LocalHashEmbedding()
    );
    const scope: ErasureScope = { type: "memory_space", tenant_id: A, memory_space_id: "business" };
    const preview = await unrestricted.previewErasure(scope);
    expect(ledgerOf(preview.affected)).toEqual(PER_SPOT);
    expect(await counts(A)).toEqual(times(PER_SPOT, 3));
    const result = await unrestricted.executeErasure({ scope, requestId: `req-ev11-${randomUUID()}`, identity: identity(A), expectedCounts: preview.affected });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(await counts(A, "business")).toEqual(ZERO);
    expect(await counts(A, "personal")).toEqual(PER_SPOT);
    expect(await counts(A, "project")).toEqual(PER_SPOT);
    expect(await counts(B)).toEqual(PER_SPOT);
  });

  it("rommet `personal` i A: kun det rommet, selv om en beslutning peker på et eksperiment og en observasjon erstatter en annen", async () => {
    await eraseConfirmed({ type: "memory_space", tenant_id: A, memory_space_id: "personal" });
    expect(await counts(A, "personal")).toEqual(ZERO);
    expect(await counts(A, "business")).toEqual(PER_SPOT);
    expect(await counts(A, "project")).toEqual(PER_SPOT);
    expect(await counts(B)).toEqual(PER_SPOT);
  });

  it("et rom uten rader gir 0 på alle fire (nuller står eksplisitt i planen) og skader ingenting", async () => {
    const preview = await service.previewErasure({ type: "memory_space", tenant_id: A, memory_space_id: "health" });
    expect(ledgerOf(preview.affected)).toEqual(ZERO);
    const result = await service.executeErasure({ scope: { type: "memory_space", tenant_id: A, memory_space_id: "health" }, requestId: `req-ev11-${randomUUID()}`, identity: identity(A) });
    expect(result.status).toBe("completed");
    expect(await counts(A)).toEqual(times(PER_SPOT, 3));
    expect(await counts(B)).toEqual(PER_SPOT);
  });
});

describe("tenant-scope: alle rom i tenanten (også med `health`-gruppen), ingenting hos en annen tenant", () => {
  it("tenant A: forhåndsvisning = utført sletting, og B står urørt", async () => {
    const { preview } = await eraseConfirmed({ type: "tenant", tenant_id: A });
    expect(ledgerOf(preview.affected)).toEqual(times(PER_SPOT, 3));
    expect(await counts(A)).toEqual(ZERO);
    expect(await counts(B)).toEqual(PER_SPOT);
  });

  it("tenant B (ett rom): kun B slettes", async () => {
    await eraseConfirmed({ type: "tenant", tenant_id: B });
    expect(await counts(B)).toEqual(ZERO);
    expect(await counts(A)).toEqual(times(PER_SPOT, 3));
  });
});

describe("person-scope: beslutningstreet slettes som en enhet, andre personer og andre tenants står", () => {
  it("P1 i A: egne rader, trær der P1 er aktør på en observasjon/handling/beslutning, og trær på P1s eksperiment - i ALLE rom; P1 i tenant B er urørt", async () => {
    const { preview } = await eraseConfirmed({ type: "person", tenant_id: A, person_id: P1 });
    // per rom: eksperiment e1; beslutningene d1 (aktør), d3 (observasjon o3), d4 (eksperiment e1); deres handlinger a1, a3 og observasjoner o1, o1b, o3, o4
    expect(ledgerOf(preview.affected)).toEqual(times({ outcome_ledger_observations: 4, outcome_ledger_actions: 2, outcome_ledger_decisions: 3, outcome_ledger_experiments: 1 }, 3));
    for (const space of A_SPACES) {
      expect(await keys("outcome_ledger_decisions", A, space), `beslutninger ${space}`).toEqual(["d2", "d5"]);
      expect(await keys("outcome_ledger_actions", A, space), `handlinger ${space}`).toEqual(["a2", "a5"]);
      expect(await keys("outcome_ledger_observations", A, space), `observasjoner ${space}`).toEqual(["o2", "o5"]);
      expect(await keys("outcome_ledger_experiments", A, space), `eksperimenter ${space}`).toEqual(["e2"]);
    }
    expect(await counts(A, undefined, P1), "ingen rad med P1 som aktør igjen i A").toEqual(ZERO);
    expect(await counts(B)).toEqual(PER_SPOT);
    expect((await counts(B, undefined, P1)).outcome_ledger_observations).toBeGreaterThan(0);
  });

  it("P2 i A: alle fem trær (P2 er aktør i hvert av dem) og eget eksperiment; P1s eksperiment står igjen uten beslutninger", async () => {
    const { preview } = await eraseConfirmed({ type: "person", tenant_id: A, person_id: P2 });
    expect(ledgerOf(preview.affected)).toEqual(times({ outcome_ledger_observations: 6, outcome_ledger_actions: 4, outcome_ledger_decisions: 5, outcome_ledger_experiments: 1 }, 3));
    for (const space of A_SPACES) {
      expect(await keys("outcome_ledger_decisions", A, space)).toEqual([]);
      expect(await keys("outcome_ledger_observations", A, space)).toEqual([]);
      expect(await keys("outcome_ledger_experiments", A, space), `eksperimenter ${space}`).toEqual(["e1"]);
    }
    expect(await counts(A, undefined, P2)).toEqual(ZERO);
    expect(await counts(B)).toEqual(PER_SPOT);
  });

  it("en person uten rader: nuller står eksplisitt i forhåndsvisningen, ingenting slettes", async () => {
    const preview = await service.previewErasure({ type: "person", tenant_id: A, person_id: P3 });
    expect(ledgerOf(preview.affected)).toEqual(ZERO);
    expect(preview.blockers).toEqual(["scope_matches_nothing"]);
    const result = await service.executeErasure({ scope: { type: "person", tenant_id: A, person_id: P3 }, requestId: `req-ev11-${randomUUID()}`, identity: identity(A), expectedCounts: preview.affected });
    expect(result.status).toBe("completed");
    expect(await counts(A)).toEqual(times(PER_SPOT, 3));
    expect(await counts(B)).toEqual(PER_SPOT);
  });

  it("samme forespørsel to ganger: andre svar er en idempotent gjentakelse med samme tall uten ny sletting; en ny forespørsel finner ingenting mer", async () => {
    const scope: ErasureScope = { type: "person", tenant_id: A, person_id: P1 };
    const first = await eraseConfirmed(scope);
    const afterFirst = await counts(A);
    const replay = await service.executeErasure({ scope, requestId: first.requestId, identity: identity(A) });
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.record_counts).toEqual(first.result.record_counts);
    expect(await counts(A)).toEqual(afterFirst);
    const again = await service.previewErasure(scope);
    expect(ledgerOf(again.affected)).toEqual(ZERO);
  });

  it("endres lageret mellom forhåndsvisning og sletting, avvises sletteforsøket (`plan_changed`) og HELE transaksjonen rulles tilbake: det bekreftede antallet gjelder også de fire tabellene", async () => {
    const scope: ErasureScope = { type: "person", tenant_id: A, person_id: P2 };
    const preview = await service.previewErasure(scope);
    await decision({ tenant: A, space: "business" }, P2, "d-sen", null); // en ny beslutning av P2 etter forhåndsvisningen
    const result = await service.executeErasure({ scope, requestId: `req-ev11-${randomUUID()}`, identity: identity(A), expectedCounts: preview.affected });
    expect(result.status).toBe("failed");
    expect(result.error).toBe("plan_changed");
    const after = await counts(A);
    expect(after).toEqual({ ...times(PER_SPOT, 3), outcome_ledger_decisions: PER_SPOT.outcome_ledger_decisions * 3 + 1 });
    expect(await counts(B)).toEqual(PER_SPOT);
  });
});

describe("rom uten memory_spaces-rad (F-A10): lageret har ingen fremmednøkkel dit, så tenant- og person-scope må finne radene likevel", () => {
  // A har memory_spaces-rader for business, personal, project og health, men IKKE for home og shared; B har bare business. Skriveren godtar rader i alle lærbare rom, uavhengig av om `memory_spaces` har en rad.
  const EXTRA = ["home", "shared"] as const;
  const P1_PER_SPOT: Counts = { outcome_ledger_observations: 4, outcome_ledger_actions: 2, outcome_ledger_decisions: 3, outcome_ledger_experiments: 1 };
  async function seedExtra(): Promise<void> {
    for (const space of EXTRA) await seedSpot({ tenant: A, space });
    await seedSpot({ tenant: B, space: "home" });
  }

  it("memory_space-scope tar et rom som oppgis eksplisitt, også uten memory_spaces-rad (regresjonsvakt: det var tenant- og person-scope som tapte dem)", async () => {
    await seedExtra();
    const { preview } = await eraseConfirmed({ type: "memory_space", tenant_id: A, memory_space_id: "home" });
    expect(ledgerOf(preview.affected)).toEqual(PER_SPOT);
    expect(await counts(A, "home")).toEqual(ZERO);
    expect(await counts(A, "shared")).toEqual(PER_SPOT);
    expect(await counts(B, "home")).toEqual(PER_SPOT);
  });

  it("tenant-scope: alle lærbare rom i tenanten, også de uten memory_spaces-rad; forhåndsvisning = utført sletting; en annen tenant (også i `home`) er urørt", async () => {
    await seedExtra();
    expect(await counts(A)).toEqual(times(PER_SPOT, 5));
    const { preview } = await eraseConfirmed({ type: "tenant", tenant_id: A });
    expect(ledgerOf(preview.affected)).toEqual(times(PER_SPOT, 5));
    expect(await counts(A)).toEqual(ZERO);
    for (const space of EXTRA) expect(await counts(A, space), `rom ${space}`).toEqual(ZERO);
    expect(await counts(B)).toEqual(times(PER_SPOT, 2));
    expect(await counts(B, "home")).toEqual(PER_SPOT);
  });

  it("person-scope: personens beslutningstrær i ALLE lærbare rom, også de uten memory_spaces-rad; andre aktørers trær og en annen tenant står", async () => {
    await seedExtra();
    const { preview } = await eraseConfirmed({ type: "person", tenant_id: A, person_id: P1 });
    expect(ledgerOf(preview.affected)).toEqual(times(P1_PER_SPOT, 5));
    for (const space of [...A_SPACES, ...EXTRA]) {
      expect(await keys("outcome_ledger_decisions", A, space), `beslutninger ${space}`).toEqual(["d2", "d5"]);
      expect(await keys("outcome_ledger_observations", A, space), `observasjoner ${space}`).toEqual(["o2", "o5"]);
      expect(await keys("outcome_ledger_experiments", A, space), `eksperimenter ${space}`).toEqual(["e2"]);
    }
    expect(await counts(A, undefined, P1), "ingen rad med P1 som aktør igjen i A").toEqual(ZERO);
    expect(await counts(B)).toEqual(times(PER_SPOT, 2));
  });

  it("et rom MED memory_spaces-rad telles bare én gang (forhåndsvisningen er identisk med det som slettes, ellers ville utføringen avvist `plan_changed`), og to kjøringer gir samme svar", async () => {
    await seedExtra();
    const scope: ErasureScope = { type: "tenant", tenant_id: A };
    const preview = await service.previewErasure(scope);
    const again = await service.previewErasure(scope);
    expect(again.affected).toEqual(preview.affected);
    expect(ledgerOf(preview.affected)).toEqual(times(PER_SPOT, 5));
    const result = await service.executeErasure({ scope, requestId: `req-ev11-${randomUUID()}`, identity: identity(A), expectedCounts: preview.affected });
    expect(result.status).toBe("completed");
    expect(ledgerOf(result.record_counts as Record<string, number>)).toEqual(times(PER_SPOT, 5));
    expect(ledgerOf((await service.previewErasure(scope)).affected)).toEqual(ZERO);
  });
});

describe("conversation-scope røres ikke, og lageret kan bare slettes innenfor rommets RLS-kontekst", () => {
  it("conversation-scope: planen har ingen av de fire tabellene, og lageret står urørt (session_id er en ren korrelasjons-id uten innhold)", async () => {
    const scope: ErasureScope = { type: "conversation", tenant_id: A, session_id: "session-er-1" };
    const preview = await service.previewErasure(scope);
    for (const table of TABLES) expect(Object.keys(preview.affected), table).not.toContain(table);
    const result = await service.executeErasure({ scope, requestId: `req-ev11-${randomUUID()}`, identity: identity(A) });
    expect(result.status).toBe("completed");
    expect(await counts(A)).toEqual(times(PER_SPOT, 3));
    expect(await counts(B)).toEqual(PER_SPOT);
  });

  it("uten romkontekst ser runtime-rollen 0 rader (RESTRICTIVE romregel); først med rommet satt ser den dem: derfor slettes lageret INNENFOR rommets kontekst", async () => {
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [A]);
      const blind = await client.query("SELECT count(*)::int AS n FROM outcome_ledger_decisions");
      expect((blind.rows[0] as { n: number }).n).toBe(0);
      await client.query("SELECT set_config('jarvis.memory_spaces', 'business', true)");
      const seen = await client.query("SELECT count(*)::int AS n FROM outcome_ledger_decisions");
      expect((seen.rows[0] as { n: number }).n).toBe(PER_SPOT.outcome_ledger_decisions);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect((await counts(A)).outcome_ledger_decisions).toBe(PER_SPOT.outcome_ledger_decisions * 3);
  });
});
