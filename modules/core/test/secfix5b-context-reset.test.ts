import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { MessageStore, fastRoute, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-SECFIX5b: eierens «ny samtale» - kontekstgrensen på lagringslaget (migrasjon 314, `MessageStore`) og kommandoen i hurtigbanen.
 *  A. skjema: kolonnen, sjekkbegrensningen (en grense er alltid en skrevet, ubetrodd-fri brukerrad) og at app-rollen aldri kan endre den
 *  B. `save`: kun eksakt `true` setter grensen; revisjonsraden bærer kun meldings-id (aldri innhold)
 *  C. `history()`: kun rader ETTER den nyeste grensen i SAMME sesjon og tenant (kommandoraden regnes ikke med); ingenting slettes
 *  D. `history(..., { acrossReset: true })`: kun til låseavgjørelser, «som om grensen aldri var gitt» (kommandoraden og svaret rett etter er ute)
 *  E. `lastContextReset()`: tidspunktet for den nyeste grensen i egen sesjon
 *  F. hurtigbanen: eksakt, forankret kommando - aldri midt i en vanlig setning
 * Alle data er syntetiske.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let store: MessageStore;

const base = { person_id: "p-1", device_id: "d-1", auth_strength: "active", memory_space_id: "personal" } as const;
const web: IdentityContext = { ...base, tenant_id: "t-a", session_id: "s-web", channel: "web" };
const second: IdentityContext = { ...base, tenant_id: "t-a", session_id: "s-second", channel: "web" };
const voice: IdentityContext = { ...base, tenant_id: "t-a", session_id: "s-voice", channel: "voice" };
const foreign: IdentityContext = { ...base, tenant_id: "t-b", session_id: "s-b", channel: "web" };

const rowOf = async (messageId: string): Promise<{ context_reset: boolean; role: string; content: string }> => (await admin.query("SELECT context_reset, role, content FROM messages WHERE message_id = $1", [messageId])).rows[0] as { context_reset: boolean; role: string; content: string };
const contents = async (identity: IdentityContext, limit = 20, opts?: { acrossReset?: boolean }): Promise<string[]> => (await store.history(identity, limit, opts)).map((m) => m.content);
const countRows = async (session: string): Promise<number> => ((await admin.query("SELECT count(*)::int AS n FROM messages WHERE session_id = $1", [session])).rows[0] as { n: number }).n;
const auditOf = async (type: string, session: string): Promise<Array<Record<string, unknown>>> => (await admin.query("SELECT payload FROM audit_events WHERE type = $1 AND session_id = $2 ORDER BY audit_id", [type, session])).rows.map((r) => (r as { payload: Record<string, unknown> }).payload);

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix5b-store-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const conn = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...conn, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5b LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_secfix5b");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-a','A','person'), ('t-b','B','business');
    INSERT INTO people (person_id, display_name) VALUES ('p-1','Én');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-1','t-a'), ('p-1','t-b');
    INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES
      ('s-web','t-a','p-1','closed','web','d-1'), ('s-second','t-a','p-1','closed','web','d-1'), ('s-voice','t-a','p-1','closed','voice','d-1'), ('s-b','t-b','p-1','closed','web','d-1');`);
  app = new pg.Pool({ ...conn, user: "jarvis_secfix5b", password: "pw2" });
  app.on("error", () => undefined);
  store = new MessageStore(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("A: skjema (migrasjon 314)", () => {
  it("kolonnen finnes, er NOT NULL med standard false, og gamle rader er ingen grense", async () => {
    const cols = (await admin.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'messages' AND column_name = 'context_reset'")).rows as Array<Record<string, string>>;
    expect(cols).toEqual([{ data_type: "boolean", is_nullable: "NO", column_default: "false" }]);
    await admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content) VALUES ('m-old','t-a','s-second','user','gammel rad')");
    expect((await rowOf("m-old")).context_reset).toBe(false);
  });

  it("databasen avviser en grense på en assistent-, verktøy- eller systemrad og på en talt eller merket brukerrad", async () => {
    const insert = (id: string, role: string, extra: string, values: string): Promise<unknown> => admin.query(`INSERT INTO messages (message_id, tenant_id, session_id, role, content, context_reset${extra}) VALUES ('${id}','t-a','s-second','${role}','x', true${values})`);
    for (const [id, role] of [["m-bad-a", "assistant"], ["m-bad-t", "tool"], ["m-bad-s", "system"]] as const) await expect(insert(id, role, "", ""), role).rejects.toThrow(/messages_context_reset_owner_typed/);
    await expect(insert("m-bad-sp", "user", ", spoken", ", true")).rejects.toThrow(/messages_context_reset_owner_typed/);
    await expect(insert("m-bad-ta", "user", ", tainted", ", true")).rejects.toThrow(/messages_context_reset_owner_typed/);
  });

  it("app-rollen kan aldri endre grensen etter innsetting (ingen UPDATE-rettighet på kolonnen)", async () => {
    const id = await store.save(second, "user", "en vanlig rad");
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', 't-a', true)");
      expect((await client.query("SELECT count(*)::int AS n FROM messages WHERE message_id = $1", [id])).rows[0]).toEqual({ n: 1 }); // raden ses (ikke bare RLS som skjuler den)
      await expect(client.query("UPDATE messages SET context_reset = true WHERE message_id = $1", [id])).rejects.toThrow(/permission denied/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    expect((await rowOf(id)).context_reset).toBe(false);
  });
});

describe("B: save({ contextReset })", () => {
  it("setter grensen kun for eksakt `true` - alle andre verdier gir en vanlig rad (den sikre retningen er å beholde konteksten)", async () => {
    const set = await store.save(second, "user", "ny samtale", { contextReset: true });
    expect((await rowOf(set)).context_reset).toBe(true);
    for (const value of [false, undefined, "true", 1, null, {}]) {
      const id = await store.save(second, "user", "ikke en grense", { contextReset: value as never });
      expect((await rowOf(id)).context_reset, String(value)).toBe(false);
    }
  });

  it("revisjonen: én egen rad `conversation.context_reset` med kun meldings-id, i samme transaksjon - aldri innholdet", async () => {
    const before = (await auditOf("conversation.context_reset", "s-second")).length;
    const id = await store.save(second, "user", "nullstill samtalen", { contextReset: true });
    const rows = await auditOf("conversation.context_reset", "s-second");
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toEqual({ message_id: id });
    expect(JSON.stringify(rows)).not.toContain("nullstill");
  });

  it("en talt grense avvises av databasen: ingen rad og ingen revisjonsrad skrives (alt eller ingenting)", async () => {
    const before = await countRows("s-voice");
    const audits = (await auditOf("conversation.context_reset", "s-voice")).length;
    await expect(store.save(voice, "user", "ny samtale", { contextReset: true })).rejects.toThrow(/messages_context_reset_owner_typed/);
    expect(await countRows("s-voice")).toBe(before);
    expect((await auditOf("conversation.context_reset", "s-voice")).length).toBe(audits);
    await expect(store.save(web, "assistant", "ny samtale", { contextReset: true })).rejects.toThrow(/messages_context_reset_owner_typed/);
  });
});

describe("C: history() leser kun etter den nyeste grensen i egen sesjon og tenant", () => {
  it("rader før grensen og selve kommandoraden er ute; uten grense er alt med; en ny grense flytter skillet; ingenting slettes", async () => {
    await store.save(web, "user", "gammelt 1");
    await store.save(web, "assistant", "gammelt 2", { taint: { sources: ["tasks.job_delivery"] } });
    expect(await contents(web)).toEqual(["gammelt 1", "gammelt 2"]);
    await store.save(web, "user", "ny samtale", { contextReset: true });
    expect(await contents(web)).toEqual([]);
    await store.save(web, "assistant", "svar etter grensen");
    await store.save(web, "user", "mellom 1");
    expect(await contents(web)).toEqual(["svar etter grensen", "mellom 1"]);
    await store.save(web, "user", "start samtalen på nytt", { contextReset: true });
    await store.save(web, "user", "nytt 1");
    expect(await contents(web)).toEqual(["nytt 1"]);
    expect(await countRows("s-web")).toBe(7); // alt ligger fortsatt i tabellen (innsyn og eksport er uendret)
  });

  it("en grense i en annen sesjon eller en annen tenant påvirker ikke denne", async () => {
    await store.save(foreign, "user", "fremmed gammelt");
    const before = await contents(web);
    await store.save(second, "user", "ny samtale", { contextReset: true });
    await store.save(foreign, "user", "ny samtale", { contextReset: true });
    expect(await contents(web)).toEqual(before);
    expect(await contents(foreign)).toEqual([]);
    await store.save(foreign, "user", "fremmed nytt");
    expect(await contents(foreign)).toEqual(["fremmed nytt"]);
    // identiteten i tenant A med tenant B sin sesjons-id ser ingenting (RLS)
    expect(await contents({ ...web, session_id: "s-b" })).toEqual([]);
  });

  it("grensen anvendes FØR limit: mange gamle rader fyller ikke opp vinduet og nye rader begrenses som før", async () => {
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-limit','t-a','p-1','closed','web','d-1')");
    const identity = { ...web, session_id: "s-limit" };
    for (let i = 0; i < 25; i += 1) await store.save(identity, "user", `gammel ${i}`);
    await store.save(identity, "user", "ny samtale", { contextReset: true });
    for (let i = 0; i < 3; i += 1) await store.save(identity, "user", `ny ${i}`);
    expect(await contents(identity)).toEqual(["ny 0", "ny 1", "ny 2"]);
    expect(await contents(identity, 2)).toEqual(["ny 1", "ny 2"]);
  });

  it("en nylig grense i en lang økt: history() leser bare vinduet, ikke hele økten", async () => {
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-long','t-a','p-1','closed','web','d-1')");
    const identity = { ...web, session_id: "s-long" };
    await admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content, created_at) SELECT 'm-long-' || g, 't-a', 's-long', 'user', 'rad ' || g, now() - interval '1 day' + g * interval '1 millisecond' FROM generate_series(1, 2000) g");
    await store.save(identity, "user", "ny samtale", { contextReset: true });
    await store.save(identity, "user", "etter grensen");
    await admin.query("ANALYZE messages");

    // lesesetningen slik lageret faktisk sender den
    let read: { text: string; params: unknown[] } | undefined;
    const recording = {
      connect: async () => {
        const client = await app.connect();
        return {
          query: (text: string, params?: unknown[]) => {
            if (text.startsWith("SELECT message_id")) read = { text, params: params ?? [] };
            return client.query(text, params);
          },
          release: () => client.release()
        };
      }
    } as unknown as pg.Pool;
    expect((await new MessageStore(recording).history(identity)).map((m) => m.content)).toEqual(["etter grensen"]);

    type Node = { "Relation Name"?: string; "Actual Rows"?: number; "Rows Removed by Filter"?: number; "Actual Loops"?: number; Plans?: Node[] };
    const rowsRead = (node: Node): number => (node["Relation Name"] === "messages" ? ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) * (node["Actual Loops"] ?? 1) : 0) + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', 't-a', true)");
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_bitmapscan = off");
      const plan = (await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${read!.text}`, read!.params)).rows[0] as { "QUERY PLAN": Array<{ Plan: Node }> };
      const total = rowsRead(plan["QUERY PLAN"][0]!.Plan);
      expect(total).toBeGreaterThan(0);
      expect(total).toBeLessThanOrEqual(50);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});

describe("D: history(…, { acrossReset: true }) - kun for låser: «som om grensen aldri var gitt»", () => {
  it("kommandoraden og svaret rett etter er ute, alt annet før og etter er med, og limit gjelder", async () => {
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-across','t-a','p-1','closed','web','d-1')");
    const identity = { ...web, session_id: "s-across" };
    await store.save(identity, "user", "før 1");
    await store.save(identity, "assistant", "før 2");
    await store.save(identity, "user", "ny samtale", { contextReset: true });
    await store.save(identity, "assistant", "Ny samtale startet.");
    await store.save(identity, "user", "etter 1");
    await store.save(identity, "assistant", "etter 2");
    expect(await contents(identity, 20, { acrossReset: true })).toEqual(["før 1", "før 2", "etter 1", "etter 2"]);
    expect(await contents(identity, 3, { acrossReset: true })).toEqual(["før 2", "etter 1", "etter 2"]);
    expect(await contents(identity)).toEqual(["Ny samtale startet.", "etter 1", "etter 2"]);
    const rows = await store.history(identity, 20, { acrossReset: true });
    expect(Object.keys(rows[0]!).sort()).toEqual(["channel", "connector_data", "content", "created_at", "message_id", "restricted", "role", "spoken", "taint_sources", "tainted", "turn_pending", "turn_restricted", "unsettled_context"]); // WP-SECFIX16: tre nye kolonner; WP-SECFIX21: `turn_pending` og `unsettled_context`; `context_reset` lekker fortsatt ikke ut
  });

  it("en merket eller begrenset rad rett etter kommandoen (f.eks. en jobblevering) er ingen kvittering og tas med; flere grenser etter hverandre tar ikke plass i vinduet", async () => {
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-across-2','t-a','p-1','closed','web','d-1')");
    const identity = { ...web, session_id: "s-across-2" };
    await store.save(identity, "user", "før");
    await store.save(identity, "user", "ny samtale", { contextReset: true });
    await store.save(identity, "assistant", "LEVERING begrenset", { restricted: true });
    await store.save(identity, "assistant", "kvittering 1");
    await store.save(identity, "user", "ny samtale", { contextReset: true });
    await store.save(identity, "assistant", "LEVERING merket", { taint: { sources: ["tasks.job_delivery"] } });
    await store.save(identity, "user", "ny samtale", { contextReset: true });
    await store.save(identity, "assistant", "kvittering 3");
    expect(await contents(identity, 20, { acrossReset: true })).toEqual(["før", "LEVERING begrenset", "kvittering 1", "LEVERING merket"]);
    expect(await contents(identity, 3, { acrossReset: true })).toEqual(["LEVERING begrenset", "kvittering 1", "LEVERING merket"]);
  });
});

describe("E: lastContextReset()", () => {
  it("null uten grense; ellers tidspunktet for den nyeste grensen i egen sesjon (tekst med full presisjon)", async () => {
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-last','t-a','p-1','closed','web','d-1')");
    const identity = { ...web, session_id: "s-last" };
    expect(await store.lastContextReset(identity)).toBeNull();
    await store.save(identity, "user", "før");
    await store.save(identity, "user", "ny samtale", { contextReset: true });
    const first = await store.lastContextReset(identity);
    await store.save(identity, "user", "mellom");
    const second_ = await store.save(identity, "user", "new conversation", { contextReset: true });
    const latest = await store.lastContextReset(identity);
    expect(latest).not.toBeNull();
    expect(latest).not.toBe(first);
    const stored = (await admin.query("SELECT created_at = $1::timestamptz AS same FROM messages WHERE message_id = $2", [latest, second_])).rows[0] as { same: boolean };
    expect(stored.same).toBe(true);
    expect(await store.lastContextReset({ ...identity, tenant_id: "t-b" })).toBeNull();
    expect(await store.lastContextReset({ ...identity, session_id: "s-web-finnes-ikke" })).toBeNull();
  });
});

describe("F: kommandoen i hurtigbanen er eksakt og forankret", () => {
  it("de fire formene (med stor bokstav og punktum/utropstegn) er en ny samtale", () => {
    for (const text of ["ny samtale", "Ny samtale.", "NY SAMTALE!", "  ny samtale  ", "start samtalen på nytt", "Start samtalen på nytt.", "START SAMTALEN PÅ NYTT", "nullstill samtalen", "Nullstill samtalen!", "new conversation", "New conversation.", "ny  samtale"]) {
      expect(fastRoute(text), text).toEqual({ kind: "new_conversation" });
    }
  });

  it("midt i en vanlig setning, som spørsmål eller med mer tekst er det ikke en kommando", () => {
    for (const text of [
      "kan vi starte en ny samtale", "ny samtale om bilen", "jeg vil ha en ny samtale med banken", "ny samtale?", "start på nytt?", "hva betyr ny samtale", "ikke ny samtale", "ny samtale, takk",
      "«ny samtale»", "> ny samtale", "ny samtale\nog så en ting til", "nysamtale", "ny\u200bsamtale", "start på nytt med oppskriften", "nullstill samtalen om lån", "ny samtale ...?", "new conversation please",
      // «start på nytt» alene er tvetydig (kan svare på «skal jeg starte synken på nytt?»): vanlig tekst.
      "start på nytt", "Start på nytt.", "START PÅ NYTT", "start samtalen på nytt?", "start samtalen på nytt med oppskriften", "kan du starte samtalen på nytt"
    ]) {
      expect(fastRoute(text)?.kind, JSON.stringify(text)).not.toBe("new_conversation");
    }
  });
});
