import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import { TelegramTransport, revocationAwareSecrets, type SecretProvider } from "@jarvis/tool-gateway";
import { WatchdogEmergencyAlertSink, type Alert } from "@jarvis/watchdog";
import { createWatchdogAlertSink } from "../src/watchdog-alert-sink.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX3 fix1 (F2): watchdogens nødvarsel skal gå ut også når databasen er nede, men aldri etter en positiv tilbakekalling av Telegram-tilgangen. Den EKTE sinken (`createWatchdogAlertSink`, samme fabrikk som worker bruker), den EKTE
 * `TelegramTransport` (kun `fetch` byttet ut), de EKTE eierkontrollene mot en ekte embedded Postgres, og en ekte database som ikke svarer (tilkobling avvist).
 */
const OWNER = "person-owner";
const TOKEN = `${1_000_000 + (randomBytes(3).readUIntBE(0, 3) % 8_000_000)}:${randomBytes(18).toString("hex")}`;
const CHAT = `-100${randomBytes(4).readUInt32BE(0)}`;
const values: Record<string, string> = { JARVIS_TELEGRAM_TOKEN: TOKEN, JARVIS_TELEGRAM_CHAT_ID: CHAT };
const source: SecretProvider = { name: "alert-test-source", get: async (ref: string) => values[ref] ?? null };
const alert: Alert = { check: "database", severity: "critical", message: "databasen svarer ikke", runbook: "docs/runbooks/x.md", at: "2026-01-01T00:00:00.000Z" };

interface Sent { url: string; body: { chat_id?: string; text?: string } }
const sent: Sent[] = [];

function stubTelegram(): void {
  vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
    sent.push({ url, body: JSON.parse(init?.body ?? "{}") as Sent["body"] });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200, headers: { "content-type": "application/json" } });
  });
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

let db: H0Db;
let up: OwnerControls;
let down: OwnerControls;
let deadPool: pg.Pool;

beforeAll(async () => {
  db = await startH0Db("secfix3alert");
  await seedTenants(db.adminPool, [{ tenant_id: "tenant-a", person_id: OWNER }]);
  const authority = { owner_person_id: OWNER };
  up = new OwnerControls(new KillSwitch(db.appPool, authority), db.appPool, authority);
  // En ekte, utilgjengelig database: tilkoblingen avvises (ingen lytter på porten), slik et utfall ser ut for pg-klienten.
  deadPool = new pg.Pool({ host: "127.0.0.1", port: await unusedPort(), user: "x", database: "x", connectionTimeoutMillis: 1_000 });
  deadPool.on("error", () => undefined);
  down = new OwnerControls(new KillSwitch(), deadPool);
}, 120_000);

afterAll(async () => {
  await deadPool.end();
  await db.stop();
});

afterEach(() => {
  vi.unstubAllGlobals();
  sent.length = 0;
});

describe("nødvarselets leser (F2): ekte sink, ekte transport, ekte eierkontroller", () => {
  it("databasen oppe og ingenting tilbakekalt: varselet sendes til riktig bot og mottaker, uten logglinje", async () => {
    stubTelegram();
    const lines: string[] = [];
    await createWatchdogAlertSink({ source, controls: up, log: (line) => lines.push(line) }).send(alert);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(sent[0]?.body.chat_id).toBe(CHAT);
    expect(sent[0]?.body.text).toContain("databasen svarer ikke");
    expect(lines).toEqual([]);
  });

  it("tilbakekalt Telegram-token (rad i owner_control_state): varselet sendes IKKE, og går ut igjen etter gjenoppretting", async () => {
    stubTelegram();
    const sink = createWatchdogAlertSink({ source, controls: up, log: () => undefined });
    await up.revokeCredentialDurable("JARVIS_TELEGRAM_TOKEN", "test", OWNER);
    try {
      await expect(sink.send(alert)).rejects.toThrow("watchdog_alert_credential_unavailable");
      expect(sent).toEqual([]);
    } finally {
      await up.restoreCredentialDurable("JARVIS_TELEGRAM_TOKEN", OWNER);
    }
    await sink.send(alert);
    expect(sent).toHaveLength(1);
  });

  it("tilbakekalt chat-id (samme connector-gruppe som tokenet): varselet sendes IKKE", async () => {
    stubTelegram();
    const sink = createWatchdogAlertSink({ source, controls: up, log: () => undefined });
    await up.revokeCredentialDurable("JARVIS_TELEGRAM_CHAT_ID", "test", OWNER);
    try {
      await expect(sink.send(alert)).rejects.toThrow("watchdog_alert_credential_unavailable");
      expect(sent).toEqual([]);
    } finally {
      await up.restoreCredentialDurable("JARVIS_TELEGRAM_CHAT_ID", OWNER);
    }
  });

  it("databasen nede (tilkobling avvist): varselet sendes likevel, til riktig mottaker, og feilen logges uten feiltekst", async () => {
    stubTelegram();
    const lines: string[] = [];
    await createWatchdogAlertSink({ source, controls: down, log: (line) => lines.push(line) }).send(alert);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(sent[0]?.body.chat_id).toBe(CHAT);
    // Én linje per ref som ikke lot seg sjekke (token og chat-id), faste felt, ingen databasetekst og ingen verdi.
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toEqual(expect.arrayContaining([
      { msg: "watchdog_alert_revocation_check_failed", ref: "JARVIS_TELEGRAM_TOKEN", failed_open: true },
      { msg: "watchdog_alert_revocation_check_failed", ref: "JARVIS_TELEGRAM_CHAT_ID", failed_open: true }
    ]));
    for (const line of lines) {
      expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(["failed_open", "msg", "ref"]);
      expect(line).not.toMatch(/ECONNREFUSED|connect|127\.0\.0\.1|owner_control_state/i);
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain(CHAT);
    }
  });

  it("uten flagget (en vanlig fail-closed leser rundt samme kilde) ville varselet blitt borte ved databaseutfall", async () => {
    stubTelegram();
    const closed = revocationAwareSecrets(source, down);
    const sink = new WatchdogEmergencyAlertSink(new TelegramTransport(() => closed.get("JARVIS_TELEGRAM_CHAT_ID")), closed);
    await expect(sink.send(alert)).rejects.toThrow("watchdog_alert_credential_unavailable");
    expect(sent).toEqual([]);
  });

  it("åpen token-leser men chat-id gjennom den lukkede leseren (delt transport): token uten mottaker, varselet uteblir", async () => {
    stubTelegram();
    const open = revocationAwareSecrets(source, down, { failOpenOnError: true });
    const closed = revocationAwareSecrets(source, down);
    const sink = new WatchdogEmergencyAlertSink(new TelegramTransport(() => closed.get("JARVIS_TELEGRAM_CHAT_ID")), open);
    await expect(sink.send(alert)).rejects.toThrow("telegram_chat_id_not_configured");
    expect(sent).toEqual([]);
  });
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const API_SRC = resolve(ROOT, "apps", "api", "src");

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? (["node_modules", "dist", "test"].includes(entry.name) ? [] : sourcesUnder(resolve(dir, entry.name))) : entry.name.endsWith(".ts") ? [resolve(dir, entry.name)] : []));
}

function productionSources(): string[] {
  const roots = ["apps", "modules", "packages"].flatMap((top) => readdirSync(resolve(ROOT, top), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => resolve(ROOT, top, entry.name, "src")));
  return roots.flatMap((dir) => { try { return sourcesUnder(dir); } catch { return []; } });
}

describe("kildevakt (F2): KUN nødvarselet får leseren som åpner ved feil", () => {
  const files = productionSources();
  const rel = (file: string): string => relative(ROOT, file);
  const worker = readFileSync(resolve(API_SRC, "worker-main.ts"), "utf8");
  const main = readFileSync(resolve(API_SRC, "main.ts"), "utf8");

  it("`failOpenOnError: true` står på nøyaktig ett sted i produksjonskoden: fabrikken for nødvarselet", () => {
    expect(files.length).toBeGreaterThan(100);
    const set = files.filter((file) => /failOpenOnError\s*:\s*true/.test(readFileSync(file, "utf8"))).map(rel);
    expect(set).toEqual(["apps/api/src/watchdog-alert-sink.ts"]);
  });

  it("flagget nevnes ellers kun der det er definert (leseren) - ingen annen kode kan sette det", () => {
    const mentions = files.filter((file) => /failOpenOnError/.test(readFileSync(file, "utf8"))).map(rel).sort();
    expect(mentions).toEqual(["apps/api/src/watchdog-alert-sink.ts", "modules/tool-gateway/src/revocation-aware-secrets.ts"]);
  });

  it("ingen annen kode i apps/api/src bygger en WatchdogEmergencyAlertSink enn fabrikken", () => {
    const builders = sourcesUnder(API_SRC).filter((file) => /new\s+WatchdogEmergencyAlertSink\s*\(/.test(readFileSync(file, "utf8"))).map(rel);
    expect(builders).toEqual(["apps/api/src/watchdog-alert-sink.ts"]);
  });

  it("worker bygger sinken via fabrikken, over kilden FØR innpakningen og de ekte eierkontrollene; verktøyleseren er uendret og uten flagget", () => {
    expect(worker).toContain("const watchdogAlertSink = createWatchdogAlertSink({ source: githubAuth.secretProvider(baseToolSecretProvider), controls: ownerControls });");
    expect(worker.match(/createWatchdogAlertSink\(/g)).toHaveLength(1);
    expect(worker).toContain("const toolSecretProvider = revocationAwareSecrets(githubAuth.secretProvider(baseToolSecretProvider), ownerControls, { exemptRefs: [BUSINESS_INTERNAL_CREDENTIAL_REF] });");
    expect(worker).toContain("new Watchdog(watchdogAlertSink, killSwitch)");
  });

  it("api (main.ts) har hverken flagget eller nødvarselets sink, og fabrikken åpner kun for Telegram-refene", () => {
    expect(main).not.toMatch(/failOpenOnError|createWatchdogAlertSink|WatchdogEmergencyAlertSink/);
    const factory = readFileSync(resolve(API_SRC, "watchdog-alert-sink.ts"), "utf8");
    expect(factory).toContain('new TelegramTransport(() => secrets.get("JARVIS_TELEGRAM_CHAT_ID"))');
    expect(factory).toContain("new WatchdogEmergencyAlertSink(transport, secrets)");
    expect(factory.match(/\.get\(\s*["'`][A-Z_]+["'`]/g)).toEqual(['.get("JARVIS_TELEGRAM_CHAT_ID"']);
  });
});
