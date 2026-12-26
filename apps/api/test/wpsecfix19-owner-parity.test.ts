import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ClaimVerificationService, KnowledgeRetriever, createKnowledgeClaimsPort } from "@jarvis/knowledge";
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, RuleBasedExtractor } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { KnowledgeSearchTransport, MemorySearchTransport, ToolGateway, knowledgeToolDefinitions, memoryToolDefinitions, type SecretProvider } from "@jarvis/tool-gateway";
import { CLAIMS19, DOCS19, ITEMS19, MARK19, OWNER_CHANNELS19, identityFor, resetAccess, seedRetrievalWorld, type Channel19 } from "./support/secfix19-world.ts";

/**
 * WP-SECFIX19: eierens egne kanaler er BYTE-LIKE som før (differensialtest mot basen). Fasiten i `fixtures/secfix19-owner-snapshot.json` er fanget fra basekoden FØR kanalregelen: hvert kall (søk, kontekstblokk, verktøy,
 * kunnskap, påstander, forslag) lagres som SHA-256 av hele svaret (tidsstempler maskert, score avrundet) pluss en lesbar oversikt. Endrer noen svaret på en eierkanal, faller testen.
 */
const FIXTURE = fileURLToPath(new URL("./fixtures/secfix19-owner-snapshot.json", import.meta.url));
const DAY = 86_400_000;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let retriever: MemoryRetriever;
let knowledge: KnowledgeRetriever;
let gateway: ToolGateway;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix19p-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix19p LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix19p;");
  app = createPool({ ...base, user: "jarvis_secfix19p", password: "pw2" });
  await seedRetrievalWorld(admin, app);
  const embeddings = new LocalHashEmbedding();
  retriever = new MemoryRetriever(app, embeddings);
  knowledge = new KnowledgeRetriever(app, embeddings);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  const writer = new MemoryWriter(app, embeddings, new RuleBasedExtractor(), policy);
  const secrets: SecretProvider = { name: "test", async get() { return "secret"; } };
  gateway = new ToolGateway(app, policy, secrets);
  const claims = createKnowledgeClaimsPort(new ClaimVerificationService(app));
  for (const tool of [...memoryToolDefinitions(new MemorySearchTransport(retriever, writer)), ...knowledgeToolDefinitions(new KnowledgeSearchTransport(knowledge, claims))]) gateway.register(tool);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const TIME_KEYS = new Set(["valid_from", "valid_to", "observed_at", "modified_at", "retrieved_at", "published_at", "verified_at", "reverify_by", "researching_since", "proposed_at", "last_synced_at"]);
const ISO_DATE = /\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?Z?)?)?/g;
/** `String(dato)` fra driveren (f.eks. «Sat Dec 26 2026 …»). */
const JS_DATE = /(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT[+-]\d{4}(?: \([^)]*\))?/g;
/** Tidsstempler og id-er som følger klokken maskeres; score avrundes. Alt annet (rekkefølge, felter, tekst) beholdes. */
function mask(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    if (key !== undefined && TIME_KEYS.has(key)) return "<time>";
    if (key === "claim_id" || key === "evidence_id") return "<id>";
    return value.replace(JS_DATE, "<date>").replace(ISO_DATE, "<date>");
  }
  if (typeof value === "number" && key === "score") return Number(value.toFixed(2));
  if (value instanceof Date) return "<time>";
  if (Array.isArray(value)) return value.map((v) => mask(v));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v, k)]));
  return value;
}

interface Entry { overview: string[]; sha256: string }
const entry = (value: unknown, overview: string[]): Entry => ({ overview, sha256: createHash("sha256").update(JSON.stringify(mask(value))).digest("hex") });
const memoryOverview = (rows: unknown): string[] => (rows as Array<{ kind: string; memory_item_id: string; via?: string }>).map((r) => `${r.kind}:${r.memory_item_id}:${r.via ?? "-"}`);
const hitOverview = (rows: unknown): string[] => (rows as Array<{ document_id?: string; knowledge_document_id?: string; sensitivity?: string }>).map((r) => `${r.document_id ?? r.knowledge_document_id}:${r.sensitivity ?? "-"}`);

async function tool(identity: IdentityContext, tool_id: string, action: string, parameters: Record<string, JsonValue>): Promise<unknown> {
  const result = await gateway.execute({ identity, tool_id, action, parameters });
  if (!result.ok) throw new Error(`tool_failed:${tool_id}.${action}:${result.reason}`);
  return result.data;
}

/** Alle kallene som gir minne eller kunnskap til en kaller, på én kanal. */
async function capture(channel: Channel19): Promise<Record<string, Entry>> {
  const personal = identityFor(channel, "personal");
  const health = identityFor(channel, "health");
  const out: Record<string, Entry> = {};
  const measure = async (name: string, run: () => Promise<unknown>, overview: (value: unknown) => string[]): Promise<void> => {
    await resetAccess(admin);
    const value = await run();
    out[name] = entry(value, overview(value));
  };
  const searches: Array<[string, IdentityContext, Parameters<MemoryRetriever["search"]>[1]]> = [
    ["search_personal", personal, { spaces: ["personal"], query: MARK19, limit: 40, touch: false }],
    ["search_limit3", personal, { spaces: ["personal"], query: MARK19, limit: 3, touch: false }],
    ["search_exact", personal, { spaces: ["personal"], query: "Eieren har ADHD og en kolibri-rutine.", limit: 5, touch: false }],
    ["search_timeref", personal, { spaces: ["personal"], query: "kolibri psykolog tirsdager", timeref: new Date(Date.now() - 15 * DAY), limit: 8, touch: false }],
    ["search_health", health, { spaces: ["health"], query: MARK19, limit: 40, touch: false }]
  ];
  for (const [name, identity, options] of searches) await measure(name, () => retriever.search(identity, options), memoryOverview);
  const contexts: Array<[string, IdentityContext, string]> = [
    ["context_personal", personal, MARK19],
    ["context_upcoming", personal, "hva har jeg avtalt fremover"],
    ["context_health", health, MARK19]
  ];
  for (const [name, identity, text] of contexts) {
    await measure(name, () => retriever.contextWithMeta(identity, text, { touch: false }), (v) => {
      const meta = v as { spaces: string[]; sensitivities: string[]; withheld_restricted: number; profile_included: boolean; item_count: number };
      return [meta.spaces.join(","), meta.sensitivities.join(","), `withheld=${meta.withheld_restricted} profile=${meta.profile_included} items=${meta.item_count}`];
    });
  }
  const knowledgeQueries: Array<[string, IdentityContext, { query: string; spaces: MemorySpace[]; limit: number; mentions?: string }]> = [
    ["hits_personal", personal, { query: MARK19, spaces: ["personal"], limit: 10 }],
    ["hits_limit2", personal, { query: MARK19, spaces: ["personal"], limit: 2 }],
    ["hits_mentions", personal, { query: MARK19, spaces: ["personal"], limit: 10, mentions: "Eksempel AS" }],
    ["hits_health", health, { query: MARK19, spaces: ["health"], limit: 10 }]
  ];
  for (const [name, identity, options] of knowledgeQueries) await measure(name, () => knowledge.searchHits(identity, options), hitOverview);
  await measure("knowledge_search_full", () => knowledge.search(personal, { query: MARK19, spaces: ["personal"], limit: 10 }), hitOverview);
  await measure("tool_memory_search", () => tool(personal, "memory", "search", { query: MARK19, limit: 10 }), memoryOverview);
  await measure("tool_knowledge_search", () => tool(personal, "knowledge", "search", { query: MARK19, limit: 10 }), (v) => hitOverview((v as { results: unknown }).results));
  for (const [name, claim] of [["tool_claim_open", CLAIMS19.open], ["tool_claim_protected", CLAIMS19.protected]] as const) {
    await measure(name, () => tool(personal, "knowledge", "get_claim_status", { claim }), (v) => [String((v as { found?: boolean }).found), String((v as { status?: string }).status)]);
  }
  await measure("tool_list_proposals", () => tool(personal, "memory", "list_proposals", {}), (v) => (v as Array<{ memory_item_id: string; total_open: number }>).map((p) => `${p.memory_item_id}:${p.total_open}`));
  return out;
}

describe("WP-SECFIX19 A: eierens kanaler er byte-like som basen", () => {
  it("verdenen er den forventede (sanity)", () => {
    expect(ITEMS19.length).toBeGreaterThan(10);
    expect(DOCS19.length).toBeGreaterThan(5);
  });

  it("hver eierkanal gir nøyaktig basens svar", async () => {
    const quiet = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const quietErr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const snapshotOut = process.env["SECFIX19_SNAPSHOT_OUT"];
      if (snapshotOut) {
        await writeFile(snapshotOut, `${JSON.stringify(await capture("web"), null, 1)}\n`);
        return;
      }
      const golden = JSON.parse(await readFile(FIXTURE, "utf8")) as Record<string, Entry>;
      for (const channel of OWNER_CHANNELS19) {
        const got = await capture(channel);
        expect(Object.keys(got), channel).toEqual(Object.keys(golden));
        for (const [name, value] of Object.entries(got)) expect(value, `${channel}:${name}`).toEqual(golden[name]);
      }
    } finally {
      quiet.mockRestore();
      quietErr.mockRestore();
    }
  });
});
