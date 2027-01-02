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
import { LocalHashEmbedding, MemoryWriter, type ExtractionAdapter, type MemoryCandidate } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * WP-WIRE1b: slettingen tar minnegrafen som skriveren nå fyller. En person-sletting fjerner personens `related`-lenker og relasjonene fra personens kilder (en annen persons bevis for samme entitetspar står),
 * og en rom-sletting fjerner rommets. Ekte Postgres, ekte slettetjeneste, ekte skriver. Syntetiske data.
 */
const T = "tenant-wire1b-erase";
const OWNER = "person-wire1b-owner";
const A = "person-wire1b-a";
const B = "person-wire1b-b";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: ErasureService;
let writer: MemoryWriter;

const identity = (person: string, space: MemorySpace = "personal"): IdentityContext => ({
  person_id: person, tenant_id: T, memory_space_id: space, session_id: `ses-${person}`, device_id: `dev-${person}`, channel: "api", auth_strength: "active"
});
const FACTS = new Map<string, Array<Omit<MemoryCandidate, "space">>>();
const extractor: ExtractionAdapter = {
  async extract(text, who) {
    return (FACTS.get(text) ?? []).map((c) => ({ ...c, space: who.memory_space_id as MemorySpace }));
  }
};
const entities = [{ kind: "person", name: "Ola" }, { kind: "organisasjon", name: "Nordlys" }];

async function say(person: string, tag: string, space: MemorySpace = "personal"): Promise<void> {
  const text = `Ola og Nordlys har to nyheter fra ${tag}`;
  FACTS.set(text, [
    { type: "semantic", subject: `${tag}-1`, content: `Ola snakker om ${tag} hos Nordlys`, confidence: 0.9, entities },
    { type: "semantic", subject: `${tag}-2`, content: `Nordlys svarer Ola om ${tag}`, confidence: 0.9, entities }
  ]);
  await writer.ingestText(identity(person, space), { kind: "conversation", ref: `ses-${person}${space === "personal" ? "" : `-${space}`}`, trust: "internal" }, text);
}

const count = async (table: "memory_links" | "relations", space?: string): Promise<number> =>
  (await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1${space ? " AND space = $2" : ""}`, space ? [T, space] : [T])).rows[0].n as number;
const relationSources = async (): Promise<string[]> => (await admin.query("SELECT source_id FROM relations WHERE tenant_id = $1 ORDER BY source_id", [T])).rows.map((r) => r.source_id as string);
const erase = (scope: ErasureScope) => svc.executeErasure({ scope, requestId: `req-wire1b-${randomUUID()}`, identity: identity(OWNER) });

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-wire1b-erase-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wire1b_erase LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wire1b_erase");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'W', 'person')", [T]);
  for (const space of ["personal", "business"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-wire1b-${space}`, T, space]);
  for (const person of [OWNER, A, B]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${person}`, T, person]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`ses-${person}`, T, person, `dev-${person}`]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wire1b_erase", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T] } });
  svc = new ErasureService(app, policy, new LocalHashEmbedding());
  writer = new MemoryWriter(app, new LocalHashEmbedding(), extractor, policy, { links: true });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("sletting tar minnegrafen", { timeout: 120_000 }, () => {
  it("person-sletting fjerner personens lenker og kildens relasjon, ikke den andres bevis for samme entitetspar; rom-sletting fjerner rommets", async () => {
    await say(A, "fjellet");
    await say(B, "kysten");
    await say(B, "kontoret", "business");
    expect(await count("memory_links")).toBe(3);
    expect(await count("relations")).toBe(3); // samme entitetspar, tre kilder
    const sources = await relationSources();
    expect(sources).toHaveLength(3);

    const afterA = await erase({ type: "person", tenant_id: T, person_id: A });
    expect(afterA.status, afterA.error).toBe("completed");
    expect(afterA.record_counts.relations, "kun As bevis").toBe(1);
    expect(await count("memory_links")).toBe(2);
    expect((await relationSources()).some((s) => s.endsWith(`ses-${A}`))).toBe(false);
    expect(await count("relations")).toBe(2);

    const afterSpace = await erase({ type: "memory_space", tenant_id: T, memory_space_id: "business" });
    expect(afterSpace.status, afterSpace.error).toBe("completed");
    expect(await count("memory_links", "business")).toBe(0);
    expect(await count("relations", "business")).toBe(0);
    expect(await count("memory_links", "personal")).toBe(1);
    expect(await count("relations", "personal")).toBe(1);

    const afterB = await erase({ type: "person", tenant_id: T, person_id: B });
    expect(afterB.status, afterB.error).toBe("completed");
    expect(await count("memory_links")).toBe(0);
    expect(await count("relations")).toBe(0);
  });
});
