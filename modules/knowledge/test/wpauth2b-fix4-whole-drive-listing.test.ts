import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { GoogleDriveTransport, ToolGateway, firstWaveTools, resetGoogleAccessTokenCache, type SecretProvider } from "@jarvis/tool-gateway";
import { GoogleDriveKnowledgeSource } from "../src/drive-source.ts";

/**
 * WP-AUTH2b fiksrunde 4 (M-1): kunnskapskilden `whole_drive` (rot-listingen) skal IKKE få befolkningen utvidet til delte stasjoner. Her går en `whole_drive`-kilde (og, som kontrast, en mappe-kilde) gjennom den EKTE `ToolGateway`
 * (embedded Postgres, policy og audit) og den EKTE `GoogleDriveTransport`; kun leverandørgrensen (`fetch`) er falsk. Testen leser URL-ene transporten faktisk sender: `files.list` fra `whole_drive` har `supportsAllDrives=true`
 * men aldri `includeItemsFromAllDrives` (Googles guide for delte stasjoner, lest 2026-12-16: uten parameteren returneres ikke elementer fra delte stasjoner), mens en mappe-listing har begge. Alt er `NOT VERIFIED` mot en ekte
 * Drive (ingen ekte konto er brukt): testen viser kun hva Jarvis SENDER, ikke hva Google returnerer.
 */
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let epg: InstanceType<typeof EmbeddedPostgres>;
let adminPool: pg.Pool;
let appPool: pg.Pool;

const identity: IdentityContext = {
  person_id: "person-owner", tenant_id: "tenant-drive-fix4", memory_space_id: "project",
  session_id: "sess-drive-fix4", device_id: "dev-drive-fix4", channel: "api", auth_strength: "active"
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-drive-fix4-"));
  const leasedPostgres = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  epg = leasedPostgres.postgres;
  const port = leasedPostgres.port;
  stopEmbeddedPostgres = leasedPostgres.stop;
  await epg.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_drive_fix4 LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_drive_fix4");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-drive-fix4','Drive-fix4','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-drive-fix4');
  `);
  appPool = createPool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_drive_fix4", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stopEmbeddedPostgres?.();
}, 120_000);

interface Seen { method: string; url: URL }
let seen: Seen[];
const originalFetch = global.fetch;
const originalEnv = { id: process.env["JARVIS_GOOGLE_CLIENT_ID"], secret: process.env["JARVIS_GOOGLE_CLIENT_SECRET"] };
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const FILE_A = { id: "file-a", name: "a.txt", mimeType: "text/plain", modifiedTime: "2026-01-01T00:00:00.000Z", size: "7" };
const FILE_B = { id: "file-b", name: "b.txt", mimeType: "text/plain", modifiedTime: "2026-01-02T00:00:00.000Z", size: "7" };

beforeEach(() => {
  seen = [];
  resetGoogleAccessTokenCache();
  process.env["JARVIS_GOOGLE_CLIENT_ID"] = "client-id-test";
  process.env["JARVIS_GOOGLE_CLIENT_SECRET"] = "client-secret-test";
  global.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host === "oauth2.googleapis.com") return json({ access_token: "fake-access-token", expires_in: 3600 });
    seen.push({ method: (init?.method ?? "GET").toUpperCase(), url });
    if (url.pathname === "/drive/v3/files") return url.searchParams.get("pageToken") === "page-2" ? json({ files: [FILE_B] }) : json({ files: [FILE_A], nextPageToken: "page-2" });
    const media = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (media !== null && url.searchParams.get("alt") === "media") return new Response(`innhold ${media[1]}`, { status: 200, headers: { "content-type": "text/plain" } });
    return json({ error: "uventet kall" }, 404);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
  for (const [key, value] of [["JARVIS_GOOGLE_CLIENT_ID", originalEnv.id], ["JARVIS_GOOGLE_CLIENT_SECRET", originalEnv.secret]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function makeGateway(): ToolGateway {
  const devices = new InMemoryDeviceRegistry();
  const policy = new PolicyGateway({ devices, nonces: new PgApprovalStore(appPool), killSwitch: new KillSwitch() });
  const secrets: SecretProvider = { name: "test", async get() { return "fake-refresh-token-for-test"; } };
  const toolGateway = new ToolGateway(appPool, policy, secrets);
  for (const tool of firstWaveTools({ drive: new GoogleDriveTransport("owner@example.invalid") })) toolGateway.register(tool);
  return toolGateway;
}

const listCalls = (): Seen[] => seen.filter((call) => call.url.pathname === "/drive/v3/files");

describe("M-1: whole_drive og mappe-kilde gjennom ekte ToolGateway og ekte GoogleDriveTransport (fake fetch)", () => {
  it("whole_drive: hele driven (to sider) leses, og INGEN sendt URL har includeItemsFromAllDrives; hvert kall har supportsAllDrives=true og files.list er kun trashed=false (ingen corpora, ingen driveId)", async () => {
    const source = new GoogleDriveKnowledgeSource(makeGateway(), identity, { kind: "whole_drive" });
    const { records, skipped } = await source.list();
    expect(records.map((record) => record.external_id).sort()).toEqual(["file-a", "file-b"]);
    expect(skipped).toEqual([]);

    const lists = listCalls();
    expect(lists, "to listesider (page-2 følges)").toHaveLength(2);
    expect(lists.map((call) => call.url.searchParams.get("pageToken"))).toEqual([null, "page-2"]);
    expect(seen.length, "to listekall og to nedlastinger").toBe(4);
    for (const call of seen) {
      expect(call.url.searchParams.has("includeItemsFromAllDrives"), call.url.toString()).toBe(false);
      expect(call.url.searchParams.getAll("supportsAllDrives"), call.url.toString()).toEqual(["true"]);
      expect(call.url.toString(), "parameteren finnes ikke noe sted i URL-en").not.toContain("includeItemsFromAllDrives");
    }
    for (const call of lists) {
      expect(call.url.searchParams.get("q")).toBe("trashed=false");
      expect(call.url.searchParams.has("corpora")).toBe(false);
      expect(call.url.searchParams.has("driveId")).toBe(false);
    }
  });

  it("mappe-kilde (kontrast): HVER files.list har includeItemsFromAllDrives=true og q avgrenset til barna av den ene mappen (en mappe i en delt stasjon er D-41-kapabiliteten)", async () => {
    const source = new GoogleDriveKnowledgeSource(makeGateway(), identity, { kind: "folder", folder_id: "fold-1" });
    const { records } = await source.list();
    expect(records.map((record) => record.external_id).sort()).toEqual(["file-a", "file-b"]);
    const lists = listCalls();
    expect(lists).toHaveLength(2);
    for (const call of lists) {
      expect(call.url.searchParams.get("includeItemsFromAllDrives"), call.url.toString()).toBe("true");
      expect(call.url.searchParams.get("supportsAllDrives")).toBe("true");
      expect(call.url.searchParams.get("q")).toBe("'fold-1' in parents and trashed=false");
    }
    for (const call of seen.filter((candidate) => candidate.url.searchParams.get("alt") === "media")) {
      expect(call.url.searchParams.has("includeItemsFromAllDrives"), "nedlastingen har aldri parameteren").toBe(false);
    }
  });
});
