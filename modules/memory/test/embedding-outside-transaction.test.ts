import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, lockErasureFenceForErasure, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding, MemoryWriter, SummaryService, type ExtractionAdapter, type MemoryCandidate } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";

/**
 * Minneskriverne beregner vektoren FØR skrivetransaksjonen: den delte slettelåsen er aldri tatt mens embedding-tjenesten svarer (ellers ville en sletting i kø bak en treg tjeneste stoppe andre skrivinger og tømme poolen).
 * Embedding-stubben prøver hver gang å ta slettingens EKSKLUSIVE lås (samme funksjon som slettingen bruker) og noterer om den var fri. Ekte Postgres; syntetiske data.
 */
const T = "tenant-emb";
const P = "person-emb-owner";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let writer: MemoryWriter;
let summaries: SummaryService;
/** Ett oppslag per embedding-kall: `true` = ingen skriver holdt den delte slettelåsen akkurat da. */
let fenceFree: boolean[] = [];
/** Kjøres én gang midt i neste embedding-kall (en annen skriving mens tjenesten svarer). */
let duringEmbed: (() => Promise<void>) | undefined;

class FenceProbe extends LocalHashEmbedding {
  override async embed(text: string): Promise<number[]> {
    const action = duringEmbed;
    duringEmbed = undefined;
    await action?.();
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '300ms'");
      await lockErasureFenceForErasure(client, T);
      fenceFree.push(true);
    } catch {
      fenceFree.push(false);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    return super.embed(text);
  }
}

const identity = (space: "personal" | "project"): IdentityContext => ({
  person_id: P, tenant_id: T, memory_space_id: space, session_id: "ses-emb", device_id: "dev-emb", channel: "api", auth_strength: "active"
});
const said = (content: string): MemoryCandidate => ({ space: "personal", type: "preference", subject: "kaffe.vane", content, confidence: 0.9, entities: [] });
const extractor: ExtractionAdapter = { async extract() { return [said("Drikker kaffe med melk om morgenen.")]; } };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-embtx-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_emb LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_emb");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'person')", [T]);
  for (const space of ["personal", "project"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-emb-${space}`, T, space]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [P]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [P, T]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('dev-emb', $1, $2, 'pc')", [T, P]);
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ('ses-emb', $1, $2, 'web', 'dev-emb', 'active')", [T, P]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_emb", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: P, owner_tenants: [T] } });
  const embeddings = new FenceProbe();
  writer = new MemoryWriter(app, embeddings, extractor, policy);
  summaries = new SummaryService(app, { embeddings });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function probed(work: () => Promise<unknown>): Promise<boolean[]> {
  fenceFree = [];
  await work();
  return fenceFree;
}

const vectors = async (kind: string): Promise<number> => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM memory_vectors WHERE tenant_id = $1 AND ref_kind = $2", [T, kind])).rows[0]!.n;

describe("vektorene beregnes uten den delte slettelåsen", { timeout: 120_000 }, () => {
  it("ny episode og nytt faktum fra en ytring: hvert embedding-kall skjer med låsen fri, og vektorene blir likevel skrevet", async () => {
    const calls = await probed(() => writer.ingestText(identity("personal"), { kind: "conversation", ref: "ses-emb", trust: "trusted" }, "Jeg drikker kaffe med melk om morgenen."));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls).toEqual(calls.map(() => true));
    expect(await vectors("episode")).toBe(1);
    expect(await vectors("item")).toBe(1);
  });

  it("oppdatering av et faktum", async () => {
    const calls = await probed(() => writer.apply(identity("personal"), { kind: "conversation", ref: "ses-emb", trust: "trusted" }, said("Drikker kaffe uten melk om morgenen.")));
    expect(calls).toEqual([true]);
  });

  it("godkjenning av et forslag", async () => {
    const proposal = await writer.apply(identity("personal"), { kind: "tool", ref: "memory.propose:ses-emb", trust: "untrusted" }, { ...said("Liker te om kvelden."), subject: "te.vane" });
    const calls = await probed(async () => expect(await writer.promoteFromQuarantine(identity("personal"), "personal", proposal.memory_item_id)).toBe(true));
    expect(calls).toEqual([true]);
    expect((await admin.query("SELECT 1 FROM memory_vectors WHERE ref_kind = 'item' AND ref_id = $1", [proposal.memory_item_id])).rowCount).toBe(1);
  });

  it("endres forslagets tekst mens vektoren beregnes, skrives ingen vektor for den gamle teksten", async () => {
    const proposal = await writer.apply(identity("personal"), { kind: "tool", ref: "memory.propose:ses-emb", trust: "untrusted" }, { ...said("Liker saft til lunsj."), subject: "saft.vane" });
    duringEmbed = async () => { await admin.query("UPDATE memory_items SET content = 'Liker vann til lunsj.' WHERE memory_item_id = $1", [proposal.memory_item_id]); };
    expect(await writer.promoteFromQuarantine(identity("personal"), "personal", proposal.memory_item_id)).toBe(true);
    expect((await admin.query("SELECT 1 FROM memory_vectors WHERE ref_kind = 'item' AND ref_id = $1", [proposal.memory_item_id])).rowCount).toBe(0);
  });

  it("dagssammendraget", async () => {
    await writer.apply(identity("project"), { kind: "conversation", ref: "ses-emb", trust: "trusted" }, { space: "project", type: "episodic", subject: "mote.dag", content: "Vi hadde møte om planen.", confidence: 0.9, entities: [] }, { observedAt: "2026-01-15T10:00:00Z" });
    const calls = await probed(() => summaries.generateDaily(identity("project"), "project", "2026-01-15"));
    expect(calls).toEqual([true]);
    expect(await vectors("summary")).toBe(1);
  });
});
