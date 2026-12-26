import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { createPool, ErasedDuringWriteError, lockErasureFenceForErasure, readErasureMark, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { compileMemoryProfile, LocalHashEmbedding, MemoryWriter, runMemoryReembedSweepForAllTenants, runMemoryRetentionSweepForAllTenants, SummaryService, upsertVector, type EmbeddingProvider, type ExtractionAdapter, type MemoryCandidate } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ArtifactStore } from "../../tasks/src/coding.ts";
import { VisionEmbeddingService } from "../../vision/src/embeddings.ts";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * En skriving som pågår mens en sletting utføres etterlater ingenting: enten kommer den helt FØR slettingen (og slettes av den), eller helt ETTER (og skriver da ikke det slettede).
 * Begge rekkefølgene prøves mot ekte Postgres med den ekte slettetjenesten og de ekte skriverne. Ventetilstandene leses av `pg_locks`, aldri gjettet med tidsur.
 */
const T = "tenant-cc";
const T2 = "tenant-cc-b";
const OWNER = "person-cc-owner";
const PEOPLE = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s"].map((x) => `person-cc-${x}`);

/** Lokal embedding som kan stoppe ETT kall, så en skriver står midt i transaksjonen så lenge testen trenger. */
class GatedEmbedding implements EmbeddingProvider {
  private readonly inner = new LocalHashEmbedding();
  private hold: (() => Promise<void>) | undefined;
  readonly model = this.inner.model;
  readonly dim = this.inner.dim;
  readonly locality = "local" as const;
  readonly minSimilarity = this.inner.minSimilarity;
  arm(): { reached: Promise<void>; release: () => void } {
    let release!: () => void;
    let arrive!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { arrive = resolve; });
    this.hold = async () => { arrive(); await released; };
    return { reached, release };
  }
  async embed(text: string): Promise<number[]> {
    const hold = this.hold;
    this.hold = undefined;
    if (hold) await hold();
    return this.inner.embed(text);
  }
  embedBatch(texts: string[]): Promise<number[][]> {
    return this.inner.embedBatch(texts);
  }
}

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: ErasureService;
let writer: MemoryWriter;
let policy: PolicyGateway;
const embeddings = new GatedEmbedding();

const identity = (person: string, tenant = T, space: MemorySpace = "personal"): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: space, session_id: `ses-${person}`, device_id: `dev-${person}`, channel: "api", auth_strength: "active"
});

const FACTS = new Map<string, Array<Omit<MemoryCandidate, "space">>>();
let duringExtraction: (() => Promise<void>) | undefined;
const extractor: ExtractionAdapter = {
  async extract(text, who) {
    const hook = duringExtraction;
    duringExtraction = undefined;
    if (hook) await hook();
    return (FACTS.get(text) ?? []).map((c) => ({ ...c, space: who.memory_space_id as MemorySpace }));
  }
};

const count = async (sql: string, params: unknown[] = []): Promise<number> => ((await admin.query<{ n: number }>(sql, params)).rows[0]!.n);

function say(person: string, marker: string, extra: Partial<MemoryCandidate> = {}, opts: Parameters<MemoryWriter["ingestText"]>[3] = {}) {
  const text = `Jeg bruker alltid ${marker} om morgenen.`;
  FACTS.set(text, [{ type: "preference", subject: `vane ${marker}`, content: `Bruker ${marker} om morgenen.`, confidence: 0.9, entities: [], ...extra }]);
  return writer.ingestText(identity(person), { kind: "conversation", ref: `ses-${person}`, trust: "internal" }, text, opts);
}

const erase = (scope: ErasureScope, tenant = T) => svc.executeErasure({ scope, requestId: `req-cc-${randomUUID()}`, identity: identity(OWNER, tenant) });
const erasePerson = (person: string) => erase({ type: "person", tenant_id: T, person_id: person });

/** Rader (hele raden, alle kolonner) som bærer markøren, og vektorer uten raden de gjelder. */
async function traces(marker: string): Promise<number> {
  let total = 0;
  for (const table of ["memory_items", "memory_versions", "memory_episodes", "summaries", "memory_profiles", "artifacts"]) {
    total += await count(`SELECT count(*)::int AS n FROM ${table} t WHERE lower(to_jsonb(t.*)::text) LIKE $1`, [`%${marker.toLowerCase()}%`]);
  }
  return total;
}
const orphanVectors = () =>
  count(`SELECT count(*)::int AS n FROM memory_vectors v
          WHERE (v.ref_kind = 'item' AND NOT EXISTS (SELECT 1 FROM memory_items r WHERE r.memory_item_id = v.ref_id))
             OR (v.ref_kind = 'episode' AND NOT EXISTS (SELECT 1 FROM memory_episodes r WHERE r.episode_id = v.ref_id))
             OR (v.ref_kind = 'summary' AND NOT EXISTS (SELECT 1 FROM summaries r WHERE r.summary_id = v.ref_id))`);

async function until(what: string, probe: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const waitingAdvisory = async (mode: "ExclusiveLock" | "ShareLock"): Promise<boolean> =>
  (await count("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND mode = $1", [mode])) > 0;
const waitingRow = async (): Promise<boolean> => (await count("SELECT count(*)::int AS n FROM pg_locks WHERE locktype IN ('transactionid', 'tuple') AND NOT granted")) > 0;

/** En annen transaksjon låser raden til `release` kalles. */
async function lockRow(sql: string, params: unknown[]): Promise<() => Promise<void>> {
  const client = await admin.connect();
  await client.query("BEGIN");
  await client.query(sql, params);
  return async () => {
    await client.query("COMMIT");
    client.release();
  };
}

type Step = (text: string, run: () => Promise<pg.QueryResult>) => Promise<pg.QueryResult>;
/** En skriver der hver spørring går gjennom `step`, så testen kan legge en annen skriving eller en sletting akkurat imellom to av skriverens spørringer. */
function steppedWriter(step: Step): MemoryWriter {
  const pool = {
    connect: async () => {
      const client = await app.connect();
      return { query: (text: string, values?: unknown[]) => step(text, () => client.query(text, values)), release: (err?: Error) => client.release(err) } as unknown as pg.PoolClient;
    }
  } as unknown as pg.Pool;
  return new MemoryWriter(pool, embeddings, extractor, policy);
}
/** `other` kjøres én gang, rett før den første spørringen som inneholder `match`. */
function writerWithOtherBefore(match: string, other: () => Promise<unknown>): MemoryWriter {
  let pending: (() => Promise<unknown>) | undefined = other;
  return steppedWriter(async (text, run) => {
    if (pending && text.includes(match)) {
      const hook = pending;
      pending = undefined;
      await hook();
    }
    return run();
  });
}
const conversation = (person: string, trust: "trusted" | "internal" = "internal") => ({ kind: "conversation" as const, ref: `ses-${person}`, trust });
const itemsOf = async (person: string) => (await admin.query("SELECT status, content FROM memory_items WHERE owner_person_id = $1 ORDER BY content", [person])).rows;

/** Kjører `work` mens vernet holdes slik en sletting holder det: skriveren skal stå og vente, og fullføre når vernet slippes. */
async function waitsForErasure<Result>(work: () => Promise<Result>): Promise<Result> {
  const client = await admin.connect();
  await client.query("BEGIN");
  await lockErasureFenceForErasure(client, T);
  let settled = false;
  const running = work().finally(() => { settled = true; });
  try {
    await until("skriveren venter på vernet", () => waitingAdvisory("ShareLock"));
    expect(settled).toBe(false);
  } finally {
    await client.query("COMMIT");
    client.release();
  }
  return running;
}

async function seedTask(taskId: string, person: string, tenant = T): Promise<void> {
  await admin.query(
    "INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, worker_id, claimed_at) VALUES ($1, $2, $3, 'jobb', 'running', '{}'::jsonb, 'w', now())",
    [taskId, tenant, person]
  );
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-erasure-concurrency-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_cc LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_cc");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'person'), ($2, 'B', 'person')", [T, T2]);
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-cc', $1, 'personal')", [T]);
  for (const person of [OWNER, ...PEOPLE]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${person}`, T, person]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`ses-${person}`, T, person, `dev-${person}`]);
  }
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, T2]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_cc", password: "pw2" });
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T, T2] } });
  svc = new ErasureService(app, policy, new LocalHashEmbedding());
  writer = new MemoryWriter(app, embeddings, extractor, policy);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("sletting og pågående skriving", { timeout: 120_000 }, () => {
  it("en skriving som pågår blir ferdig før slettingen, og slettingen tar den med", async () => {
    const gate = embeddings.arm();
    const writing = say("person-cc-a", "zzccfirst");
    await gate.reached; // skriveren står midt i transaksjonen med episoden
    const erasing = erasePerson("person-cc-a");
    await until("slettingen venter på vernet", () => waitingAdvisory("ExclusiveLock"));
    gate.release();
    const [outcomes, result] = await Promise.all([writing, erasing]);
    expect(result.status, result.error).toBe("completed");
    expect(result.record_counts.memory_episodes, "episoden var skrevet og ble slettet").toBe(1);
    expect(outcomes, "faktumet fra samme ytring skrives ikke etter slettingen").toEqual([]);
    expect(await traces("zzccfirst")).toBe(0);
    expect(await orphanVectors()).toBe(0);
  });

  it("en skriving som venter mens slettingen utføres, skriver ingenting", async () => {
    const release = await lockRow("SELECT 1 FROM sessions WHERE session_id = $1 FOR UPDATE", ["ses-person-cc-b"]);
    const erasing = erasePerson("person-cc-b");
    await until("slettingen står på en rad med vernet tatt", waitingRow);
    const writing = say("person-cc-b", "zzccsecond");
    await until("skriveren venter på vernet", () => waitingAdvisory("ShareLock"));
    await release();
    const [result, outcomes] = await Promise.all([erasing, writing]);
    expect(result.status, result.error).toBe("completed");
    expect(outcomes).toEqual([]);
    expect(await traces("zzccsecond")).toBe(0);
  });

  it("en sletting som fullføres mens uttrekket kjører, etterlater ingenting fra ytringen", async () => {
    let status = "";
    duringExtraction = async () => { status = (await erasePerson("person-cc-c")).status; };
    const outcomes = await say("person-cc-c", "zzccthird");
    expect(status).toBe("completed");
    expect(outcomes).toEqual([]);
    expect(await traces("zzccthird")).toBe(0);
  });

  it("merket tas når turen starter: en sletting etter det gjelder, en sletting av en annen person gjelder ikke", async () => {
    const own = await writer.erasureMark(identity("person-cc-d"));
    expect((await erasePerson("person-cc-d")).status).toBe("completed");
    expect(await say("person-cc-d", "zzccfourth", {}, { erasure_mark: own })).toEqual([]);
    expect(await traces("zzccfourth")).toBe(0);
    // En ny tur etter slettingen lagres som vanlig.
    expect((await say("person-cc-d", "zzccfifth")).map((o) => o.op)).toEqual(["ADD"]);

    const other = await writer.erasureMark(identity("person-cc-e"));
    expect((await erasePerson("person-cc-f")).status).toBe("completed");
    expect((await say("person-cc-e", "zzccsixth", {}, { erasure_mark: other })).map((o) => o.op)).toEqual(["ADD"]);
  });

  it("jobbartefakt: skrivingen som pågår blir ferdig først og slettes, den som kommer etter skrives ikke", async () => {
    await seedTask("task-cc-g", "person-cc-g");
    const store = new ArtifactStore(app);
    const releaseFirst = await lockRow("SELECT 1 FROM tasks WHERE task_id = 'task-cc-g' FOR UPDATE", []);
    const saving = store.save(T, "task-cc-g", "diff", "x", "innhold zzccartone");
    await until("artefakten venter på jobbraden", waitingRow);
    const erasing = erasePerson("person-cc-g");
    await until("slettingen venter på vernet", () => waitingAdvisory("ExclusiveLock"));
    await releaseFirst();
    const [, result] = await Promise.all([saving, erasing]);
    expect(result.status, result.error).toBe("completed");
    expect(result.record_counts.artifacts).toBe(1);
    expect(await traces("zzccartone")).toBe(0);

    await seedTask("task-cc-h", "person-cc-h");
    const releaseSecond = await lockRow("SELECT 1 FROM tasks WHERE task_id = 'task-cc-h' FOR UPDATE", []);
    const erasingSecond = erasePerson("person-cc-h");
    await until("slettingen står på jobbraden med vernet tatt", waitingRow);
    const savingSecond = store.save(T, "task-cc-h", "diff", "x", "innhold zzccarttwo");
    await until("artefakten venter på vernet", () => waitingAdvisory("ShareLock"));
    await releaseSecond();
    await Promise.all([erasingSecond, savingSecond]);
    expect(await traces("zzccarttwo")).toBe(0);
    await store.save(T, "task-cc-h", "diff", "x", "innhold zzccartthree");
    expect(await traces("zzccartthree")).toBe(0);
  });

  it("jobbartefakt etter en tenantsletting skrives ikke for jobber fra før slettingen", async () => {
    await seedTask("task-cc-b2", OWNER, T2);
    expect((await erase({ type: "tenant", tenant_id: T2 }, T2)).status).toBe("completed");
    const store = new ArtifactStore(app);
    await store.save(T2, "task-cc-b2", "diff", "x", "innhold zzccarttenant");
    expect(await traces("zzccarttenant")).toBe(0);
    await seedTask("task-cc-b2-ny", OWNER, T2);
    await store.save(T2, "task-cc-b2-ny", "diff", "x", "innhold zzccartny");
    expect(await traces("zzccartny")).toBe(1);
  });

  it("dagssammendrag: en sletting under sammendraget gir ikke noe sammendrag og ingen ugyldiggjøring, neste kjøring konsoliderer de andres", async () => {
    const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
    for (const [person, marker] of [["person-cc-i", "zzccmine"], ["person-cc-j", "zzccother"]] as const) {
      await say(person, marker, { type: "episodic", observed_at: old });
    }
    let duringSummary: (() => Promise<void>) | undefined = async () => { expect((await erasePerson("person-cc-i")).status).toBe("completed"); };
    const summaries = new SummaryService(app, {
      embeddings,
      completer: {
        async complete(input) {
          const hook = duringSummary;
          duringSummary = undefined;
          if (hook) await hook();
          return { text: `Sammendrag av dagen: ${input.request.messages.map((m) => m.content).join(" ")}` };
        }
      }
    });
    const first = await runMemoryRetentionSweepForAllTenants(app, writer, summaries, 60);
    expect(first.failed.map((f) => f.error)).toEqual(["erasure_completed_during_write"]);
    expect(await traces("zzccmine")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM summaries")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM memory_items WHERE owner_person_id = 'person-cc-j' AND status = 'active'")).toBe(1);

    const second = await runMemoryRetentionSweepForAllTenants(app, writer, summaries, 60);
    expect(second.failed).toEqual([]);
    expect(await count("SELECT count(*)::int AS n FROM memory_items WHERE owner_person_id = 'person-cc-j' AND status = 'invalidated'")).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM summaries WHERE content LIKE '%zzccother%'")).toBe(1);
    expect(await traces("zzccmine")).toBe(0);
    expect(await orphanVectors()).toBe(0);
  });

  it("dagssammendrag: en sletting mellom sammendrag og ugyldiggjøring gir ingen ugyldiggjøring", async () => {
    const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
    await say("person-cc-f", "zzccbetween", { type: "episodic", observed_at: old });
    let pending: (() => Promise<void>) | undefined = async () => { expect((await erasePerson("person-cc-d")).status).toBe("completed"); };
    const interrupted = {
      async invalidate(...args: Parameters<MemoryWriter["invalidate"]>) {
        const hook = pending;
        pending = undefined;
        if (hook) await hook();
        return writer.invalidate(...args);
      }
    } as unknown as MemoryWriter;
    const swept = await runMemoryRetentionSweepForAllTenants(app, interrupted, new SummaryService(app, { embeddings }), 60);
    expect(swept.failed.map((f) => f.error)).toEqual(["erasure_completed_during_write"]);
    expect(await count("SELECT count(*)::int AS n FROM memory_items WHERE owner_person_id = 'person-cc-f' AND type = 'episodic' AND status = 'active'")).toBe(1);
  });

  it("en ugyldiggjøring med et merke fra før en sletting gjør ingenting", async () => {
    await say("person-cc-k", "zzccinvalid");
    const itemId = (await admin.query<{ id: string }>("SELECT memory_item_id AS id FROM memory_items WHERE owner_person_id = 'person-cc-k'")).rows[0]!.id;
    const mark = await withTenantTransaction(app, T, (client) => readErasureMark(client, T));
    expect((await erasePerson("person-cc-a")).status).toBe("completed");
    await expect(writer.invalidate(identity("person-cc-k"), "personal", itemId, "test", { erasureMark: mark })).rejects.toBeInstanceOf(ErasedDuringWriteError);
    expect(await count("SELECT count(*)::int AS n FROM memory_items WHERE memory_item_id = $1 AND status = 'active'", [itemId])).toBe(1);
  });

  it("en avkreftelse sagt før en sletting trekker ikke det som læres etter den", async () => {
    await say("person-cc-l", "zzccneg");
    const negation = "Jeg har sluttet med det om morgenen.";
    FACTS.set(negation, [{ type: "preference", subject: "vane zzccneg", content: "Bruker ikke zzccneg lenger.", confidence: 0.9, entities: [], op: "INVALIDATE" }]);
    duringExtraction = async () => {
      expect((await erasePerson("person-cc-l")).status).toBe("completed");
      expect((await say("person-cc-l", "zzccneg")).map((o) => o.op)).toEqual(["ADD"]);
    };
    expect(await writer.ingestText(identity("person-cc-l"), conversation("person-cc-l"), negation)).toEqual([]);
    expect((await itemsOf("person-cc-l")).map((r) => r.status)).toEqual(["active"]);
  });

  it("et nytt forsøk etter et samtidig innlegg skriver ingenting når en sletting ble fullført imellom", async () => {
    let state: "armed" | "failed" | "erased" = "armed";
    const retrying = steppedWriter(async (text, run) => {
      if (state === "armed" && text.startsWith("INSERT INTO memory_items")) {
        state = "failed";
        throw Object.assign(new Error("samtidig innlegg"), { code: "23505" });
      }
      const result = await run();
      if (state === "failed" && text === "ROLLBACK") {
        state = "erased";
        expect((await erasePerson("person-cc-m")).status).toBe("completed");
      }
      return result;
    });
    const text = "Jeg bruker alltid zzccretry om morgenen.";
    FACTS.set(text, [{ type: "preference", subject: "vane zzccretry", content: "Bruker zzccretry om morgenen.", confidence: 0.9, entities: [] }]);
    expect(await retrying.ingestText(identity("person-cc-m"), conversation("person-cc-m"), text)).toEqual([]);
    expect(state).toBe("erased");
    expect(await traces("zzccretry")).toBe(0);
  });

  it("de øvrige skriverne venter også til slettingen er ferdig", async () => {
    const who = identity("person-cc-e");
    const itemId = (await admin.query<{ id: string }>("SELECT memory_item_id AS id FROM memory_items WHERE owner_person_id = 'person-cc-e' AND status = 'active'")).rows[0]!.id;
    await waitsForErasure(() => compileMemoryProfile(app, T, "personal"));
    await waitsForErasure(() => writer.invalidate(who, "personal", itemId, "test"));
    const quarantined = (await writer.apply(who, { kind: "tool", ref: "tool:cc", trust: "untrusted" }, { space: "personal", type: "semantic", subject: "forslag cc", content: "Et forslag zzccprop.", confidence: 0.9 }));
    const rejected = (await writer.apply(who, { kind: "tool", ref: "tool:cc", trust: "untrusted" }, { space: "personal", type: "semantic", subject: "avslag cc", content: "Et avslag zzccrej.", confidence: 0.9 }));
    await waitsForErasure(() => writer.promoteFromQuarantine({ ...who, channel: "web" }, "personal", quarantined.memory_item_id));
    await waitsForErasure(() => writer.rejectFromQuarantine(who, "personal", rejected.memory_item_id));
    await waitsForErasure(() => writer.apply(who, { kind: "tool", ref: "tool:cc", trust: "untrusted" }, { space: "personal", type: "semantic", subject: "ett til cc", content: "Et til zzccone.", confidence: 0.9 }));
    const other: EmbeddingProvider = { model: "annen-modell-v1", dim: 64, locality: "local", minSimilarity: 0.6, embed: (text) => new LocalHashEmbedding().embed(text), embedBatch: (texts) => new LocalHashEmbedding().embedBatch(texts) };
    await waitsForErasure(() => runMemoryReembedSweepForAllTenants(app, other));
    await admin.query(
      `INSERT INTO vision_event_observations (observation_id, tenant_id, memory_space_id, person_id, event_type, object_label, source_type, source_instance_id, source_event_id, payload_fingerprint, observed_at)
       VALUES ('obs-cc', $1, 'personal', 'person-cc-e', 'object_detected', 'nøkkelknippe', 'test', 'cc', 'e1', 'fp', now())`,
      [T]
    );
    const vision = new VisionEmbeddingService(app, new LocalHashEmbedding());
    expect((await waitsForErasure(() => vision.backfillMissing(T, "personal"))).embedded).toBe(1);
  });

  it("en vektor skrives bare når raden den gjelder fortsatt finnes", async () => {
    const provider = new LocalHashEmbedding();
    const vector = await provider.embed("zzccvector");
    await withTenantTransaction(app, T, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', 'personal', true)");
      for (const kind of ["item", "episode", "summary", "vision_event"] as const) await upsertVector(client, app, { kind, id: `finnes-ikke-${kind}`, tenantId: T, space: "personal" }, provider, vector);
    });
    expect(await count("SELECT count(*)::int AS n FROM memory_vectors WHERE ref_id LIKE 'finnes-ikke-%'")).toBe(0);
  });
});

describe("samtidige skrivinger rører bare egne rader", { timeout: 120_000 }, () => {
  it("en annens forslag med samme emne som kommer imellom, aktiveres ikke", async () => {
    const racing = writerWithOtherBefore("SELECT memory_item_id, content, subject, version", () =>
      writer.apply(identity("person-cc-n"), { kind: "tool", ref: "tool:cc-n", trust: "untrusted" }, { space: "personal", type: "semantic", subject: "felles emne ett", content: "Drikker te zzccraceone.", confidence: 0.9 }));
    const text = "Jeg drikker te zzccraceone.";
    FACTS.set(text, [{ type: "semantic", subject: "felles emne ett", content: "Drikker te zzccraceone.", confidence: 0.9, entities: [] }]);
    expect((await racing.ingestText(identity("person-cc-o"), conversation("person-cc-o", "trusted"), text)).map((o) => o.op)).toEqual(["ADD"]);
    expect(await itemsOf("person-cc-n")).toEqual([{ status: "quarantined", content: "Drikker te zzccraceone." }]);
    expect(await itemsOf("person-cc-o")).toEqual([{ status: "active", content: "Drikker te zzccraceone." }]);
  });

  it("en annens minne med samme emne som kommer imellom, trekkes ikke av en avkreftelse", async () => {
    const racing = writerWithOtherBefore("SELECT memory_item_id FROM memory_items WHERE tenant_id", () =>
      writer.apply(identity("person-cc-p"), conversation("person-cc-p"), { space: "personal", type: "preference", subject: "felles emne to", content: "Løper zzccracetwo.", confidence: 0.9 }));
    const text = "Jeg løper ikke lenger om kvelden.";
    FACTS.set(text, [{ type: "preference", subject: "felles emne to", content: "Løper ikke.", confidence: 0.9, entities: [], op: "INVALIDATE" }]);
    expect(await racing.ingestText(identity("person-cc-q"), conversation("person-cc-q"), text)).toEqual([]);
    expect(await itemsOf("person-cc-p")).toEqual([{ status: "active", content: "Løper zzccracetwo." }]);
  });

  it("en annens aktive minne med samme innhold regnes ikke som en duplikat", async () => {
    await writer.apply(identity("person-cc-r"), conversation("person-cc-r"), { space: "personal", type: "semantic", subject: "drikk hos r", content: "Drikker kakao zzccdup.", confidence: 0.9 });
    const own = await writer.apply(identity("person-cc-s"), conversation("person-cc-s"), { space: "personal", type: "semantic", subject: "drikk hos s", content: "Drikker kakao zzccdup.", confidence: 0.9 });
    expect(own).toMatchObject({ op: "ADD", status: "active" });
    expect(await itemsOf("person-cc-s")).toEqual([{ status: "active", content: "Drikker kakao zzccdup." }]);
  });
});
