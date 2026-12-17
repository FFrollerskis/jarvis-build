import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-UA2a (migrasjon 310): `knowledge_sync_state` og `knowledge_documents.source_version`.
 *
 * NEGATIV ORG-A/B- OG ROM-TEST som runtime-rollen (et LOGIN-medlem av jarvis_app: NOSUPERUSER, NOBYPASSRLS - en superbruker ville gjort RLS usynlig og bevist ingenting):
 * SELECT, INSERT, UPDATE og DELETE på tvers av tenant OG på tvers av rom nektes, også når raden selv bærer en falsk `tenant_id`/`memory_space_id`. Hver nekt har en kontroll
 * (egen tenant og eget rom virker) så beviset ikke er vakuøst, og administratoren verifiserer til slutt at ingen fremmed rad ble endret.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

const A = "tenant-ua2a-rls-a";
const B = "tenant-ua2a-rls-b";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-rls-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_rls LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_rls");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}','A','person'), ('${B}','B','person');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_rls", password: "pw2" });
  // Fire rader fra administratoren (kjente utgangsverdier): A/personal, A/business, A/health og B/personal.
  for (const [tenant, space, cursor] of [[A, "personal", "A-personal"], [A, "business", "A-business"], [A, "health", "A-health"], [B, "personal", "B-personal"]] as const) {
    await adminPool.query(
      `INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key, cursor_value, generation)
       VALUES ($1, $2, 'google_drive', 'drive:rls', 'listing_cursor', '', $3, 1)`,
      [tenant, space, cursor]
    );
  }
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

interface Outcome {
  code?: string;
  rowCount: number | null;
  rows: Array<Record<string, unknown>>;
}

/** Kjører ÉN setning som runtime-rollen i en egen transaksjon med gitt tenant/rom-kontekst. En feil blir en `code` (SQLSTATE), aldri et kast - en nektet setning avbryter transaksjonen. */
async function attempt(tenant: string, spaces: MemorySpace[], sql: string, params: unknown[] = []): Promise<Outcome> {
  try {
    return await withMemoryTransaction(appPool, tenant, spaces, async (client) => {
      const r = await client.query(sql, params);
      return { rowCount: r.rowCount, rows: r.rows as Array<Record<string, unknown>> };
    });
  } catch (err) {
    return { code: (err as { code?: string }).code ?? "unknown", rowCount: null, rows: [] };
  }
}

const adminRows = async (): Promise<Array<{ tenant_id: string; memory_space_id: string; cursor_value: string | null; generation: number }>> =>
  (await adminPool.query("SELECT tenant_id, memory_space_id, cursor_value, generation FROM knowledge_sync_state WHERE source_instance_id = 'drive:rls' ORDER BY tenant_id, memory_space_id")).rows;

const INSERT_ROW = `INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key, cursor_value, generation)
                    VALUES ($1, $2, 'google_drive', $3, 'listing_cursor', '', 'forged', 1)`;

describe("katalogen: tabellen er under FORCE RLS med fire tenant-policyer og én RESTRICTIVE rom-policy", () => {
  it("RLS er påslått OG tvunget, og policyene har riktig kommando og modus", async () => {
    const t = await adminPool.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'knowledge_sync_state'");
    expect(t.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const p = await adminPool.query("SELECT policyname, permissive, cmd FROM pg_policies WHERE tablename = 'knowledge_sync_state' ORDER BY policyname");
    expect(p.rows).toEqual([
      { policyname: "knowledge_sync_state_space", permissive: "RESTRICTIVE", cmd: "ALL" },
      { policyname: "knowledge_sync_state_tenant_delete", permissive: "PERMISSIVE", cmd: "DELETE" },
      { policyname: "knowledge_sync_state_tenant_insert", permissive: "PERMISSIVE", cmd: "INSERT" },
      { policyname: "knowledge_sync_state_tenant_select", permissive: "PERMISSIVE", cmd: "SELECT" },
      { policyname: "knowledge_sync_state_tenant_update", permissive: "PERMISSIVE", cmd: "UPDATE" }
    ]);
  });

  it("runtime-rollen er verken superbruker eller BYPASSRLS, og har ikke TRUNCATE/REFERENCES/TRIGGER på tabellen", async () => {
    const r = await adminPool.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'jarvis_ua2a_rls'");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const grants = await adminPool.query("SELECT privilege_type FROM information_schema.role_table_grants WHERE table_name = 'knowledge_sync_state' AND grantee = 'jarvis_app' ORDER BY privilege_type");
    expect(grants.rows.map((g: { privilege_type: string }) => g.privilege_type)).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);
  });
});

describe("SELECT: kun egen tenant og kun rommene i konteksten", () => {
  it("kontroll: egen tenant og eget rom ser sin rad", async () => {
    const r = await attempt(A, ["personal"], "SELECT cursor_value FROM knowledge_sync_state WHERE source_instance_id = 'drive:rls'");
    expect(r.rows).toEqual([{ cursor_value: "A-personal" }]);
  });

  it("tenant A ser aldri tenant B (selv uten filter og selv ved å be om B sin tenant_id)", async () => {
    // health kan aldri kombineres med andre rom i samme transaksjon (MEMORY_ARCHITECTURE §4): egen kontekst.
    const all = await attempt(A, ["personal", "business"], "SELECT tenant_id, memory_space_id FROM knowledge_sync_state WHERE source_instance_id = 'drive:rls' ORDER BY memory_space_id");
    expect(all.rows).toEqual([{ tenant_id: A, memory_space_id: "business" }, { tenant_id: A, memory_space_id: "personal" }]);
    const health = await attempt(A, ["health"], "SELECT tenant_id, cursor_value FROM knowledge_sync_state WHERE source_instance_id = 'drive:rls'");
    expect(health.rows).toEqual([{ tenant_id: A, cursor_value: "A-health" }]);
    const forged = await attempt(A, ["personal"], "SELECT cursor_value FROM knowledge_sync_state WHERE tenant_id = $1", [B]);
    expect(forged.rows).toEqual([]);
  });

  it("rom utenfor konteksten er usynlige: personal ser ikke business eller health (også ved å be om dem)", async () => {
    const r = await attempt(A, ["personal"], "SELECT memory_space_id FROM knowledge_sync_state WHERE source_instance_id = 'drive:rls' AND memory_space_id IN ('business', 'health')");
    expect(r.rows).toEqual([]);
  });

  it("uten kontekst (ingen tenant og ingen rom) er alt nektet: standarden er «nekt»", async () => {
    const client = await appPool.connect();
    try {
      const r = await client.query("SELECT count(*)::int AS n FROM knowledge_sync_state");
      expect(r.rows[0]).toEqual({ n: 0 });
      await expect(client.query(INSERT_ROW, [A, "personal", "drive:rls-nocontext"])).rejects.toMatchObject({ code: "42501" });
    } finally {
      client.release();
    }
  });
});

describe("INSERT: falsk tenant_id eller falskt memory_space_id i raden nektes", () => {
  it("kontroll: egen tenant og eget rom kan skrive", async () => {
    const r = await attempt(A, ["personal"], INSERT_ROW, [A, "personal", "drive:rls-own"]);
    expect(r.code).toBeUndefined();
    expect(r.rowCount).toBe(1);
  });

  it("tenant A kan ikke skrive en rad med tenant B sin tenant_id", async () => {
    const r = await attempt(A, ["personal"], INSERT_ROW, [B, "personal", "drive:rls-forged-tenant"]);
    expect(r.code).toBe("42501");
  });

  it("personal kan ikke skrive en rad i business (rommet er ikke i konteksten), og business-konteksten kan ikke skrive i health", async () => {
    expect((await attempt(A, ["personal"], INSERT_ROW, [A, "business", "drive:rls-forged-space"])).code).toBe("42501");
    expect((await attempt(A, ["business"], INSERT_ROW, [A, "health", "drive:rls-forged-space-2"])).code).toBe("42501");
  });

  it("en rad i et rom utenfor romvokabularet avvises av CHECK, ikke bare av policyen", async () => {
    const r = await adminPool.query(INSERT_ROW, [A, "kjeller", "drive:rls-bad-space"]).then(() => "ok", (e: { code?: string }) => e.code);
    expect(r).toBe("23514");
  });
});

describe("UPDATE: kun egne rader i egne rom, og ingen flytting til en annen tenant eller et annet rom", () => {
  it("kontroll: egen rad kan oppdateres", async () => {
    const r = await attempt(A, ["personal"], "UPDATE knowledge_sync_state SET generation = generation + 1 WHERE source_instance_id = 'drive:rls' AND memory_space_id = 'personal'");
    expect(r.rowCount).toBe(1);
  });

  it("tenant A kan ikke oppdatere tenant B sin rad (0 rader, også med B sin tenant_id i WHERE)", async () => {
    const r = await attempt(A, ["personal"], "UPDATE knowledge_sync_state SET cursor_value = 'hacked' WHERE tenant_id = $1", [B]);
    expect(r.code).toBeUndefined();
    expect(r.rowCount).toBe(0);
  });

  it("personal-konteksten kan ikke oppdatere business- eller health-raden i samme tenant", async () => {
    const r = await attempt(A, ["personal"], "UPDATE knowledge_sync_state SET cursor_value = 'hacked' WHERE memory_space_id IN ('business', 'health')");
    expect(r.rowCount).toBe(0);
  });

  it("en egen rad kan ikke flyttes til tenant B (WITH CHECK) eller til et rom utenfor konteksten", async () => {
    const toTenant = await attempt(A, ["personal"], "UPDATE knowledge_sync_state SET tenant_id = $1 WHERE source_instance_id = 'drive:rls' AND memory_space_id = 'personal'", [B]);
    expect(toTenant.code).toBe("42501");
    const toSpace = await attempt(A, ["personal"], "UPDATE knowledge_sync_state SET memory_space_id = 'business' WHERE source_instance_id = 'drive:rls' AND memory_space_id = 'personal'");
    expect(toSpace.code).toBe("42501");
  });
});

describe("DELETE: kun egne rader i egne rom", () => {
  it("tenant A og personal-konteksten kan ikke slette tenant B sin rad eller business-/health-raden", async () => {
    expect((await attempt(A, ["personal"], "DELETE FROM knowledge_sync_state WHERE tenant_id = $1", [B])).rowCount).toBe(0);
    expect((await attempt(A, ["personal"], "DELETE FROM knowledge_sync_state WHERE memory_space_id IN ('business', 'health')")).rowCount).toBe(0);
  });

  it("kontroll: egen rad i eget rom kan slettes", async () => {
    const r = await attempt(A, ["personal"], "DELETE FROM knowledge_sync_state WHERE source_instance_id = 'drive:rls-own'");
    expect(r.rowCount).toBe(1);
  });
});

describe("etter alle forsøkene: ingen fremmed rad er endret (administratoren leser sannheten)", () => {
  it("de fire utgangsradene har uendret markør; kun A/personal er talt opp (kontrollen over)", async () => {
    const rows = await adminRows();
    expect(rows.map((r) => `${r.tenant_id}/${r.memory_space_id}=${r.cursor_value}`)).toEqual([
      `${A}/business=A-business`, `${A}/health=A-health`, `${A}/personal=A-personal`, `${B}/personal=B-personal`
    ]);
    expect(rows.find((r) => r.tenant_id === A && r.memory_space_id === "personal")?.generation).toBe(2);
    for (const r of rows.filter((x) => !(x.tenant_id === A && x.memory_space_id === "personal"))) expect(r.generation, `${r.tenant_id}/${r.memory_space_id}`).toBe(1);
  });
});

describe("CHECK-regler: formen på tilstanden er lukket", () => {
  const base = { tenant: A, space: "personal", type: "google_drive", instance: "drive:check", kind: "listing_cursor" };
  const insert = async (over: Partial<{ tenant: string; space: string; kind: string; key: string; cursor: string | null; generation: number; invalidatedAt: string | null; reason: string | null; instance: string; type: string }>): Promise<string> => {
    const o = { ...base, key: "", cursor: null as string | null, generation: 1, invalidatedAt: null as string | null, reason: null as string | null, ...over };
    try {
      await adminPool.query(
        `INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key, cursor_value, generation, invalidated_at, invalid_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [o.tenant, o.space, o.type, o.instance, o.kind, o.key, o.cursor, o.generation, o.invalidatedAt, o.reason]
      );
      await adminPool.query("DELETE FROM knowledge_sync_state WHERE source_instance_id LIKE 'drive:check%'");
      return "ok";
    } catch (err) {
      return (err as { code?: string }).code ?? "unknown";
    }
  };

  it("kontroll: en gyldig rad lagres", async () => {
    expect(await insert({ cursor: "side-token-1" })).toBe("ok");
  });

  it("ukjent tilstandstype, for lang markør, for lang nøkkel og negativ generasjon avvises", async () => {
    expect(await insert({ kind: "content_dump" })).toBe("23514");
    expect(await insert({ cursor: "x".repeat(2049) })).toBe("23514");
    expect(await insert({ cursor: "x".repeat(2048) })).toBe("ok");
    expect(await insert({ key: "k".repeat(129) })).toBe("23514");
    expect(await insert({ generation: -1 })).toBe("23514");
  });

  it("målepunktet (listing_watermark) kan aldri bære en ugjennomsiktig markør: lesemodellen for ferskhet er innholdsfri ved konstruksjon", async () => {
    expect(await insert({ kind: "listing_watermark", cursor: "token" })).toBe("23514");
    expect(await insert({ kind: "listing_watermark", cursor: null })).toBe("ok");
  });

  it("ugyldig-markeringen er et par (tidspunkt og kort kode) og koden har et lukket format (ingen feilmelding, ingen mellomrom)", async () => {
    expect(await insert({ invalidatedAt: "2026-01-01T00:00:00Z", reason: null })).toBe("23514");
    expect(await insert({ invalidatedAt: null, reason: "cursor_expired" })).toBe("23514");
    expect(await insert({ invalidatedAt: "2026-01-01T00:00:00Z", reason: "cursor_expired" })).toBe("ok");
    expect(await insert({ invalidatedAt: "2026-01-01T00:00:00Z", reason: "Cursor expired: 410 Gone" })).toBe("23514");
    expect(await insert({ invalidatedAt: "2026-01-01T00:00:00Z", reason: "a".repeat(49) })).toBe("23514");
  });

  it("kildetype og kildeinstans har begrenset lengde og kan ikke være tomme: type opptil 128 og instans opptil 1024 tegn", async () => {
    // Instansene må begynne med `drive:check` for at oppryddingen i hjelperen skal finne dem.
    const instanceOf = (length: number): string => "drive:check".padEnd(length, "i");
    expect(await insert({ type: "" })).toBe("23514");
    expect(await insert({ instance: "" })).toBe("23514");
    expect(await insert({ type: "t".repeat(129) })).toBe("23514");
    expect(await insert({ type: "t".repeat(128) })).toBe("ok");
    expect(await insert({ instance: instanceOf(1025) })).toBe("23514");
    expect(await insert({ instance: instanceOf(1024) })).toBe("ok");
    expect(await insert({ instance: instanceOf(257) })).toBe("ok");
    // Den bredeste kombinasjonen av grensene (type, instans og nøkkel) får også plass i den unike indeksen.
    expect(await insert({ type: "t".repeat(128), instance: instanceOf(1024), key: "k".repeat(128) })).toBe("ok");
  });

  it("den bredeste identiteten synk-tjenesten godtar (type 128 tegn, instans 2048 byte av 3-byte-tegn, nøkkel 128) får plass i den unike indeksen; en bredere gjør ikke det", async () => {
    // Tjenesten (`stateIdentityFits`) lar instans-id-en være høyst 2048 byte UTF-8 fordi en indeksrad i Postgres ikke kan bli større enn ca. 2,7 kB.
    // Tilfeldige 3-byte-tegn fra en fast generator (samme tegn hver gang) lar seg ikke komprimere: dette er verste tilfellet for kombinasjonen.
    let seed = 12345;
    const wide = (count: number): string => {
      let out = "";
      for (let i = 0; i < count; i += 1) {
        seed = (seed * 48271) % 2147483647;
        out += String.fromCodePoint(0x4e00 + (seed % 20000));
      }
      return out;
    };
    const widest = "drive:check" + wide(679);
    expect(Buffer.byteLength(widest, "utf8")).toBe(2048);
    expect(await insert({ type: wide(128), instance: widest, key: "k".repeat(128) })).toBe("ok");
    // Uten bytesperren ville 900 slike tegn (godkjent av CHECK-regelen: høyst 1024 tegn) feilet først i indeksen (SQLSTATE 54000, program_limit_exceeded).
    expect(await insert({ instance: "drive:check" + wide(900) })).toBe("54000");
  });

  it("identiteten er unik: samme (tenant, rom, kilde, instans, type, nøkkel) kan ikke lagres to ganger", async () => {
    await adminPool.query(
      "INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, generation) VALUES ($1, 'personal', 'google_drive', 'drive:check-unique', 'listing_cursor', 1)",
      [A]
    );
    const dup = await adminPool
      .query("INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, generation) VALUES ($1, 'personal', 'google_drive', 'drive:check-unique', 'listing_cursor', 1)", [A])
      .then(() => "ok", (e: { code?: string }) => e.code);
    expect(dup).toBe("23505");
    await adminPool.query("DELETE FROM knowledge_sync_state WHERE source_instance_id = 'drive:check-unique'");
  });

  it("tenant_id har fremmednøkkel mot tenants (en ukjent tenant avvises)", async () => {
    expect(await insert({ tenant: "tenant-finnes-ikke" })).toBe("23503");
  });
});

describe("knowledge_documents.source_version: utvidelsen er forover-kompatibel og begrenset", () => {
  it("kolonnen finnes, er NULL for eksisterende rader (ingen etterfylling) og har en lengdegrense på 256", async () => {
    const col = await adminPool.query("SELECT is_nullable, data_type FROM information_schema.columns WHERE table_name = 'knowledge_documents' AND column_name = 'source_version'");
    expect(col.rows[0]).toEqual({ is_nullable: "YES", data_type: "text" });
    const insertDoc = async (id: string, version: string | null): Promise<string> => {
      try {
        await adminPool.query(
          `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, source_version)
           VALUES ($1, $2, 'personal', 'test', 'inst-sv', $1, 'test://x', 't', 'c', 'text/plain', 'h', $3)`,
          [id, A, version]
        );
        return "ok";
      } catch (err) {
        return (err as { code?: string }).code ?? "unknown";
      }
    };
    expect(await insertDoc("kd-sv-null", null)).toBe("ok");
    expect(await insertDoc("kd-sv-256", "v".repeat(256))).toBe("ok");
    expect(await insertDoc("kd-sv-257", "v".repeat(257))).toBe("23514");
    await adminPool.query("DELETE FROM knowledge_documents WHERE source_instance_id = 'inst-sv'");
  });
});
