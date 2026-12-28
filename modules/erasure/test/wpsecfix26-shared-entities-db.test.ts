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
import { planScope } from "../src/plan.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * Grafens entiteter ved sletting av ett minneområde (`memory_space`). En entitet skapes i rommet den først nevnes i og lenkes fra minner i andre rom (fremmednøklene har ingen rom-kolonne). Kravet:
 * slettingen fullfører, en entitet et annet rom fortsatt bruker beholdes uten at det rommet røres, og en entitet bare det slettede rommet brukte forsvinner, også når den ligger i et annet rom.
 * Ekte skjema, den ekte minneskriveren, og en rolle uten BYPASSRLS.
 */
const OWNER = "person-s26e-owner";
const A = "s26e-a";
const B = "s26e-b";
const TENANTS = [A, B] as const;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const embeddings = new LocalHashEmbedding();
const FACTS = new Map<string, Array<Omit<MemoryCandidate, "space">>>();
const extractor: ExtractionAdapter = {
  async extract(text, who) {
    return (FACTS.get(text) ?? []).map((c) => ({ ...c, space: who.memory_space_id as MemorySpace }));
  }
};
const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [...TENANTS] } });
const identity = (tenant: string, space: MemorySpace = "personal"): IdentityContext => ({
  person_id: OWNER, tenant_id: tenant, memory_space_id: space, session_id: `ses-${tenant}`, device_id: "jarvis-core", channel: "api", auth_strength: "active"
});

/** Ett minne i `space` som nevner entiteten `name` (den ekte skriveren lager entiteten ved første omtale og ellers bare lenken). */
async function say(tenant: string, space: MemorySpace, subject: string, name: string): Promise<void> {
  const text = `Notat ${subject} i ${space} om ${name}.`;
  FACTS.set(text, [{ type: "relation", subject, content: text, confidence: 0.9, entities: [{ kind: "organisasjon", name }] }]);
  const writer = new MemoryWriter(app, embeddings, extractor, policy);
  await writer.ingestText(identity(tenant, space), { kind: "conversation", ref: `ses-${tenant}`, trust: "internal" }, text);
}

const entityId = async (tenant: string, name: string): Promise<string> =>
  (await admin.query<{ entity_id: string }>("SELECT entity_id FROM entities WHERE tenant_id = $1 AND name = $2", [tenant, name])).rows[0]!.entity_id;

/** En entitet uten lenker, lagt rett inn (ingen skriver lager en slik i dag, men tabellen tillater det). */
async function bareEntity(tenant: string, space: MemorySpace, name: string): Promise<string> {
  const id = `ent-${tenant}-${name.replaceAll(" ", "-")}`;
  await admin.query("INSERT INTO entities (entity_id, tenant_id, space, kind, name, canonical_key) VALUES ($1, $2, $3, 'organisasjon', $4, $5)", [id, tenant, space, name, `organisasjon:${name.toLowerCase()}`]);
  return id;
}

async function relate(tenant: string, space: MemorySpace, from: string, to: string): Promise<void> {
  await admin.query("INSERT INTO relations (relation_id, tenant_id, space, from_entity, to_entity, kind) VALUES ($1, $2, $3, $4, $5, 'knytning')", [randomUUID(), tenant, space, from, to]);
}

async function names(tenant: string): Promise<Array<{ name: string; space: string }>> {
  return (await admin.query<{ name: string; space: string }>("SELECT name, space FROM entities WHERE tenant_id = $1 ORDER BY name", [tenant])).rows;
}

async function count(sql: string, params: unknown[]): Promise<number> {
  return (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n;
}

/** Radene i ett rom som en sletting av et ANNET rom ikke skal røre. */
async function roomRows(tenant: string, space: MemorySpace): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ["memory_items", "memory_item_entities", "relations", "memory_episodes"]) out[table] = await count(`${table} WHERE tenant_id = $1 AND space = $2`, [tenant, space]);
  return out;
}

/** Forhåndsvis og utfør sletting av ett rom; utførelsen må gi nøyaktig de forhåndsviste tallene. */
async function eraseRoom(tenant: string, space: MemorySpace): Promise<Record<string, number>> {
  const service = new ErasureService(app, policy, embeddings);
  const scope: ErasureScope = { type: "memory_space", tenant_id: tenant, memory_space_id: space };
  const preview = (await service.previewErasure(scope)).affected;
  const result = await service.executeErasure({ scope, requestId: `req-s26e-${randomUUID()}`, identity: identity(tenant), expectedCounts: preview });
  expect(result.error, `${tenant}/${space}`).toBeUndefined();
  expect(result.status, `${tenant}/${space}`).toBe("completed");
  expect(result.record_counts, `${tenant}/${space}`).toEqual(preview);
  return result.record_counts;
}

/** Alle `jarvis.memory_spaces`-kontekstene planen setter (tellemodus, rulles tilbake). */
async function contextsOf(scope: ErasureScope): Promise<string[]> {
  const client = await app.connect();
  const seen: string[] = [];
  const spy = new Proxy(client, {
    get(target, property) {
      if (property !== "query") return Reflect.get(target, property) as unknown;
      return (sql: string, values?: unknown[]) => {
        if (sql.includes("'jarvis.memory_spaces'")) seen.push(String(values?.at(-1)));
        return target.query(sql, values);
      };
    }
  });
  try {
    await client.query("BEGIN");
    await planScope(spy, "count", scope);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  return seen;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix26e-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s26e LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_s26e");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_s26e", password: "pw2" });
  for (const pool of [admin, app]) pool.on("error", () => undefined);

  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  for (const tenant of TENANTS) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
    // Kun `personal` har en `memory_spaces`-rad (slik en ny installasjon ser ut); de andre rommene har rader uten en.
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`ms-${tenant}`, tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${tenant}`, tenant, OWNER]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'closed')", [`ses-${tenant}`, tenant, OWNER, `dev-${tenant}`]);
  }
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('jarvis-core', $1, $2, 'service')", [A, OWNER]);

  for (const tenant of TENANTS) {
    await say(tenant, "personal", "bil", "Delt Verksted");
    await say(tenant, "home", "nokkel", "Delt Verksted");
    await say(tenant, "home", "klubb", "Hjemmeklubben");
    await say(tenant, "personal", "dagbok", "Dagboka");
    await say(tenant, "personal", "notat", "Notatboka");
    await say(tenant, "personal", "alene", "Kun Personlig");
    // Nevnt først i `home`: entiteten ligger der og brukes også av `personal`.
    await say(tenant, "home", "rorlegger", "Felles Rørlegger");
    await say(tenant, "personal", "vann", "Felles Rørlegger");
    // Nevnt først i `health`.
    await say(tenant, "health", "time", "Legesenteret");
    await say(tenant, "personal", "avtale", "Legesenteret");

    // Relasjoner i et rom uten minner (`project`), og relasjoner i `personal` mot entiteter i `home` som ingen lenker til.
    await relate(tenant, "project", await entityId(tenant, "Dagboka"), await entityId(tenant, "Delt Verksted"));
    await relate(tenant, "project", await entityId(tenant, "Delt Verksted"), await entityId(tenant, "Notatboka"));
    const target = await bareEntity(tenant, "home", "Relasjonsmål");
    const source = await bareEntity(tenant, "home", "Relasjonskilde");
    await relate(tenant, "personal", await entityId(tenant, "Kun Personlig"), target);
    await relate(tenant, "personal", source, await entityId(tenant, "Kun Personlig"));
    // En entitet rommet eier uten en eneste lenke eller relasjon: bare raden selv knytter den til rommet.
    await bareEntity(tenant, "personal", "Foreldreløs");
  }
}, 240_000);

afterAll(async () => {
  for (const pool of [app, admin]) await pool?.end();
  await stop?.();
}, 120_000);

describe("sletting av ett minneområde når entiteter deles med andre rom", () => {
  let bystander: Array<{ name: string; space: string }> = [];
  let bystanderRows: Record<string, number>[] = [];
  const ROOMS_WITH_ROWS: readonly MemorySpace[] = ["personal", "home", "health", "project"];

  it("oppsettet: entitetene ligger i rommet de først ble nevnt i og brukes på tvers", async () => {
    expect(await names(A)).toEqual([
      { name: "Dagboka", space: "personal" }, { name: "Delt Verksted", space: "personal" }, { name: "Felles Rørlegger", space: "home" }, { name: "Foreldreløs", space: "personal" }, { name: "Hjemmeklubben", space: "home" },
      { name: "Kun Personlig", space: "personal" }, { name: "Legesenteret", space: "health" }, { name: "Notatboka", space: "personal" }, { name: "Relasjonskilde", space: "home" }, { name: "Relasjonsmål", space: "home" }
    ]);
    bystander = await names(B);
    bystanderRows = [];
    for (const space of ROOMS_WITH_ROWS) bystanderRows.push(await roomRows(B, space));
  });

  it("konteksten: ett rom per RLS-kontekst, og rom uten rad leses også", async () => {
    const contexts = await contextsOf({ type: "memory_space", tenant_id: A, memory_space_id: "personal" });
    for (const context of contexts) expect(context.split(",")).toHaveLength(1);
    for (const room of ["personal", "home", "health", "project", "business", "guest", "shared"]) expect(contexts, room).toContain(room);
  });

  it("oppslagene bærer rommet selv: entitetene som telles er de samme uten radsikkerhet", async () => {
    const counted = async (pool: pg.Pool): Promise<number | undefined> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        return (await planScope(client, "count", { type: "memory_space", tenant_id: B, memory_space_id: "personal" })).recordCounts.entities;
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    expect(await counted(app)).toBe(4);
    expect(await counted(admin)).toBe(4);
  });

  it("`personal`: fullfører; delte entiteter beholdes med lenkene i de andre rommene, entiteter ingen andre bruker forsvinner (også de som ligger i `home`)", async () => {
    const before = { home: await roomRows(A, "home"), health: await roomRows(A, "health"), project: await roomRows(A, "project") };
    const counts = await eraseRoom(A, "personal");
    expect(counts.entities).toBe(4); // «Foreldreløs», «Kun Personlig», «Relasjonskilde» og «Relasjonsmål»
    expect(await names(A)).toEqual([
      { name: "Dagboka", space: "personal" }, { name: "Delt Verksted", space: "personal" }, { name: "Felles Rørlegger", space: "home" }, { name: "Hjemmeklubben", space: "home" },
      { name: "Legesenteret", space: "health" }, { name: "Notatboka", space: "personal" }
    ]);
    expect(await roomRows(A, "home")).toEqual(before.home);
    expect(await roomRows(A, "health")).toEqual(before.health);
    expect(await roomRows(A, "project")).toEqual(before.project);
    expect(await count("memory_items WHERE tenant_id = $1 AND space = 'personal'", [A])).toBe(0);
    expect(await count("memory_item_entities WHERE tenant_id = $1 AND space = 'personal'", [A])).toBe(0);
    expect(await count("relations WHERE tenant_id = $1 AND space = 'personal'", [A])).toBe(0);
  });

  it("`project`: entiteter bare relasjonene der holdt igjen forsvinner, den `home` bruker står", async () => {
    const counts = await eraseRoom(A, "project");
    expect(counts.entities).toBe(2); // «Dagboka» og «Notatboka»
    expect((await names(A)).map((e) => e.name)).toEqual(["Delt Verksted", "Felles Rørlegger", "Hjemmeklubben", "Legesenteret"]);
  });

  it("`home`: alt rommet brukte forsvinner, også entiteten som ligger i `personal`", async () => {
    const counts = await eraseRoom(A, "home");
    expect(counts.entities).toBe(3);
    expect(await names(A)).toEqual([{ name: "Legesenteret", space: "health" }]);
  });

  it("`health`: det siste forsvinner, og ingen lenker eller relasjoner står igjen", async () => {
    const counts = await eraseRoom(A, "health");
    expect(counts.entities).toBe(1);
    expect(await names(A)).toEqual([]);
    for (const table of ["memory_item_entities", "relations", "memory_items"]) expect(await count(`${table} WHERE tenant_id = $1`, [A]), table).toBe(0);
  });

  it("den andre tenanten, med de samme navnene, er urørt av alle slettingene", async () => {
    expect(await names(B)).toEqual(bystander);
    const rows: Record<string, number>[] = [];
    for (const space of ROOMS_WITH_ROWS) rows.push(await roomRows(B, space));
    expect(rows).toEqual(bystanderRows);
  });
});
